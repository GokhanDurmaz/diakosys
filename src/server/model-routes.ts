/**
 * HTTP surface for model management.
 *
 * Serialization rules (enforced here, the only place provider rows leave the
 * process):
 *   - Provider views come from `ModelRegistry.getProviderPublic/listProviders`,
 *     which expose `hasApiKey` and never the credential.
 *   - Error bodies carry `message` + `category` only; `ProbeError` messages are
 *     already run through `redactSensitiveText`, and nothing here appends raw
 *     provider responses into error text.
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import {
  ModelRegistry,
  NotFoundError,
  ProviderInUseError,
  RegistryValidationError,
} from "../model-registry.ts";
import { ModelHealthMonitor } from "../model-health-monitor.ts";
import {
  ProbeError,
  discoverModelsFromPayload,
  fetchModelsPayload,
  validateProviderBaseUrl,
} from "../provider-probes.ts";
import type { ProbeTransport } from "../provider-probes.ts";

export interface ModelRouteDeps {
  registry: ModelRegistry;
  monitor: ModelHealthMonitor;
  transport?: ProbeTransport;
}

function fail(reply: FastifyReply, statusCode: number, message: string, extra?: Record<string, unknown>): FastifyReply {
  return reply.status(statusCode).send({ statusCode, error: statusCode === 400 ? "Bad Request" : statusCode === 404 ? "Not Found" : statusCode === 409 ? "Conflict" : "Bad Gateway", message, ...extra });
}

/** Map every thrown probe/registry failure to a safe HTTP response. */
function errorToReply(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof RegistryValidationError) {
    return fail(reply, 400, err.message, { field: err.field });
  }
  if (err instanceof NotFoundError) {
    return fail(reply, 404, err.message);
  }
  if (err instanceof ProviderInUseError) {
    return fail(reply, 409, "Provider is referenced by active agent assignments", { agents: err.agents });
  }
  if (err instanceof ProbeError) {
    if (err.category === "invalid-url" || err.category === "blocked-destination") {
      return fail(reply, 400, err.message, { category: err.category });
    }
    return fail(reply, 502, err.message, { category: err.category });
  }
  const message = err instanceof Error ? err.message : String(err);
  return fail(reply, 500, message);
}

export function registerModelRoutes(server: FastifyInstance, deps: ModelRouteDeps): void {
  const { registry, monitor, transport } = deps;

  // ---------------------------------------------------------------- providers

  server.get("/api/model-providers", async (_request, reply) => {
    return reply.send({ providers: registry.listProviders() });
  });

  server.post<{
    Body: { name?: string; displayName?: string; baseUrl?: string; apiKey?: string | null };
  }>("/api/model-providers", async (request, reply) => {
    try {
      const body = request.body ?? {};
      if (typeof body.baseUrl !== "string") {
        throw new RegistryValidationError("baseUrl", "baseUrl is required");
      }
      // SSRF guard runs before anything is persisted.
      validateProviderBaseUrl(body.baseUrl);
      const provider = registry.createProvider({
        name: typeof body.name === "string" ? body.name : "",
        displayName: typeof body.displayName === "string" ? body.displayName : null,
        baseUrl: body.baseUrl,
        apiKey: typeof body.apiKey === "string" && body.apiKey.trim() !== "" ? body.apiKey.trim() : null,
      });
      return reply.status(201).send({ provider });
    } catch (err) {
      return errorToReply(reply, err);
    }
  });

  server.get<{ Params: { id: string } }>("/api/model-providers/:id", async (request, reply) => {
    const provider = registry.getProviderPublic(request.params.id);
    if (provider === undefined) return fail(reply, 404, `provider ${request.params.id} not found`);
    return reply.send({ provider });
  });

  server.patch<{
    Params: { id: string };
    Body: { name?: string; displayName?: string | null; baseUrl?: string; apiKey?: string | null; enabled?: boolean };
  }>("/api/model-providers/:id", async (request, reply) => {
    try {
      const body = request.body ?? {};
      if (body.baseUrl !== undefined) validateProviderBaseUrl(body.baseUrl);
      const patch: Parameters<ModelRegistry["updateProvider"]>[1] = {};
      if (typeof body.name === "string") patch.name = body.name;
      if (body.displayName !== undefined) patch.displayName = body.displayName;
      if (typeof body.baseUrl === "string") patch.baseUrl = body.baseUrl;
      if (body.apiKey !== undefined) patch.apiKey = body.apiKey === null || body.apiKey.trim() === "" ? null : body.apiKey.trim();
      if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
      return reply.send({ provider: registry.updateProvider(request.params.id, patch) });
    } catch (err) {
      return errorToReply(reply, err);
    }
  });

  server.delete<{ Params: { id: string } }>("/api/model-providers/:id", async (request, reply) => {
    try {
      registry.deleteProvider(request.params.id);
      return reply.status(204).send();
    } catch (err) {
      return errorToReply(reply, err);
    }
  });

  server.post<{ Params: { id: string } }>("/api/model-providers/:id/check", async (request, reply) => {
    if (registry.getProviderPublic(request.params.id) === undefined) {
      return fail(reply, 404, `provider ${request.params.id} not found`);
    }
    try {
      const outcome = await monitor.checkProviderById(request.params.id);
      return reply.send({ outcome });
    } catch (err) {
      return errorToReply(reply, err);
    }
  });

  /**
   * Discovery: fetch the provider's model list, upsert the registry (identity
   * stable, metadata refreshed), and mark models the provider no longer lists.
   */
  server.post<{ Params: { id: string } }>("/api/model-providers/:id/discover", async (request, reply) => {
    const provider = registry.getProviderRow(request.params.id);
    if (provider === undefined) return fail(reply, 404, `provider ${request.params.id} not found`);
    try {
      const apiKey = typeof (provider as Record<string, unknown>).api_key === "string" ? ((provider as Record<string, unknown>).api_key as string) : null;
      const { body } = await fetchModelsPayload(String((provider as Record<string, unknown>).base_url), apiKey, transport);
      const discovered = discoverModelsFromPayload(body);
      if (discovered.length === 0) throw new ProbeError("malformed", "provider listed no usable models");
      const seen: string[] = [];
      for (const model of discovered) {
        registry.upsertDiscoveredModel(request.params.id, model);
        seen.push(model.providerModelId);
      }
      const disappeared = registry.markUndiscoveredModels(request.params.id, seen);
      return reply.send({
        discovered: discovered.length,
        disappeared: disappeared.map((m) => ({ id: m.id, providerModelId: m.providerModelId })),
        models: registry.listModels(request.params.id),
      });
    } catch (err) {
      return errorToReply(reply, err);
    }
  });

  // ------------------------------------------------------------------- models

  server.get<{ Querystring: { providerId?: string } }>("/api/models", async (request, reply) => {
    const providerId = typeof request.query.providerId === "string" ? request.query.providerId : undefined;
    return reply.send({ models: registry.listModels(providerId) });
  });

  server.patch<{ Params: { id: string }; Body: { enabled?: boolean } }>("/api/models/:id", async (request, reply) => {
    try {
      if (typeof request.body?.enabled !== "boolean") {
        throw new RegistryValidationError("enabled", "enabled (boolean) is required");
      }
      return reply.send({ model: registry.setModelEnabled(request.params.id, request.body.enabled) });
    } catch (err) {
      return errorToReply(reply, err);
    }
  });

  server.post<{ Params: { id: string } }>("/api/models/:id/check", async (request, reply) => {
    if (registry.getModel(request.params.id) === undefined) {
      return fail(reply, 404, `model ${request.params.id} not found`);
    }
    try {
      const outcome = await monitor.probeModelById(request.params.id);
      return reply.send({ outcome });
    } catch (err) {
      return errorToReply(reply, err);
    }
  });

  server.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/models/:id/history",
    async (request, reply) => {
      if (registry.getModel(request.params.id) === undefined) {
        return fail(reply, 404, `model ${request.params.id} not found`);
      }
      const limit = Number(request.query.limit ?? 20);
      return reply.send({
        history: registry.listHealthHistory("model", request.params.id, Number.isFinite(limit) ? limit : 20),
      });
    },
  );

  server.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/model-providers/:id/history",
    async (request, reply) => {
      if (registry.getProviderPublic(request.params.id) === undefined) {
        return fail(reply, 404, `provider ${request.params.id} not found`);
      }
      const limit = Number(request.query.limit ?? 20);
      return reply.send({
        history: registry.listHealthHistory("provider", request.params.id, Number.isFinite(limit) ? limit : 20),
      });
    },
  );

  // ------------------------------------------------------------- assignments

  const assignmentView = (agentId: string) => {
    const assignment = registry.getAssignment(agentId);
    if (assignment === undefined) return null;
    const model = registry.getModel(assignment.modelId);
    const provider = registry.getProviderPublic(assignment.providerId);
    return {
      ...assignment,
      providerName: provider?.name ?? "",
      providerStatus: provider?.status ?? "unknown",
      providerBaseUrl: provider?.baseUrl ?? "",
      providerModelId: model?.providerModelId ?? "",
      modelDisplayName: model?.displayName ?? null,
      modelStatus: model?.status ?? "unknown",
      modelEnabled: model?.enabled ?? false,
      modelDisappearedAt: model?.disappearedAt ?? null,
    };
  };

  server.get("/api/agents/assignments", async (_request, reply) => {
    const views = registry.listAssignments().map((a) => assignmentView(a.agentId)).filter((v) => v !== null);
    return reply.send({ assignments: views });
  });

  server.put<{ Params: { agentId: string }; Body: { providerId?: string; modelId?: string } }>(
    "/api/agents/:agentId/assignment",
    async (request, reply) => {
      try {
        const { providerId, modelId } = request.body ?? {};
        if (typeof providerId !== "string" || typeof modelId !== "string") {
          throw new RegistryValidationError("modelId", "providerId and modelId are required");
        }
        const assignment = registry.setAssignment(request.params.agentId, providerId, modelId);
        return reply.send({ assignment: assignmentView(assignment.agentId) });
      } catch (err) {
        return errorToReply(reply, err);
      }
    },
  );

  server.delete<{ Params: { agentId: string } }>("/api/agents/:agentId/assignment", async (request, reply) => {
    registry.clearAssignment(request.params.agentId);
    return reply.status(204).send();
  });
}

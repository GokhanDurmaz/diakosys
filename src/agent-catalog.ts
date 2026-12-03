/**
 * Agent catalog and runtime validation module.
 *
 * Provides centralized agent discovery, validation, and assignment checking
 * for both v1 and v2 OpenCode adapters.
 */

import type { AgentInfo } from "@opencode/client";

import type { OpenCodeAdapter } from "./opencode.ts";
import { CatalogUnavailableError, UnknownAgentError } from "./errors.ts";

/** Connection/startup failures that mean the catalog itself is unreachable. */
const CATALOG_UNAVAILABLE_PATTERN =
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|timed? ?out|timeout|catalog unavailable|adapter not started|fetch failed/i;

/** Whether an error means the live catalog could not be reached. */
export function isCatalogUnavailableError(error: unknown): boolean {
  if (error instanceof CatalogUnavailableError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return CATALOG_UNAVAILABLE_PATTERN.test(message);
}

/** Remove internal agents from a catalog without mutating the source list. */
export function filterVisibleAgents(agents: readonly AgentDescriptor[]): AgentDescriptor[] {
  return agents.filter((agent) => !agent.hidden);
}

/**
 * Agent descriptor used in the public catalog.
 *
 * This is the canonical shape for agents returned by /api/agents
 * and validated against workflow assignments.
 */
export interface AgentDescriptor {
  id: string;
  name: string;
  description?: string;
  mode: "primary" | "subagent" | "all";
  hidden: boolean;
}

/**
 * Catalog loading result with lazy hydration support.
 */
export interface CatalogResult {
  success: boolean;
  agents?: AgentDescriptor[];
  error?: string;
}

/**
 * Options for validateWorkflowInput that pass catalog context to the validator.
 */
export interface WorkflowValidationOptions {
  /** Optional pre-loaded catalog map for pure validation without network calls. */
  knownAgents?: ReadonlyMap<string, AgentDescriptor>;
  /** Which agent modes are allowed for this execution policy. */
  dispatch?: "primary" | "subagent";
}

/**
 * Load the live agent catalog from the OpenCode server.
 *
 * For v2: uses agent.list() then hydrates with agent.get() for custom agents.
 * For v1: uses app.agents() and validates by name membership.
 *
 * Connection failures are converted to CatalogUnavailableError; all other
 * catalog errors propagate unchanged so callers can fail closed.
 */
export async function loadAgentCatalog(
  adapter: OpenCodeAdapter,
): Promise<AgentDescriptor[]> {
  try {
    return await adapter.listAgents();
  } catch (err) {
    if (err instanceof CatalogUnavailableError) throw err;
    if (isCatalogUnavailableError(err)) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new CatalogUnavailableError(reason, { cause: err });
    }
    throw err;
  }
}

/**
 * Validate workflow stage assignments against a known catalog.
 *
 * Returns an array of validation errors, or empty array if valid.
 */
export function validateAssignments(
  workflowStages: Array<{ name: string; agentAssignments: string[] }>,
  catalog?: ReadonlyMap<string, AgentDescriptor>,
  dispatch: "primary" | "subagent" = "primary",
): string[] {
  const errors: string[] = [];

  for (const stage of workflowStages) {
    const { name: stageName, agentAssignments } = stage;

    // Check array
    if (!Array.isArray(agentAssignments)) {
      errors.push(`Stage "${stageName}" agentAssignments must be an array`);
      continue;
    }

    // Filter to non-empty strings
    const validIds = agentAssignments.filter((id) => typeof id === "string" && id.trim().length > 0);

    if (validIds.length === 0) {
      errors.push(`Stage "${stageName}" has no valid agent assigned`);
      continue;
    }

    // Reject multiple assignments — one-element contract
    if (validIds.length > 1) {
      errors.push(`Stage "${stageName}" has multiple agents (${validIds.length}); exactly one agent is required`);
      continue;
    }

    const [agentId] = validIds;

    // Ensure agentId is a valid string before using as Map key
    if (typeof agentId !== "string" || agentId.trim() === "") {
      errors.push(`Stage "${stageName}" has no valid agent assigned`);
      continue;
    }

    // Catalog-dependent checks only run when the caller supplied a catalog.
    if (catalog === undefined) continue;

    // Check existence
    const agent = catalog.get(agentId);
    if (agent === undefined) {
      errors.push(`Stage "${stageName}" references unknown agent "${agentId}"`);
      continue;
    }

    // Hidden agents are internal implementation details and never selectable.
    if (agent.hidden) {
      errors.push(`Stage "${stageName}" references hidden agent "${agentId}"`);
      continue;
    }

    // Check mode compatibility
    if (dispatch === "primary" && agent.mode === "subagent") {
      errors.push(`Stage "${stageName}" agent "${agentId}" cannot run as a subagent (mode: ${agent.mode})`);
    } else if (dispatch === "subagent" && agent.mode === "primary") {
      errors.push(`Stage "${stageName}" agent "${agentId}" cannot run as a primary agent (mode: ${agent.mode})`);
    }
  }

  return errors;
}

/**
 * Assert that an agent ID is usable for the given dispatch policy.
 * Throws UnknownAgentError if not found or incompatible.
 */
export async function assertAgentUsable(
  adapter: OpenCodeAdapter,
  agentId: string,
  dispatch: "primary" | "subagent" = "primary",
): Promise<AgentDescriptor> {
  if (adapter.kind === "mock") {
    const agents = await adapter.listAgents();
    const agent = agents.find((a): a is AgentDescriptor => a.id === agentId);
    if (!agent) throw new UnknownAgentError(agentId);
    if (agent.hidden) throw new Error(`Agent "${agentId}" is hidden and cannot be selected`);
    if (dispatch === "primary" && agent.mode === "subagent") {
      throw new Error(`Agent "${agentId}" cannot run as a subagent (mode: ${agent.mode})`);
    }
    return agent;
  }
  try {
    const descriptor = await adapter.getAgent(agentId);
    if (descriptor === undefined) throw new UnknownAgentError(agentId);
    if (descriptor.hidden) throw new Error(`Agent "${agentId}" is hidden and cannot be selected`);
    if (dispatch === "primary" && descriptor.mode === "subagent") {
      throw new Error(`Agent "${agentId}" cannot run as a subagent (mode: ${descriptor.mode})`);
    }
    return descriptor;
  } catch (err) {
    if (err instanceof UnknownAgentError || (err instanceof Error && err.message.includes("not found"))) {
      throw new UnknownAgentError(agentId);
    }
    throw err;
  }
}

/**
 * Map v2 AgentInfo to AgentDescriptor.
 */
function mapAgentInfo(info: AgentInfo): AgentDescriptor {
  return {
    id: info.id,
    name: info.name,
    description: info.description,
    mode: info.mode,
    hidden: info.hidden,
  };
}

/**
 * Map v1 SDK Agent to AgentDescriptor.
 * Uses name as the ID for v1 compatibility.
 */
function mapV1Agent(v1Agent: { name: string; description?: string; mode: string }): AgentDescriptor {
  return {
    id: v1Agent.name,
    name: v1Agent.name,
    description: v1Agent.description,
    mode: v1Agent.mode as "primary" | "subagent" | "all",
    hidden: false, // v1 doesn't have hidden metadata; assume public
  };
}

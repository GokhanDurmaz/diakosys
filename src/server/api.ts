/**
 * Diakosys HTTP API Server
 *
 * A lightweight REST API layer exposing existing CLI functionality.
 */

import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import fastifyCors from "@fastify/cors";
import fastifySensible from "@fastify/sensible";
import fastifySwagger from "@fastify/swagger";
import type { FastifyInstance, FastifyRequest, FastifyReply, FastifyPluginCallback } from "fastify";
import type { SqlRow } from "../sql-row.ts";
import { canComplete } from "../state.ts";
import { apiPort } from "./config.ts";
import {
  NOTIFICATION_DEFAULT_LIMIT,
  NOTIFICATION_MAX_LIMIT,
  listNotifications,
  markAllNotificationsRead,
} from "../notifications.ts";
import type {EventEnvelope} from "../events.ts";
import { eventBus, initEventBus } from "../events.ts";

// Domain imports
import { openDatabase, closeDatabase, applyMigrations } from "../db.ts";
import { TaskStore } from "../store.ts";
import { TASK_STATES } from "../types.ts";
import { resolveConfig, DEFAULT_RECOVERY_CHECK_INTERVAL_MS } from "../config.ts";
import { DiscoveryRunStore } from "../discovery.ts";
import { LiveOpenCodeAdapter } from "../opencode.ts";
import type { OpenCodeAdapter } from "../opencode.ts";
import { CatalogUnavailableError } from "../errors.ts";
import type { CoordinatorAuthority } from "../locks.ts";
import type { WorkflowExecution } from "../workflow.ts";
import {
  createWorkflowsTable,
  listWorkflows,
  listWorkflowsPaged,
  getWorkflow,
  createWorkflow,
  updateWorkflow,
  deleteWorkflow,
  validateWorkflow,
  validateWorkflowInput,
  createExecutionTables,
  createOrGetActiveExecution,
  getExecution,
  getExecutionStages,
  listExecutionsForWorkflow,
  cancelExecution,
} from "../workflow.ts";
import { listWorkflowActivity } from "../workflow-activity.ts";
import {
  AnalyticsValidationError,
  DEFAULT_EVENT_PAGE_SIZE,
  DEFAULT_EVENT_SORT,
  EVENT_PAGE_SIZES,
  EVENT_SORT_COLUMNS,
  distinctAggregateTypes,
  distinctEventTypes,
  getAgentPerformance,
  getEventDetail,
  getExecutionMetrics,
  getTaskThroughput,
  resolveBucket,
  resolveRange,
  searchEventLog,
  type EventPageSize,
  type EventSortColumn,
  type SortDirection,
} from "../analytics.ts";
import {
  CoordinatorUnavailableError,
  WorkflowExecutionLauncher,
} from "./workflow-execution-launcher.ts";
import type { WorkflowLaunchStart } from "./workflow-execution-launcher.ts";

import {
  filterVisibleAgents,
  isCatalogUnavailableError,
  loadAgentCatalog,
  validateAssignments,
} from "../agent-catalog.ts";
import { WorkflowRecoveryService } from "../workflow-recovery-service.ts";
import {
  DirectoryPickerBusyError,
  DirectoryPickerError,
  DirectoryPickerService,
  createDirectoryPicker,
} from "./directory-picker.ts";
import type { DirectoryPicker } from "./directory-picker.ts";
import { validateProjectDirectory } from "./project-directory.ts";
import { ModelRegistry } from "../model-registry.ts";
import {
  ModelHealthMonitor,
  DEFAULT_CONNECTIVITY_INTERVAL_MS,
  DEFAULT_INFERENCE_INTERVAL_MS,
} from "../model-health-monitor.ts";
import type { ProbeTransport } from "../provider-probes.ts";
import { registerModelRoutes } from "./model-routes.ts";
import { registerSettingsRoutes } from "./settings-routes.ts";
import { ModelRoutedAdapter } from "./model-routed-adapter.ts";

// Helper function for default database path (uses same logic as CLI)
function defaultDbPath(): string {
  if (process.env.DIAKOSYS_ORCHESTRATOR_DB !== undefined && process.env.DIAKOSYS_ORCHESTRATOR_DB !== "") {
    return String(process.env.DIAKOSYS_ORCHESTRATOR_DB);
  }
  const dataHome =
    process.env.XDG_DATA_HOME ?? path.join(process.env.HOME ?? ".", ".local", "share");
  return path.join(dataHome, "diakosys-orchestrator", "tasks.db");
}

function isLoopbackAddress(address: string | undefined): boolean {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

function isLocalOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin === "") return true;
  try {
    const hostname = new URL(origin).hostname;
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

// Type definitions for API schemas
export interface ApiError {
  statusCode: number;
  error: string;
  message: string;
  details?: Record<string, unknown>;
}

interface TaskCreateBody {
  title: string;
  description?: string;
  priority?: number;
}

interface TaskUpdateBody {
  title?: string;
  description?: string;
  status?: (typeof TASK_STATES)[number];
  state?: (typeof TASK_STATES)[number];
}

interface WorkflowStage {
  id: string;
  name: string;
  description?: string;
  instructions?: string;
  agentAssignments: string[];
  conditions?: Record<string, unknown>;
  order: number;
}

interface Workflow {
  id: string;
  name: string;
  description: string;
  stages: WorkflowStage[];
  createdAt: number;
  updatedAt: number;
}

// Health check response
export interface ApiServerOptions {
  /**
   * Deterministic adapter factory for tests. Production omits it and the server
   * builds a `LiveOpenCodeAdapter` from the resolved orchestrator config.
   */
  adapterFactory?: () => OpenCodeAdapter;
  /**
   * Separate deterministic catalog factory for tests. Keeps catalog reads
   * independent from execution adapter creation and launcher call counts.
   */
  catalogAdapterFactory?: () => OpenCodeAdapter;
  /** Override the coordinator instance-lock TTL (tests). */
  lockTtlMs?: number;
  /** Override the automatic workflow-recovery interval (tests). */
  recoveryCheckIntervalMs?: number;
  /**
   * Override the native folder picker. Tests must inject a fake so the suite
   * never opens a real operating-system dialog.
   */
  directoryPicker?: DirectoryPicker;
  /**
   * Model health monitoring. `disabled: true` (or intervals <= 0) stops the
   * periodic scheduler while leaving the registry routes and manual checks
   * fully available — deterministic tests use this.
   */
  modelHealth?: {
    disabled?: boolean;
    connectivityIntervalMs?: number;
    inferenceIntervalMs?: number;
    transport?: ProbeTransport;
  };
}

/**
 * Create and configure the Fastify HTTP server.
 */
export async function createApiServer(
  host = "127.0.0.1",
  port: number = apiPort(),
  options: ApiServerOptions = {},
): Promise<FastifyInstance> {
  const dbPath = process.env.DIAKOSYS_ORCHESTRATOR_DB ?? defaultDbPath();

  // Open database and apply migrations
  let db: ReturnType<typeof openDatabase>;
  let store: TaskStore;
  let runs: DiscoveryRunStore;
  let databaseConnected = false;

  try {
    console.log(`[API] Opening database at: ${dbPath}`);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = openDatabase(dbPath);
    applyMigrations(db);

    // Initialize workflows table
    createWorkflowsTable(db);
    createExecutionTables(db);

    // Initialize event bus with persistent storage
    initEventBus(db);
    console.log("[API] Event bus initialized with persistent storage");

    store = new TaskStore(db);
    runs = new DiscoveryRunStore(db);
    databaseConnected = true;
    console.log("[API] Database connected successfully");
  } catch (err) {
    console.error("[API] Failed to initialize database:", err instanceof Error ? err.message : String(err));
    throw err;
  }

  // Model management: registry store, bounded health monitor, and the HTTP
  // surface. The monitor's timers are unref'd and stopped on server close.
  const modelRegistry = new ModelRegistry(db);
  const envInt = (name: string, fallback: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const connectivityIntervalMs =
    options.modelHealth?.connectivityIntervalMs ?? envInt("DIAKOSYS_MODEL_HEALTH_INTERVAL_MS", DEFAULT_CONNECTIVITY_INTERVAL_MS);
  const inferenceIntervalMs =
    options.modelHealth?.inferenceIntervalMs ?? envInt("DIAKOSYS_MODEL_PROBE_INTERVAL_MS", DEFAULT_INFERENCE_INTERVAL_MS);
  const modelHealthMonitor = new ModelHealthMonitor({
    registry: modelRegistry,
    transport: options.modelHealth?.transport,
    connectivityIntervalMs,
    inferenceIntervalMs,
  });
  if (options.modelHealth?.disabled !== true) {
    modelHealthMonitor.start();
  }

  const directoryPicker = new DirectoryPickerService(
    options.directoryPicker ?? createDirectoryPicker(),
  );

  // Start workflow execution recovery service at startup, after migrations.
  let recoveryService: WorkflowRecoveryService | null = null;
  try {
    const config = options.adapterFactory === undefined ? await resolveConfig() : null;
    const adapterFactory =
      options.adapterFactory ??
      (() =>
        new ModelRoutedAdapter({
          registry: modelRegistry,
          defaults: {
            projectDirectory: config!.projectDirectory,
            model: config!.model,
            agent: config!.agent,
            port: config!.port,
            startupTimeoutMs: config!.startupTimeoutMs,
            endpoint: config!.endpoint,
          },
        }));
    
    recoveryService = new WorkflowRecoveryService({
      db,
      adapterFactory,
      executionLeaseTtlMs: options.lockTtlMs ?? config?.lockTtlMs ?? 120_000,
      checkIntervalMs:
        options.recoveryCheckIntervalMs ??
        config?.recoveryCheckIntervalMs ??
        DEFAULT_RECOVERY_CHECK_INTERVAL_MS,
      onRecovery: (report) => {
        console.log(
          `[WorkflowRecovery] Recovered ${report.recovered} execution(s), skipped ${report.skipped.length}`,
        );
      },
    });
    
    recoveryService.start();
    console.log("[API] Workflow recovery service started");
  } catch (err) {
    console.error("[API] Failed to start workflow recovery service:", err instanceof Error ? err.message : String(err));
    // Don't fail startup - continue without recovery service
  }

  let launcherPromise: Promise<WorkflowExecutionLauncher> | null = null;

  const getLauncher = (): Promise<WorkflowExecutionLauncher> => {
    if (launcherPromise !== null) return launcherPromise;
    launcherPromise = (async () => {
      const config = options.adapterFactory === undefined ? await resolveConfig() : null;
      const adapterFactory =
        options.adapterFactory ??
        (() =>
          new ModelRoutedAdapter({
            registry: modelRegistry,
            defaults: {
              projectDirectory: config!.projectDirectory,
              model: config!.model,
              agent: config!.agent,
              port: config!.port,
              startupTimeoutMs: config!.startupTimeoutMs,
              endpoint: config!.endpoint,
            },
          }));
      return new WorkflowExecutionLauncher({
        db,
        store,
        adapterFactory,
        lockTtlMs: options.lockTtlMs ?? config?.lockTtlMs ?? 120_000,
        onError: (message, error) => {
          if (error === undefined) console.error(`[API] ${message}`);
          else console.error(`[API] ${message}`, error);
        },
      });
    })();
    launcherPromise.catch(() => {
      launcherPromise = null;
    });
    return launcherPromise;
  };

  /**
   * Build an adapter for catalog reads. Tests inject a deterministic factory;
   * production resolves the orchestrator config and spawns a live server.
   *
   * Two failure modes are handled explicitly:
   *
   * - An unresolvable orchestrator configuration (missing file is fine; a
   *   malformed file or an invalid endpoint throws) is wrapped in a
   *   CatalogUnavailableError, so the routes answer with the controlled 503
   *   and an actionable detail instead of an unexpected 500.
   * - The catalog adapter is built WITHOUT the endpoint override: agent
   *   enumeration never infers, and the override exists solely to keep
   *   inference off a stale provider baseURL. Requiring a parsable provider
   *   block in the global OpenCode config here made the catalog fail with a
   *   500 whenever the configured provider had no block there, even though
   *   listing agents does not depend on providers. Stage execution keeps its
   *   own strict endpoint handling through the execution adapters.
   */
  const createCatalogAdapter = async (): Promise<OpenCodeAdapter> => {
    if (options.catalogAdapterFactory !== undefined) return options.catalogAdapterFactory();
    if (options.adapterFactory !== undefined) return options.adapterFactory();
    const config = await resolveConfig().catch((err: unknown) => {
      throw new CatalogUnavailableError(
        `orchestrator configuration could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    });
    return new LiveOpenCodeAdapter({
      projectDirectory: config.projectDirectory,
      model: config.model,
      agent: config.agent,
      port: config.port,
      startupTimeoutMs: config.startupTimeoutMs,
      // No endpoint override: catalog reads never infer (see above).
    });
  };

  const closeCatalogAdapter = async (adapter: OpenCodeAdapter): Promise<void> => {
    if (options.catalogAdapterFactory === undefined && options.adapterFactory === undefined) {
      await adapter.close();
    }
  };

  /** Convert catalog failures into fail-closed 503/500 responses. */
  const sendCatalogFailure = (reply: FastifyReply, error: unknown): FastifyReply => {
    const unavailable = isCatalogUnavailableError(error);
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[API] Failed to load agent catalog: ${detail}`);
    return reply.status(unavailable ? 503 : 500).send({
      statusCode: unavailable ? 503 : 500,
      error: unavailable ? "Service Unavailable" : "Internal Server Error",
      message: unavailable
        ? "OpenCode agent catalog unavailable"
        : "Failed to load agent catalog",
      details: [detail],
    });
  };

  /**
   * Validate workflow assignments against the live catalog.
   *
   * `assigned-only` preserves permissive draft creation/update: stages with
   * an empty assignment array are skipped. `all-stages` is used before
   * execution, where every stage must name a selectable agent.
   *
   * Catalog load failures are never swallowed: they propagate so the caller
   * can return 503 (unavailable) or 500 (unexpected failure).
   */
  const validateCatalogAssignments = async (
    workflow: Workflow,
    mode: "assigned-only" | "all-stages",
  ): Promise<string[]> => {
    const stages =
      mode === "all-stages"
        ? workflow.stages
        : workflow.stages.filter(
            (stage) => Array.isArray(stage.agentAssignments) && stage.agentAssignments.length > 0,
          );

    if (stages.length === 0) return [];

    const adapter = await createCatalogAdapter();
    try {
      const catalog = await loadAgentCatalog(adapter);
      const catalogMap = new Map(catalog.map((agent) => [agent.id, agent]));
      return validateAssignments(stages, catalogMap);
    } finally {
      await closeCatalogAdapter(adapter);
    }
  };

  const server = Fastify({
    logger: {
      level: process.env.NODE_ENV === "test" ? "silent" : "info",
    },
  });

  // Register plugins
  await server.register(fastifySensible);
  await server.register(fastifyCors, {
    origin: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  });

  // Model management HTTP surface. Registered right after the core plugins so
  // its errors flow through the same error handler as the rest of /api.
  registerModelRoutes(server, { registry: modelRegistry, monitor: modelHealthMonitor, transport: options.modelHealth?.transport });
  // Application configuration HTTP surface (settings hub). File-based like the
  // rest of the orchestrator config; carries no credentials by design.
  registerSettingsRoutes(server);
  server.addHook("onClose", () => {
    modelHealthMonitor.stop();
  });

  // Configure OpenAPI schema. @fastify/swagger 9 exposes a callback plugin whose
  // options type is not assignable to Fastify's register overload in this
  // TypeScript version, so widen only the plugin's option parameter while
  // keeping the runtime function untouched.
  await server.register(fastifySwagger as FastifyPluginCallback<Record<string, unknown>>, {
    openapi: {
      info: {
        title: "Diakosys API",
        description: "REST API for Diakosys Autonomous Engineering Workflow Engine",
        version: "0.1.0",
      },
      servers: [{ url: `http://${host}:${port}`, description: "Diakosys API Server" }],
      components: {
        schemas: {
          ApiError: {
            type: "object",
            properties: {
              statusCode: { type: "integer" },
              error: { type: "string" },
              message: { type: "string" },
              details: { type: "object", additionalProperties: true },
            },
            required: ["statusCode", "error", "message"],
          },
          Task: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              description: { type: "string" },
              status: { type: "string", enum: TASK_STATES },
              priority: { type: "integer" },
              createdAt: { type: "integer" },
              updatedAt: { type: "integer" },
              attempts: { type: "integer" },
              lastRunAt: { type: ["integer", "null"] },
              executionMetadata: { type: "object", additionalProperties: true },
              execGen: { type: "integer" },
              leaseOwner: { type: ["string", "null"] },
              leaseExpiresAt: { type: ["integer", "null"] },
            },
            required: [
              "id",
              "title",
              "description",
              "status",
              "priority",
              "createdAt",
              "updatedAt",
              "attempts",
              "lastRunAt",
              "executionMetadata",
              "execGen",
              "leaseOwner",
              "leaseExpiresAt",
            ],
          },
          TaskList: {
            type: "object",
            properties: {
              items: {
                type: "array",
                items: { $ref: "#/components/schemas/Task" },
              },
              total: { type: "integer" },
              limit: { type: "integer" },
              offset: { type: "integer" },
            },
            required: ["items", "total", "limit", "offset"],
          },
          TaskCreate: {
            type: "object",
            properties: {
              title: { type: "string" },
              description: { type: "string" },
              priority: { type: "integer" },
            },
            required: ["title"],
          },
          ExecutionSummary: { $ref: "#/components/schemas/ExecutionSummary" },
          HealthResponse: { $ref: "#/components/schemas/HealthResponse" },
        },
      },
    },
  });

  // Manually register OpenAPI docs endpoint since swagger-ui is not compatible with Fastify 5.x
  server.get("/api/docs", async (_request, reply) => {
    const spec = server.swagger();
    return reply.send(spec);
  });

  // Note: Swagger UI is not registered due to Fastify 5.x compatibility issues
  // Documentation is available at /api/docs endpoint (JSON format)

  // Middleware: Global error handler
  server.setErrorHandler((error, _request, reply) => {
    const statusCode =
      typeof error === "object" && error !== null && "statusCode" in error &&
      typeof error.statusCode === "number"
        ? error.statusCode
        : 500;
    const message = error instanceof Error && error.message.length > 0
      ? error.message
      : "Internal server error";
    const details =
      typeof error === "object" && error !== null && "details" in error ? error.details : undefined;

    return reply.status(statusCode).send({
      statusCode,
      error: "Error",
      message,
      ...(details !== undefined ? { details } : {}),
    });
  });

  // Health endpoint
  server.get("/api/health", async (_request, reply) => {
    const migrationsApplied = (db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_info").get() as { v: number })?.v ?? 0;

    return reply.send({
      status: "ok",
      timestamp: Date.now(),
      database: databaseConnected,
      migrationsApplied,
    });
  });

  // Task endpoints
  const parseTaskPagination = (raw: Record<string, unknown>) => {
    const readInteger = (value: unknown, fallback: number) => {
      if (value === undefined || value === "") return fallback;
      const parsed = Number(value);
      if (!Number.isInteger(parsed)) return undefined;
      return parsed;
    };

    const limit = readInteger(raw.limit, 100);
    if (limit === undefined) return { message: "limit must be an integer" };
    if (limit < 1) return { message: "limit must be greater than zero" };

    const offset = readInteger(raw.offset, 0);
    if (offset === undefined) return { message: "offset must be an integer" };
    if (offset < 0) return { message: "offset must be zero or greater" };

    return { limit, offset };
  };

  server.get("/api/tasks", async (request: FastifyRequest, reply) => {
    try {
      const query = request.query as Record<string, unknown>;
      const state = query.state as (typeof TASK_STATES)[number] | undefined;

      const pagination = parseTaskPagination(query);
      if ("message" in pagination) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: pagination.message,
        });
      }
      const { limit, offset } = pagination;

      // `q` makes this a search, even when it is blank: a query that
      // normalises to nothing matches no task, so an empty search can never
      // fall back to "return the whole task list". Filtering happens in SQL,
      // the limit is applied to the matched rows, and `total` is the number of
      // matches rather than the number of rows in the store.
      const matched =
        typeof query.q === "string"
          ? store.searchTasks(query.q, state, limit, offset)
          : (() => {
              const tasks = store.listTasks(state);
              return { items: tasks.slice(offset, offset + limit), total: tasks.length };
            })();

      // Transform backend task objects for frontend API compatibility
      // Backend uses 'status', frontend expects 'state'
      const transformedTasks = matched.items.map((task) => ({
        ...task,
        state: task.status,
        // Completed-task history reads the note straight from the row instead of
        // re-querying every task's event log.
        completionNote:
          typeof task.executionMetadata?.completionNote === "string"
            ? task.executionMetadata.completionNote
            : null,
      }));

      return reply.send({
        items: transformedTasks,
        total: matched.total,
        limit,
        offset,
      });
    } catch (err) {
      console.error("[API] Error listing tasks:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.get("/api/tasks/:id", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const { id } = request.params;

    try {
      const task = store.getTask(id);

      if (!task) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Task ${id} not found`,
        });
      }

      // Return task with events
      const events = store.eventsFor(id);

      // Transform backend task object for frontend API compatibility
      const transformedTask = {
        ...task,
        state: task.status,
        completionNote:
          typeof task.executionMetadata?.completionNote === "string"
            ? task.executionMetadata.completionNote
            : null,
      };

      return reply.send({
        ...transformedTask,
        events,
      });
    } catch (err) {
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.post("/api/tasks", async (request: FastifyRequest<{ Body: TaskCreateBody }>, reply) => {
    try {
      const body = request.body;

      if (!body.title || typeof body.title !== "string" || body.title.trim() === "") {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Title is required and must be a non-empty string",
        });
      }

      const task = store.addTask({
        title: body.title.trim(),
        description: body.description?.trim() ?? "",
        priority: body.priority ?? 0,
      });

      // Transform backend task object for frontend API compatibility
      const transformedTask = {
        ...task,
        state: task.status,
      };

      return reply.status(201).send(transformedTask);
    } catch (err) {
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.patch("/api/tasks/:id", async (request: FastifyRequest<{ Params: { id: string }; Body: TaskUpdateBody }>, reply) => {
    const { id } = request.params;

    try {
      const body = request.body;
      const task = store.getTask(id);

      if (!task) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Task ${id} not found`,
        });
      }

      // Only allow updates to non-leased tasks
      if (task.leaseOwner !== null) {
        return reply.status(403).send({
          statusCode: 403,
          error: "Forbidden",
          message: `Cannot update leased task ${id}`,
        });
      }

      let updatedTask = task;

      if (body.title !== undefined) {
        if (typeof body.title !== "string" || body.title.trim() === "") {
          return reply.status(400).send({
            statusCode: 400,
            error: "Bad Request",
            message: "Title must be a non-empty string",
          });
        }
        updatedTask = { ...updatedTask, title: body.title.trim(), updatedAt: Date.now() };
      }

      if (body.description !== undefined) {
        updatedTask = { ...updatedTask, description: body.description.trim(), updatedAt: Date.now() };
      }

      if (body.status !== undefined && TASK_STATES.includes(body.status)) {
        try {
          updatedTask = store.transition(id, body.status);
        } catch (err) {
          return reply.status(409).send({
            statusCode: 409,
            error: "Conflict",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Also handle 'state' field for frontend API compatibility
      if (body.state !== undefined && TASK_STATES.includes(body.state)) {
        try {
          updatedTask = store.transition(id, body.state);
        } catch (err) {
          return reply.status(409).send({
            statusCode: 409,
            error: "Conflict",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Transform backend task object for frontend API compatibility
      const transformedTask = {
        ...updatedTask,
        state: updatedTask.status,
      };

      return reply.send(transformedTask);
    } catch (err) {
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  /**
   * Explicit completion. A task is closed as DONE only with a non-empty result
   * note; the note is validated here and again in the store so neither the
   * client nor a direct store caller can bypass it. The transition and the note
   * are written in one transaction.
   */
  server.post(
    "/api/tasks/:id/complete",
    async (request: FastifyRequest<{ Params: { id: string }; Body: { note?: unknown } }>, reply) => {
      const { id } = request.params;
      const body = request.body as { note?: unknown } | undefined;
      const note = typeof body?.note === "string" ? body.note.trim() : "";

      if (note === "") {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "A completion note describing the result is required",
        });
      }

      try {
        const task = store.getTask(id);

        if (!task) {
          return reply.status(404).send({
            statusCode: 404,
            error: "Not Found",
            message: `Task ${id} not found`,
          });
        }

        if (task.leaseOwner !== null) {
          return reply.status(403).send({
            statusCode: 403,
            error: "Forbidden",
            message: `Cannot complete leased task ${id}`,
          });
        }

        if (task.status === "DONE") {
          return reply.status(409).send({
            statusCode: 409,
            error: "Conflict",
            message: `Task ${id} is already completed`,
          });
        }

        if (!canComplete(task.status)) {
          return reply.status(409).send({
            statusCode: 409,
            error: "Conflict",
            message: `A task in ${task.status} cannot be completed; it has not entered the pipeline yet`,
          });
        }

        const completed = store.completeTask(id, note);

        return reply.send({
          ...completed,
          state: completed.status,
          completionNote:
            typeof completed.executionMetadata?.completionNote === "string"
              ? completed.executionMetadata.completionNote
              : null,
        });
      } catch (err) {
        return reply.status(500).send({
          statusCode: 500,
          error: "Internal Server Error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  server.delete("/api/tasks/:id", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const { id } = request.params;

    try {
      const task = store.getTask(id);

      if (!task) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Task ${id} not found`,
        });
      }

      // Only allow deletion of non-leased tasks
      if (task.leaseOwner !== null) {
        return reply.status(403).send({
          statusCode: 403,
          error: "Forbidden",
          message: `Cannot delete leased task ${id}`,
        });
      }

      // Delete task and its events. The row is gone from the store, but every
      // connected client still has the card on the board, so the deletion has to
      // reach the live stream the way a creation or a transition does.
      db.prepare("DELETE FROM task_events WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM tasks WHERE id = ?").run(id);

      eventBus.publish({
        id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
        timestamp: Date.now(),
        eventType: "task.deleted",
        aggregateType: "task",
        aggregateId: id,
        payload: {
          title: task.title,
          previousState: task.status,
          deletedAt: Date.now(),
        },
        schemaVersion: 1,
      });

      return reply.status(204).send();
    } catch (err) {
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Workflow endpoints
  server.get("/api/workflows", async (request, reply) => {
    try {
      const query = request.query as { page?: string; limit?: string; search?: string };
      const search = typeof query.search === "string" ? query.search : undefined;
      // Backward compatible: without pagination params the route answers the
      // bare array (optionally search-filtered) so existing consumers and test
      // stubs keep working. With page/limit it answers the paged envelope
      // { items, total, page, limit, totalPages }.
      if (query.page === undefined && query.limit === undefined) {
        return reply.send(listWorkflows(db, search));
      }
      const page = Number(query.page);
      const limit = Number(query.limit);
      return reply.send(
        listWorkflowsPaged(db, {
          page: Number.isFinite(page) && page > 0 ? page : 1,
          limit: Number.isFinite(limit) && limit > 0 ? limit : 10,
          search,
        }),
      );
    } catch (err) {
      console.error("[API] Error listing workflows:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.get("/api/agents", async (_request, reply) => {
    try {
      const adapter = await createCatalogAdapter();
      try {
        const catalog = filterVisibleAgents(await loadAgentCatalog(adapter));
        return reply.send(catalog);
      } finally {
        await closeCatalogAdapter(adapter);
      }
    } catch (err) {
      return sendCatalogFailure(reply, err);
    }
  });

  server.post("/api/workflows", async (request: FastifyRequest<{ Body: Omit<Workflow, "createdAt" | "updatedAt"> }>, reply) => {
    try {
      const body = request.body;

      // Validate structure
      const validation = validateWorkflowInput(body);
      if (!validation.valid) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Invalid workflow definition",
          details: validation.errors,
        });
      }

      // Validate provided assignments; empty stages remain valid drafts.
      let catalogErrors: string[];
      try {
        catalogErrors = await validateCatalogAssignments(
          {
            ...body,
            id: "temp",
            stages: body.stages,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          "assigned-only",
        );
      } catch (err) {
        return sendCatalogFailure(reply, err);
      }

      if (catalogErrors.length > 0) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Invalid workflow agent assignments",
          details: catalogErrors,
        });
      }

      const workflow = createWorkflow(db, body);
      return reply.status(201).send(workflow);
    } catch (err) {
      console.error("[API] Error creating workflow:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.get("/api/workflows/:id", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try {
      const workflow = getWorkflow(db, request.params.id);

      if (!workflow) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Workflow ${request.params.id} not found`,
        });
      }

      return reply.send(workflow);
    } catch (err) {
      console.error("[API] Error getting workflow:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.put("/api/workflows/:id", async (request: FastifyRequest<{ Params: { id: string }; Body: Partial<Workflow> }>, reply) => {
    try {
      const body = request.body;
      const currentWorkflow = getWorkflow(db, request.params.id);

      if (!currentWorkflow) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Workflow ${request.params.id} not found`,
        });
      }

      // Merge with existing data
      const updatedWorkflow = {
        ...currentWorkflow,
        ...body,
        id: currentWorkflow.id,
        stages: (body.stages ?? currentWorkflow.stages).map((stage, index) => ({
          ...stage,
          order: stage.order ?? index,
        })),
      };

      // Validate structure
      const validation = validateWorkflow(updatedWorkflow);
      if (!validation.valid) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Invalid workflow definition",
          details: validation.errors,
        });
      }

      // Validate provided assignments before mutating the stored workflow.
      let catalogErrors: string[];
      try {
        catalogErrors = await validateCatalogAssignments(updatedWorkflow, "assigned-only");
      } catch (err) {
        return sendCatalogFailure(reply, err);
      }

      if (catalogErrors.length > 0) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Invalid workflow agent assignments",
          details: catalogErrors,
        });
      }

      updateWorkflow(db, updatedWorkflow);

      // Return the persisted workflow so the client can trust the response
      // shape (camelCase timestamps, parsed stage assignments) instead of the
      // merged request object.
      const saved = getWorkflow(db, request.params.id);
      if (!saved) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Workflow ${request.params.id} not found after update`,
        });
      }

      return reply.send(saved);
    } catch (err) {
      console.error("[API] Error updating workflow:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.delete("/api/workflows/:id", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try {
      const workflowId = request.params.id;

      // Refuse deletion while an execution is live. Cascading the execution
      // rows away mid-run would orphan the adapter process and lose the only
      // record of what is running. Historical executions still cascade exactly
      // as before once they are terminal.
      const running = db
        .prepare(`SELECT id FROM workflow_executions WHERE workflow_id = ? AND status = 'running'`)
        .all(workflowId) as { id: string }[];
      const busy = new Set(running.map((row) => row.id));
      if (launcherPromise !== null) {
        const launcher = await launcherPromise;
        for (const executionId of launcher.listInFlight()) {
          const row = db
            .prepare(`SELECT 1 AS present FROM workflow_executions WHERE id = ? AND workflow_id = ?`)
            .get(executionId, workflowId) as { present?: number } | undefined;
          if (row !== undefined) busy.add(executionId);
        }
      }
      if (busy.size > 0) {
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message: `Workflow ${workflowId} has a running execution; cancel it before deleting the workflow`,
          executionIds: [...busy],
        });
      }

      const deleted = deleteWorkflow(db, workflowId);

      if (!deleted) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Workflow ${workflowId} not found`,
        });
      }

      return reply.status(204).send();
    } catch (err) {
      console.error("[API] Error deleting workflow:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Project management endpoints

  server.get("/api/projects", async (_request, reply) => {
    try {
      const projectsStmt = db.prepare(`
        SELECT id, name, path, is_default, created_at, updated_at 
        FROM projects 
        ORDER BY is_default DESC, name ASC
      `);
      const rows = projectsStmt.all() as unknown as {
        id: string;
        name: string;
        path: string;
        is_default: number;
        created_at: number;
        updated_at: number;
      }[];

      return reply.send(
        rows.map((row) => ({
          id: row.id,
          name: row.name,
          path: row.path,
          isDefault: Boolean(row.is_default),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
      );
    } catch (err) {
      console.error("[API] Error listing projects:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.post("/api/projects/select-directory", async (request, reply) => {
    const remoteAddress = request.socket.remoteAddress ?? request.ip;
    if (
      !isLoopbackAddress(remoteAddress) ||
      !isLocalOrigin(request.headers.origin)
    ) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "Directory selection is only available from the local Diakosys application",
      });
    }

    // This endpoint intentionally accepts no parameters. Ignoring unknown
    // fields would be safe, but rejecting them makes the contract explicit and
    // prevents the route from becoming a general-purpose filesystem API.
    const body = request.body;
    if (
      body !== undefined &&
      body !== null &&
      (typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).length > 0)
    ) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "This endpoint does not accept request parameters",
      });
    }

    if (Object.keys(request.query as Record<string, unknown>).length > 0) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "This endpoint does not accept request parameters",
      });
    }

    try {
      const result = await directoryPicker.selectDirectory();
      if (result.status === "cancelled") {
        return reply.send({ cancelled: true });
      }

      const validation = validateProjectDirectory(result.path, dbPath);
      if (!validation.ok) {
        return reply.status(validation.statusCode).send({
          statusCode: validation.statusCode,
          error: validation.statusCode === 403 ? "Forbidden" : "Bad Request",
          message: validation.message,
        });
      }

      return reply.send({ cancelled: false, path: validation.path });
    } catch (err) {
      if (err instanceof DirectoryPickerBusyError) {
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message: err.message,
        });
      }

      if (err instanceof DirectoryPickerError) {
        const statusCode =
          err.code === "timeout" ? 504 : err.code === "unavailable" ? 503 : 500;
        const error =
          statusCode === 504
            ? "Gateway Timeout"
            : statusCode === 503
              ? "Service Unavailable"
              : "Internal Server Error";
        console.error(`[API] Directory picker error (${err.code}):`, err.message);
        return reply.status(statusCode).send({
          statusCode,
          error,
          message: err.message,
        });
      }

      console.error(
        "[API] Unexpected directory picker error:",
        err instanceof Error ? err.message : String(err),
      );
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: "The folder picker could not be opened.",
      });
    }
  });

  server.post("/api/projects", async (request: FastifyRequest<{ Body: { name?: string; projectDirPath?: string } }>, reply) => {
    try {
      const { name, projectDirPath } = request.body ?? {};

      if (!name || !projectDirPath) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Project name and path are required",
        });
      }

      const validation = validateProjectDirectory(projectDirPath, dbPath);
      if (!validation.ok) {
        return reply.status(validation.statusCode).send({
          statusCode: validation.statusCode,
          error: validation.statusCode === 403 ? "Forbidden" : "Bad Request",
          message: validation.message,
        });
      }

      const normalizedPath = validation.path;

      // Check for duplicate
      const existing = db.prepare("SELECT id FROM projects WHERE path = ?").get(normalizedPath);
      if (existing) {
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message: `Project with path "${normalizedPath}" already exists`,
        });
      }

      const now = Date.now();
      const id = `proj_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      db.prepare(`INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
        id,
        name,
        normalizedPath,
        now,
        now,
      );

      return reply.status(201).send({
        id,
        name,
        path: normalizedPath,
        isDefault: false,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      console.error("[API] Error handling project registration:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.delete("/api/projects/:id", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try {
      const project = db.prepare("SELECT id, name, path FROM projects WHERE id = ?").get(request.params.id) as
        | { id: string; name: string; path: string }
        | undefined;
      if (!project) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Project ${request.params.id} not found`,
        });
      }

      // Workflows store the project directory path they execute in
      // (projectDirectory), not the registry row id, so the reference check
      // must match the stored path.
      const usage = db.prepare("SELECT COUNT(*) as count FROM workflows WHERE project_directory = ?").get(project.path);
      if (usage && Number(usage.count) > 0) {
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message: `Cannot delete project "${project.name}" - it is referenced by existing workflows`,
        });
      }

      db.prepare("DELETE FROM projects WHERE id = ?").run(request.params.id);

      return reply.status(204).send();
    } catch (err) {
      console.error("[API] Error deleting project:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.put("/api/projects/:id/default", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try {
      const existing = db.prepare("SELECT id FROM projects WHERE id = ?").get(request.params.id);
      if (!existing) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Project ${request.params.id} not found`,
        });
      }

      const now = Date.now();
      // Exactly one project is the default: one atomic statement flips the
      // chosen row on and every other row off so ordering never depends on
      // which flag was written last.
      db.prepare(
        `UPDATE projects
         SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END,
             updated_at = CASE WHEN id = ? THEN ? ELSE updated_at END`,
      ).run(request.params.id, request.params.id, now);

      const updated = db.prepare("SELECT * FROM projects WHERE id = ?").get(request.params.id) as SqlRow;
      return reply.send({
        id: String(updated.id),
        name: String(updated.name),
        path: String(updated.path),
        isDefault: Boolean(updated.is_default),
        createdAt: Number(updated.created_at),
        updatedAt: Number(updated.updated_at),
      });
    } catch (err) {
      console.error("[API] Error setting default project:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.put("/api/projects/:id", async (request: FastifyRequest<{ Params: { id: string }; Body: { name?: string; projectDirPath?: string } }>, reply) => {
    try {
      const { name, projectDirPath } = request.body ?? {};

      // Get existing project
      const existing = db.prepare("SELECT * FROM projects WHERE id = ?").get(request.params.id) as
        | SqlRow
        | undefined;
      if (!existing) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Project ${request.params.id} not found`,
        });
      }

      let nextPath = String(existing.path);

      // Validate new path if provided
      if (projectDirPath !== undefined) {
        const validation = validateProjectDirectory(projectDirPath, dbPath);
        if (!validation.ok) {
          return reply.status(validation.statusCode).send({
            statusCode: validation.statusCode,
            error: validation.statusCode === 403 ? "Forbidden" : "Bad Request",
            message: validation.message,
          });
        }

        nextPath = validation.path;

        // Check for duplicate (excluding current path)
        const existingPath = db.prepare("SELECT id FROM projects WHERE path = ? AND id != ?").get(nextPath, request.params.id);
        if (existingPath) {
          return reply.status(409).send({
            statusCode: 409,
            error: "Conflict",
            message: `Project with path "${nextPath}" already exists`,
          });
        }
      }

      const nextName = name ?? String(existing.name);
      const now = Date.now();
      db.prepare(`UPDATE projects SET name = ?, path = ?, updated_at = ? WHERE id = ?`).run(
        nextName,
        nextPath,
        now,
        request.params.id,
      );

      return reply.send({
        id: request.params.id,
        name: nextName,
        path: nextPath,
        isDefault: Boolean(existing.is_default),
        createdAt: Number(existing.created_at),
        updatedAt: now,
      });
    } catch (err) {
      console.error("[API] Error updating project:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Workflow Execution endpoints

  server.get("/api/workflows/:id/executions", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try {
      const workflow = getWorkflow(db, request.params.id);
      if (!workflow) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Workflow ${request.params.id} not found`,
        });
      }
      return reply.send(listExecutionsForWorkflow(db, request.params.id));
    } catch (err) {
      console.error("[API] Error listing executions:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.get(
    "/api/workflows/:id/executions/:executionId",
    async (request: FastifyRequest<{ Params: { id: string; executionId: string } }>, reply) => {
      try {
        const execution = getExecution(db, request.params.executionId);
        if (execution?.workflowId !== request.params.id) {
          return reply.status(404).send({
            statusCode: 404,
            error: "Not Found",
            message: `Execution ${request.params.executionId} not found for workflow ${request.params.id}`,
          });
        }
        return reply.send(execution);
      } catch (err) {
        console.error("[API] Error getting execution:", err instanceof Error ? err.message : String(err));
        return reply.status(500).send({
          statusCode: 500,
          error: "Internal Server Error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  server.get(
    "/api/workflows/:id/executions/:executionId/activity",
    async (
      request: FastifyRequest<{
        Params: { id: string; executionId: string };
        Querystring: { limit?: string };
      }>,
      reply,
    ) => {
      try {
        const execution = getExecution(db, request.params.executionId);
        if (execution?.workflowId !== request.params.id) {
          return reply.status(404).send({
            statusCode: 404,
            error: "Not Found",
            message: `Execution ${request.params.executionId} not found for workflow ${request.params.id}`,
          });
        }
        const rawLimit = Number(request.query?.limit ?? 500);
        const limit = Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 500;
        return reply.send(listWorkflowActivity(db, request.params.executionId, limit));
      } catch (err) {
        console.error("[API] Error listing workflow activity:", err instanceof Error ? err.message : String(err));
        return reply.status(500).send({
          statusCode: 500,
          error: "Internal Server Error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  server.post("/api/workflows/:id/execute", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    try {
      const workflow = getWorkflow(db, request.params.id);
      if (!workflow) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Workflow ${request.params.id} not found`,
        });
      }

      // Validate structure
      const validation = validateWorkflow(workflow);
      if (!validation.valid) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Workflow cannot be executed",
          details: validation.errors,
        });
      }

      const unassigned = workflow.stages.filter(
        (stage) => !Array.isArray(stage.agentAssignments) || stage.agentAssignments.length === 0,
      );
      if (unassigned.length > 0) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Workflow cannot be executed because some stages have no assigned agent",
          details: unassigned.map((stage) => `Stage "${stage.name}" has no agent assigned`),
        });
      }

      // Fail closed: catalog validation completes before any execution record
      // or launcher work begins.
      let catalogErrors: string[];
      try {
        catalogErrors = await validateCatalogAssignments(workflow, "all-stages");
      } catch (err) {
        return sendCatalogFailure(reply, err);
      }

      if (catalogErrors.length > 0) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Workflow cannot be executed - invalid agent assignments",
          details: catalogErrors,
        });
      }

      const launcher = await getLauncher();
      let authority: CoordinatorAuthority;
      try {
        authority = await launcher.acquireCoordinator();
      } catch (err) {
        if (err instanceof CoordinatorUnavailableError) {
          return reply.status(409).send({
            statusCode: 409,
            error: "Conflict",
            message: err.message,
          });
        }
        throw err;
      }

      let execution: WorkflowExecution;
      let created = false;
      try {
        const result = createOrGetActiveExecution(db, workflow);
        execution = result.execution;
        created = result.created;
      } catch (err) {
        launcher.releaseCoordinator();
        throw err;
      }

      let start: WorkflowLaunchStart;
      try {
        start = launcher.start(execution.id, workflow, authority);
      } catch (err) {
        launcher.releaseCoordinator();
        throw err;
      }

      if (start.status === "already-running") {
        launcher.releaseCoordinator();
      } else if (start.status === "startup-failed") {
        const failed = getExecution(db, execution.id) ?? execution;
        return reply.status(500).send({
          statusCode: 500,
          error: "Internal Server Error",
          message: `Workflow execution could not start: ${start.error}`,
          executionId: execution.id,
          execution: failed,
        });
      }

      const current = getExecution(db, execution.id) ?? execution;
      return reply.status(created && start.status === "started" ? 201 : 200).send(current);
    } catch (err) {
      console.error("[API] Error starting execution:", err instanceof Error ? err.message : String(err));
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.post(
    "/api/workflows/:id/executions/:executionId/cancel",
    async (request: FastifyRequest<{ Params: { id: string; executionId: string } }>, reply) => {
      try {
        const execution = getExecution(db, request.params.executionId);
        if (execution?.workflowId !== request.params.id) {
          return reply.status(404).send({
            statusCode: 404,
            error: "Not Found",
            message: `Execution ${request.params.executionId} not found for workflow ${request.params.id}`,
          });
        }

        if (!cancelExecution(db, execution.id)) {
          const current = getExecution(db, execution.id) ?? execution;
          return reply.status(409).send({
            statusCode: 409,
            error: "Conflict",
            message: `Execution ${execution.id} is ${current.status} and cannot be cancelled`,
            execution: current,
          });
        }

        // Propagate the cancellation to the in-flight executor and wait
        // (bounded) for it to settle. The lock must not outlive a cancelled
        // coordinator merely because its stage prompt was still running.
        if (launcherPromise !== null) {
          try {
            const launcher = await launcherPromise.catch(() => null);
            if (launcher !== null) {
              await launcher.cancelExecution(execution.id);
            }
          } catch (err) {
            console.error(
              "[API] Failed to propagate execution cancellation:",
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        return reply.send(getExecution(db, execution.id) ?? execution);
      } catch (err) {
        console.error("[API] Error cancelling execution:", err instanceof Error ? err.message : String(err));
        return reply.status(500).send({
          statusCode: 500,
          error: "Internal Server Error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );
  server.post(
    "/api/workflows/:id/executions/:executionId/stages/:stageIndex/retry",
    async (request: FastifyRequest<{ Params: { id: string; executionId: string; stageIndex: number } }>, reply) => {
      try {
        const execution = getExecution(db, request.params.executionId);
        if (execution?.workflowId !== request.params.id) {
          return reply.status(404).send({
            statusCode: 404,
            error: "Not Found",
            message: `Execution ${request.params.executionId} not found for workflow ${request.params.id}`,
          });
        }

        // Validate that no other execution is currently active
        const activeExecutions = db.prepare("SELECT id FROM workflow_executions WHERE workflow_id = ? AND status = 'running'").all(request.params.id) as { id: string }[];
        if (activeExecutions.length > 0 && activeExecutions.some(e => e.id !== execution.id)) {
          return reply.status(409).send({
            statusCode: 409,
            error: "Conflict",
            message: "Another workflow execution is already running",
          });
        }

        // Check that the execution can be retried (must be failed or cancelled with retryable state)
        if (execution.status !== "failed" && execution.status !== "cancelled") {
          return reply.status(400).send({
            statusCode: 400,
            error: "Bad Request",
            message: `Execution is in status '${execution.status}' and cannot be retried`,
          });
        }

        // Get the stage to retry. Fastify route params arrive as strings, so the
        // index is normalised to a number before it is compared with stage rows.
        const stages = getExecutionStages(db, execution.id);
        const targetStageIndex = Number(request.params.stageIndex);
        if (!Number.isInteger(targetStageIndex) || targetStageIndex < 0) {
          return reply.status(400).send({
            statusCode: 400,
            error: "Bad Request",
            message: `Stage index '${request.params.stageIndex}' is not a valid stage index`,
          });
        }

        const targetStage = stages.find((stage) => stage.stageIndex === targetStageIndex);
        if (targetStage?.status !== "failed") {
          return reply.status(400).send({
            statusCode: 400,
            error: "Bad Request",
            message: `Stage ${targetStageIndex} is not in a failed state and cannot be retried`,
          });
        }

        // Check retry limit (default max 3 attempts total)
        const retryAttempts = Number(execution.retryAttempts ?? 0);
        if (retryAttempts >= 3) {
          return reply.status(429).send({
            statusCode: 429,
            error: "Too Many Requests",
            message: `Maximum retry attempts (${3}) exceeded for this execution`,
          });
        }

        // Validate that all preceding stages have completed successfully
        for (let i = 0; i < targetStageIndex; i++) {
          const prevStage = stages.find(s => s.stageIndex === i);
          if (prevStage?.status !== "success") {
            return reply.status(400).send({
              statusCode: 400,
              error: "Bad Request",
              message: `Cannot retry stage ${targetStageIndex}: preceding stage ${i} has not completed successfully`,
            });
          }
        }

        // Get workflow to check downstream stages
        const workflow = getWorkflow(db, execution.workflowId);
        if (!workflow) {
          return reply.status(404).send({
            statusCode: 404,
            error: "Not Found",
            message: `Workflow ${execution.workflowId} not found`,
          });
        }

        // The retry runs through the same launcher as a normal execution: it owns
        // the coordinator lease, the adapter lifecycle, and in-flight bookkeeping.
        const launcher = await getLauncher();
        let coordinatorAuthority: CoordinatorAuthority;
        try {
          coordinatorAuthority = await launcher.acquireCoordinator();
        } catch (err) {
          if (err instanceof CoordinatorUnavailableError) {
            return reply.status(409).send({
              statusCode: 409,
              error: "Conflict",
              message: "Another coordinator owns the orchestrator lock, so the retry could not start",
            });
          }
          throw err;
        }

        // The retry itself records the attempt counter and the per-stage history
        // once its lease claim is won, so a rejected retry never consumes an
        // attempt.
        const result = await launcher.retry(execution.id, workflow, targetStageIndex, coordinatorAuthority);

        if (result.started) {
          const retried = getExecution(db, execution.id);
          return reply.send({
            statusCode: 200,
            message: `Retry started for stage ${targetStageIndex} (attempt ${result.attempt ?? retryAttempts + 1})`,
            executionId: execution.id,
            stageIndex: targetStageIndex,
            retryAttempt: result.attempt ?? retryAttempts + 1,
            executionStatus: retried?.status ?? "running",
          });
        }

        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: result.error ?? `Failed to start retry for stage ${targetStageIndex}`,
        });
      } catch (err) {
        console.error("[API] Error retrying stage:", err instanceof Error ? err.message : String(err));
        return reply.status(500).send({
          statusCode: 500,
          error: "Internal Server Error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  // Execution endpoints
  server.get("/api/executions", async (_request, reply) => {
    try {
      const runsList = runs.listRuns();

      return reply.send(runsList);
    } catch (err) {
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.get("/api/executions/:id", async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const { id } = request.params;

    try {
      const status = runs.statusOf(id);
      const areasCompleted = runs.areaCountOf(id);
      const error = runs.errorOf(id);

      if (status === "interrupted") {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Discovery run ${id} not found`,
        });
      }

      // Build response from available methods
      const runsList = runs.listRuns();
      const run = runsList.find((r) => r.id === id);

      if (!run) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Discovery run ${id} not found`,
        });
      }

      return reply.send({
        ...run,
        status,
        areasCompleted,
        error: error ?? null,
      });
    } catch (err) {
      return reply.status(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // ——— Phase 2D: Analytics & Observability (read-only aggregations) ———

  const analyticsError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof AnalyticsValidationError) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: err.message,
      });
    }
    console.error("[API] Analytics query failed:", err instanceof Error ? err.message : String(err));
    return reply.status(500).send({
      statusCode: 500,
      error: "Internal Server Error",
      message: err instanceof Error ? err.message : String(err),
    });
  };

  server.get(
    "/api/analytics/executions",
    async (
      request: FastifyRequest<{ Querystring: { from?: string; to?: string; interval?: string } }>,
      reply,
    ) => {
      try {
        const range = resolveRange(request.query?.from, request.query?.to);
        const bucketMs = resolveBucket(request.query?.interval, range);
        return reply.send(getExecutionMetrics(db, range, bucketMs));
      } catch (err) {
        return analyticsError(reply, err);
      }
    },
  );

  server.get(
    "/api/analytics/tasks",
    async (
      request: FastifyRequest<{ Querystring: { from?: string; to?: string; interval?: string } }>,
      reply,
    ) => {
      try {
        const range = resolveRange(request.query?.from, request.query?.to);
        const bucketMs = resolveBucket(request.query?.interval, range);
        return reply.send(getTaskThroughput(db, range, bucketMs));
      } catch (err) {
        return analyticsError(reply, err);
      }
    },
  );

  server.get(
    "/api/analytics/agents",
    async (
      request: FastifyRequest<{ Querystring: { from?: string; to?: string; interval?: string } }>,
      reply,
    ) => {
      try {
        const range = resolveRange(request.query?.from, request.query?.to);
        const bucketMs = resolveBucket(request.query?.interval, range);
        return reply.send(getAgentPerformance(db, range, bucketMs));
      } catch (err) {
        return analyticsError(reply, err);
      }
    },
  );

  server.get(
    "/api/analytics/events",
    async (
      request: FastifyRequest<{
        Querystring: {
          from?: string;
          to?: string;
          eventType?: string;
          aggregateType?: string;
          aggregateId?: string;
          agentId?: string;
          q?: string;
          page?: string;
          pageSize?: string;
          sort?: string;
          direction?: string;
          cursor?: string;
          limit?: string;
        };
      }>,
      reply,
    ) => {
      try {
        const range = resolveRange(request.query?.from, request.query?.to);
        const rawLimit = request.query?.limit;
        const rawCursor = request.query?.cursor;
        const rawPage = request.query?.page;
        const rawPageSize = request.query?.pageSize;
        const rawSort = request.query?.sort;
        const rawDirection = request.query?.direction;

        const hasCursorParams =
          (rawLimit !== undefined && rawLimit !== "") ||
          (rawCursor !== undefined && rawCursor !== "");
        const hasPageParams =
          (rawPage !== undefined && rawPage !== "") ||
          (rawPageSize !== undefined && rawPageSize !== "") ||
          (rawSort !== undefined && rawSort !== "") ||
          (rawDirection !== undefined && rawDirection !== "");

        if (hasCursorParams && hasPageParams) {
          throw new AnalyticsValidationError(
            "cursor/limit pagination cannot be combined with page, pageSize, sort, or direction",
          );
        }

        if (hasCursorParams) {
          let limit = 50;
          if (rawLimit !== undefined && rawLimit !== "") {
            const parsed = Number(rawLimit);
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
              throw new AnalyticsValidationError("limit must be an integer between 1 and 200");
            }
            limit = parsed;
          }

          let cursor: number | undefined;
          if (rawCursor !== undefined && rawCursor !== "") {
            const parsed = Number(rawCursor);
            if (!Number.isInteger(parsed) || parsed < 0) {
              throw new AnalyticsValidationError("cursor must be a non-negative integer");
            }
            cursor = parsed;
          }

          return reply.send(
            searchEventLog(db, {
              range,
              // searchEventLog treats an empty filter as "no filter", so an empty
              // query parameter behaves the same as an absent one either way.
              eventType: request.query?.eventType ?? undefined,
              aggregateType: request.query?.aggregateType ?? undefined,
              aggregateId: request.query?.aggregateId ?? undefined,
              agentId: request.query?.agentId ?? undefined,
              query: request.query?.q ?? undefined,
              cursor,
              limit,
            }),
          );
        }

        let page = 1;
        if (rawPage !== undefined && rawPage !== "") {
          const parsed = Number(rawPage);
          if (!Number.isInteger(parsed) || parsed < 1) {
            throw new AnalyticsValidationError("page must be a positive integer");
          }
          page = parsed;
        }

        const isPageSize = (value: number): value is EventPageSize =>
          EVENT_PAGE_SIZES.some((size) => size === value);
        let pageSize: EventPageSize = DEFAULT_EVENT_PAGE_SIZE;
        if (rawPageSize !== undefined && rawPageSize !== "") {
          const parsed = Number(rawPageSize);
          if (!Number.isInteger(parsed) || !isPageSize(parsed)) {
            throw new AnalyticsValidationError(
              `pageSize must be one of ${EVENT_PAGE_SIZES.join(", ")}`,
            );
          }
          pageSize = parsed;
        }

        const isEventSort = (value: string): value is EventSortColumn =>
          EVENT_SORT_COLUMNS.some((column) => column === value);
        let sort: EventSortColumn = DEFAULT_EVENT_SORT;
        if (rawSort !== undefined && rawSort !== "") {
          if (!isEventSort(rawSort)) {
            throw new AnalyticsValidationError(
              `sort must be one of ${EVENT_SORT_COLUMNS.join(", ")}`,
            );
          }
          sort = rawSort;
        }

        let direction: SortDirection;
        if (rawDirection !== undefined && rawDirection !== "") {
          if (rawDirection !== "asc" && rawDirection !== "desc") {
            throw new AnalyticsValidationError("direction must be 'asc' or 'desc'");
          }
          direction = rawDirection;
        } else {
          direction = sort === DEFAULT_EVENT_SORT ? "desc" : "asc";
        }

        return reply.send(
          searchEventLog(db, {
            range,
            eventType: request.query?.eventType ?? undefined,
            aggregateType: request.query?.aggregateType ?? undefined,
            aggregateId: request.query?.aggregateId ?? undefined,
            agentId: request.query?.agentId ?? undefined,
            query: request.query?.q ?? undefined,
            page,
            pageSize,
            sort,
            direction,
          }),
        );
      } catch (err) {
        return analyticsError(reply, err);
      }
    },
  );

  server.get(
    "/api/analytics/events/types",
    async (_request, reply) => {
      try {
        return reply.send({
          eventTypes: distinctEventTypes(db),
          aggregateTypes: distinctAggregateTypes(db),
        });
      } catch (err) {
        return analyticsError(reply, err);
      }
    },
  );

  server.get(
    "/api/analytics/events/:id",
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      try {
        const event = getEventDetail(db, request.params.id);
        if (!event) {
          return reply.status(404).send({
            statusCode: 404,
            error: "Not Found",
            message: `Event ${request.params.id} not found`,
          });
        }
        return reply.send(event);
      } catch (err) {
        return analyticsError(reply, err);
      }
    },
  );

  // Lifecycle events SSE endpoint
  const apiEventsHandler = (request: FastifyRequest, reply: FastifyReply) => {
    // Support Last-Event-ID for reconnection replay
    const lastEventIdHeader = request.headers["last-event-id"];
    const lastEventId = typeof lastEventIdHeader === "string" ? lastEventIdHeader : undefined;
    const query = request.query as { live?: unknown; executionId?: unknown } | undefined;
    const liveOnly = query?.live === "1" || query?.live === "true" || query?.live === 1;
    const executionFilter =
      typeof query?.executionId === "string" && query.executionId.length > 0
        ? query.executionId
        : undefined;

    // Helper function for formatting SSE messages. The id line lets EventSource
    // send Last-Event-ID automatically when it reconnects.
    const formatSSE = (event: { id?: string }): string => {
      const idLine = event.id ? `id: ${event.id}\n` : "";
      return `${idLine}data: ${JSON.stringify(event)}\n\n`;
    };

    // Send initial connection event
    const initEvent = {
      id: `init_${Date.now()}`,
      timestamp: Date.now(),
      eventType: "system.connected",
      aggregateType: "system",
      aggregateId: "api",
      payload: {
        message: "SSE connection established",
        schemaVersion: 1,
      },
      schemaVersion: 1,
    };

    const acceptsSSE = (request.headers.accept ?? "").includes("text/event-stream");

    // Plain fetch callers are not EventSource clients. Keep the existing
    // one-shot handshake behavior for them so they do not wait forever.
    if (!acceptsSSE) {
      reply.header("content-type", "text/event-stream");
      reply.header("cache-control", "no-cache");
      reply.header("connection", "keep-alive");
      return reply.send(formatSSE(initEvent));
    }

    console.log(`[SSE] Client connected with Last-Event-ID: ${lastEventId}`);

    // Hijack the response so Fastify does not end the stream after one write.
    reply.hijack();
    const raw = reply.raw;
    // reply.hijack() bypasses Fastify hooks, so the registered CORS plugin never
    // runs for this stream. Echo the request origin ourselves, otherwise a
    // browser opening EventSource from a different origin (for example the Vite
    // dev server on :5173 against an API on another port) silently fails the
    // connection and the UI shows "Disconnected".
    const corsHeaders: Record<string, string> = {};
    const requestOrigin = request.headers.origin;
    if (typeof requestOrigin === "string" && requestOrigin !== "") {
      corsHeaders["Access-Control-Allow-Origin"] = requestOrigin;
    }

    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...corsHeaders,
    });

    let closed = false;

    const send = (chunk: string) => {
      if (closed || raw.writableEnded || raw.destroyed) return;
      raw.write(chunk);
    };

    raw.write("retry: 3000\n\n");
    send(formatSSE(initEvent));

    const heartbeat = setInterval(() => send(": heartbeat\n\n"), 15000);
    heartbeat.unref();

    // Subscribe after the handshake so replay events follow system.connected.
    // The EventBus delivers replay and live events in order and buffers events
    // published while replay is in progress.
    // Use eventBus to ensure SSE uses the same DB-backed bus as store.ts.
    // `live=1` skips the initial historical replay (reconnects still replay
    // from Last-Event-ID), and `executionId` isolates one workflow execution
    // without changing the default unfiltered stream.
    const subscription = eventBus.subscribe(
      (event: EventEnvelope) => {
        if (executionFilter !== undefined && event.aggregateId !== executionFilter) return;
        send(formatSSE(event));
      },
      lastEventId,
      { liveOnly: liveOnly && lastEventId === undefined },
    );

    const cleanup = () => {
      if (closed) return;
      closed = true;
      subscription();
      clearInterval(heartbeat);
      if (!raw.writableEnded && !raw.destroyed) raw.end();
    };

    reply.raw.on("close", cleanup);
    reply.raw.on("error", cleanup);
    request.raw.on("aborted", cleanup);
  };

  server.get("/api/events", apiEventsHandler);

  /**
   * Notification read state.
   *
   * The header panel is a view over the persisted event rows, so the unread
   * indicator is derived from `sse_events.read_at` rather than from client
   * memory. GET returns the authoritative unread count; POST marks every stored
   * notification read inside one transaction and is safe to repeat.
   */
  const parseNotificationPagination = (raw: Record<string, unknown>) => {
    const readInteger = (value: unknown, fallback: number) => {
      if (value === undefined || value === "") return fallback;
      const parsed = Number(value);
      if (!Number.isInteger(parsed)) return undefined;
      return parsed;
    };

    const limit = readInteger(raw.limit, NOTIFICATION_DEFAULT_LIMIT);
    if (limit === undefined) return { message: "limit must be an integer" };
    if (limit < 1 || limit > NOTIFICATION_MAX_LIMIT) {
      return { message: `limit must be between 1 and ${NOTIFICATION_MAX_LIMIT}` };
    }

    const offset = readInteger(raw.offset, 0);
    if (offset === undefined) return { message: "offset must be an integer" };
    if (offset < 0) return { message: "offset must be zero or greater" };

    return { limit, offset };
  };

  server.get("/api/notifications", (request: FastifyRequest, reply: FastifyReply) => {
    const pagination = parseNotificationPagination(request.query as Record<string, unknown>);
    if ("message" in pagination) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: pagination.message,
      });
    }

    return reply.send(listNotifications(db, pagination.limit, pagination.offset));
  });

  server.post("/api/notifications/mark-read", (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body;
    if (body !== undefined && (typeof body !== "object" || body === null || Array.isArray(body))) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "Request body must be a JSON object",
      });
    }

    const readAtValue = (body as { readAt?: unknown } | undefined)?.readAt;
    if (readAtValue !== undefined) {
      if (typeof readAtValue !== "number" || !Number.isFinite(readAtValue) || readAtValue < 0) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "readAt must be a non-negative number",
        });
      }
    }

    const readAt = readAtValue ?? Date.now();
    const result = markAllNotificationsRead(db, readAt);
    const list = listNotifications(db, 1, 0);

    return reply.send({
      marked: result.marked,
      readAt: result.readAt,
      unread: list.unread,
      total: list.total,
    });
  });

  // Graceful shutdown handling. Fastify's synchronous `onClose` hook is called
  // with `done`; the drain work is async, so it runs in an inner promise that
  // calls `done()` once every resource is released.
  server.addHook("onClose", (_instance, done) => {
    console.log("[API] Server closing...");
    void (async () => {
      try {
        recoveryService?.stop();
      } catch (err) {
        console.error(
          "[API] Failed to stop workflow recovery service:",
          err instanceof Error ? err.message : String(err),
        );
      }
      try {
        if (launcherPromise !== null) {
          const launcher = await launcherPromise.catch(() => null);
          if (launcher !== null) {
            // Abort active prompts and wait for every execution to settle before
            // the database is closed underneath it.
            await launcher.shutdown();
          }
        }
      } catch (err) {
        console.error(
          "[API] Failed to drain workflow executions during shutdown:",
          err instanceof Error ? err.message : String(err),
        );
      }
      // FIX: Close database when it IS open (was inverted before)
      if (db?.isOpen) {
        closeDatabase(db);
      }
      done();
    })();
  });

  // Start server
  try {
    await server.listen({ host, port });
    console.log(`[API] Server listening at http://${host}:${port}`);
    console.log(`[API] Notifications available at http://${host}:${port}/api/notifications`);

    return server;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
      console.error(
        `[API] Port ${port} is already in use: another API instance is answering the frontend on it. ` +
          "Stop that instance, or start this one on a different port with DIAKOSYS_API_PORT and point " +
          "the Vite proxy at it with DIAKOSYS_API_URL.",
      );
    }
    console.error("[API] Failed to start server:", err instanceof Error ? err.message : String(err));
    throw err;
  }
}

export default createApiServer;

// Direct execution entrypoint - called when running `node src/server/api.ts`
if (import.meta.url === `file://${process.argv[1]}`) {
  const main = async () => {
    const server = await createApiServer();

    // Fastify does not install OS signal handlers. Without these, Ctrl+C /
    // SIGTERM terminates the process before the `onClose` hook can drain the
    // launcher and release the coordinator lock, leaving a dead-owner lease
    // that blocks new workflows until it expires.
    let shuttingDown = false;
    const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
      if (shuttingDown) {
        console.error(`[API] ${signal} received again; forcing exit`);
        process.exit(1);
      }
      shuttingDown = true;
      console.log(`[API] ${signal} received; shutting down gracefully...`);

      const forceExit = setTimeout(() => {
        console.error("[API] Graceful shutdown timed out; forcing exit");
        process.exit(1);
      }, 15_000);
      forceExit.unref();

      try {
        await server.close();
      } catch (err) {
        console.error(
          "[API] Error during graceful shutdown:",
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        clearTimeout(forceExit);
      }
      process.exit(0);
    };

    process.on("SIGINT", () => {
      void shutdown("SIGINT");
    });
    process.on("SIGTERM", () => {
      void shutdown("SIGTERM");
    });
  };

  main().catch((err) => {
    console.error("[API] Fatal error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

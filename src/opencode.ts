/**
 * Diakosys orchestrator — OpenCode adapter (dual-protocol).
 *
 * Supports both OpenCode CLI generations behind a single public contract:
 *   * v1 (CLI ≤ 1.x / SDK 1.19.x) — `src/opencode-v1.ts`
 *   * v2 (CLI ≥ 2.x / @opencode/client 2.x) — `src/opencode-v2.ts`
 *
 * The protocol is detected from the server's startup banner and can be forced
 * with the `DIAKOSYS_ORCHESTRATOR_OPENCODE_PROTOCOL` environment variable
 * ("v1" | "v2") for deterministic testing. Everything else — startup timeout,
 * shutdown, error propagation, port handling, and the `OpenCodeAdapter`
 * interface — is identical across both backends.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {DEFAULT_HOSTNAME} from "./defaults.ts";
import { spawnOpenCodeServer, type ServerHandle } from "./opencode-server.ts";
import { createV1Client, type V1Client } from "./opencode-v1.ts";
import { createV2Client, type V2Client } from "./opencode-v2.ts";

import { V1ClientImpl } from "./opencode-v1.ts";
import { V2ClientImpl } from "./opencode-v2.ts";
import { UnknownAgentError } from "./errors.ts";

export interface OpenCodePromptResult {
  sessionId: string;
  finish: string;
  role: string;
  text: string;
  raw: {
    info: { finish?: string; role?: string } | undefined;
    parts: unknown[];
  };
  /** Present for v2 prompts only: one aggregated, privacy-safe turn-statistics
   * snapshot collected from the SSE events the prompt already receives
   * (opencode-v2.ts). Other adapters omit it, and consumers may ignore it. */
  turnStats?: TurnStats;
}

/**
 * Privacy-safe, aggregated statistics for one prompt turn, collected by the
 * v2 backend from the SSE event stream it already subscribes to — no extra
 * model or HTTP request, and no effect on prompt behavior, results or
 * timeouts.
 *
 * Counts are OBSERVATIONS from received events: on a timed-out turn they can
 * be incomplete. Derived spans and token sums are `null` when no datapoint
 * was observed, so a missing measurement is never reported as a measured
 * zero. Only names, counts, durations, token numbers and event types are
 * recorded — never prompt, response, reasoning or tool input/output content.
 */
export interface TurnStats {
  sessionId: string;
  /** How the turn ended from the client's perspective: a terminal event was
   * reached ("completed"), or a stream/execution error surfaced ("error"). */
  outcome: "completed" | "error";
  /** Event type that ended the turn; null when no terminal event was
   * observed. */
  terminalEvent: string | null;
  /** Local wall time from prompt start to snapshot emission; null when
   * unmeasurable. */
  wallMs: number | null;
  /** Observed agent steps: distinct `step-start` parts, falling back to
   * `session.step.started` events when no part was observed. */
  steps: number;
  /** ms from prompt start to the first observed step start; null when no
   * step was observed. */
  firstStepAtMs: number | null;
  /** ms from prompt start to the last received event; null when no event
   * was received. */
  lastEventAtMs: number | null;
  /** Observed distinct tool calls grouped by tool name (empty object = none
   * observed). */
  toolCalls: Record<string, number>;
  /** Sum of completed tool-call durations (server-side timestamps); null
   * when no call reported both a start and an end. */
  toolSpanMs: number | null;
  /** wallMs minus toolSpanMs: time NOT attributed to a measured tool
   * execution — model generation, streaming, gaps between steps. It is NOT
   * pure model-generation time; null when either side is unknown. */
  unattributedSpanMs: number | null;
  /** Per-step usage summed over observed step finishes (the canonical
   * per-step source; aggregate usage events are never added on top); null
   * when no step reported usage. */
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | null;
  /** Per-step finish reasons in observed order; null when none observed. */
  finishReasons: string[] | null;
  /** Highest retry attempt observed on `session.status`. */
  retries: number;
}

/**
 * Normalized, privacy-safe activity observed from the OpenCode event stream.
 *
 * Reasoning events and tool input/output are deliberately excluded: the
 * activity monitor must never expose hidden reasoning or tool payloads that
 * may contain credentials, file contents, or environment values.
 */
export type OpenCodeActivity =
  | { type: "step.started"; step?: number }
  | {
      type: "step.completed";
      step?: number;
      finish?: string;
      tokens?: {
        input?: number;
        output?: number;
        reasoning?: number;
        cacheRead?: number;
        cacheWrite?: number;
      };
    }
  | { type: "text.delta"; text: string }
  | { type: "text.completed" }
  | {
      type: "tool.started" | "tool.completed" | "tool.failed";
      tool: string;
      toolCallId?: string;
      durationMs?: number;
    }
  | { type: "status"; status: string; attempt?: number };

export interface OpenCodeAdapter {
  readonly kind: "live" | "mock";
  readonly options: OpenCodeAdapterOptions;
  probe(): Promise<string>;
  /**
   * Verify that the adapter can actually serve requests (server reachable and
   * the agent catalog readable). Never throws: a failed probe is `false`.
   * Workflow stage execution calls this before starting a stage.
   */
  isReady(): Promise<boolean>;
  /**
   * Optional agent-aware readiness for routed adapters: probe the sub-adapter
   * that `agentId` actually runs with, so the readiness gate never checks a
   * shape that differs from the execution's routing. Returns the decision plus
   * an actionable, secret-safe `detail` when not ready (agent, resolution
   * source, underlying probe cause) — the failure is never silently swallowed.
   * A disabled assignment surfaces as `AssignedModelUnavailableError` from
   * resolution (explicit, no fallback). Absent on adapters without routing —
   * callers fall back to `isReady()`.
   */
  readinessFor?(agentId?: string): Promise<{ ready: boolean; detail?: string }>;
  /**
   * Create a brand-new session and switch the adapter to it, returning its
   * id. Every subsequent prompt() uses it until the next beginSession().
   *
   * Optional on purpose: adapters that never call it keep the previous
   * contract (the first prompt() lazily creates the one session it reuses —
   * see LiveOpenCodeAdapter.ensureSession). The discovery engine calls it
   * once per area so each area gets its own conversation history (an area's
   * prompts, responses and tool rounds must never leak into another area);
   * a failure here is reported against the area that requested the session.
   *
   * `directory` scopes the new session's working directory — the project the
   * agent reads and edits. When it is omitted the adapter's own
   * projectDirectory is used.
   */
  beginSession?(agent?: string, directory?: string): Promise<string>;
  /** List agents from the OpenCode server catalog. */
  listAgents(): Promise<AgentDescriptor[]>;
  /** Get a specific agent by ID for validation. */
  getAgent(agentId: string): Promise<AgentDescriptor>;
  prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
    /** Observational side channel; never affects the prompt result. */
    onActivity?: (activity: OpenCodeActivity) => void;
  }): Promise<OpenCodePromptResult>;
  abort(sessionId?: string): Promise<void>;
  activeSessionId(): string | undefined;
  close(): Promise<void>;
  /**
   * Report the model identity this adapter would use for `agentId`, so the
   * executor can snapshot the real provider/model per stage. Must never
   * include credentials. Absent on adapters without routing.
   */
  describeModel?(agentId?: string): {
    snapshot: {
      providerId: string | null;
      providerName: string;
      providerModelId: string;
      modelId: string | null;
    };
    source: "assignment" | "default";
  } | undefined;
}

/**
 * Agent descriptor used in the public catalog.
 */
export interface AgentDescriptor {
  id: string;
  name: string;
  description?: string;
  mode: "primary" | "subagent" | "all";
  hidden: boolean;
}

export interface OpenCodeAdapterOptions {
  projectDirectory: string;
  /** "provider/model" string; modelID may itself contain "/". */
  model: string;
  /** Optional primary agent name (e.g. "build"). */
  agent?: string;
  /** Headless server port (default 4096, SDK default). */
  port?: number;
  hostname?: string;
  /** ms for server startup (default 20_000). There is no per-prompt
   * deadline: a prompt runs to its terminal event or the caller cancels it. */
  startupTimeoutMs?: number;
  /** Directory of files read and edited by opencode; defaults to projectDirectory. */
  workDirectory?: string;
  /** Explicit OpenAI-compatible endpoint injected into the provider config (baseURL). */
  endpoint?: string;
  /**
   * Extra top-level keys merged over the spawned server's config (the global
   * opencode config with the endpoint patched). Top-level keys win entirely
   * (shallow merge), so e.g. a `permission` override replaces the global one.
   * Scoped per adapter instance: each LiveOpenCodeAdapter spawns its own
   * `opencode serve`, so e.g. discovery can deny state-changing tools without
   * touching the task-runner server.
   */
  configOverrides?: Record<string, unknown>;
  /** Optional readiness policy for v2 catalog reads. Tests can override with short timings. */
  catalogReadiness?: import("./opencode-v2.ts").CatalogReadinessOptions;
}

export function parseModelString(model: string): { providerID: string; modelID: string } {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(`invalid model string "${model}"; expected "<providerID>/<modelID>"`);
  }
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
}

const DEFAULT_STARTUP_MS = 20_000;

/**
 * Read the global OpenCode config and inject an explicit endpoint into the
 * provider block, in BOTH schemas.
 *
 *   * legacy: config.provider["<name>"].options / .settings.baseURL
 *   * current: config.providers["<name>"].settings.baseURL
 *
 * Returns undefined when it cannot be done safely (missing/unparsable config,
 * provider block absent or malformed, options/settings present but not an
 * object) — the caller must then fail loudly rather than silently keep a stale
 * endpoint. Never logs config content (may contain credentials).
 */
/** Replace the `baseURL` in a provider block's `options` and/or `settings`,
 *  ensuring both objects exist and the agentic request cap is disabled
 *  (`timeout: false`). Preserves everything else verbatim. Never touches the
 *  top-level config. */
function injectEndpoint(block: Record<string, unknown>, endpoint: string): Record<string, unknown> {
  if (isRecord(block.options)) {
    block.options = { ...block.options, baseURL: endpoint, timeout: false };
  } else {
    block.options = { baseURL: endpoint, timeout: false };
  }
  if (isRecord(block.settings)) {
    block.settings = { ...block.settings, baseURL: endpoint, timeout: false };
  } else {
    block.settings = { baseURL: endpoint, timeout: false };
  }
  return block;
}

export function configWithEndpoint(
  globalConfigPath: string,
  provider: string,
  endpoint: string,
): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    const raw = fs.readFileSync(globalConfigPath, "utf8");
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const config = parsed as {
    provider?: Record<string, unknown>;
    providers?: Record<string, unknown>;
  };
  // A present-but-malformed block must not silently fall back to a stale
  // endpoint. `null` counts as present-but-malformed, so check it explicitly
  // before providerBlock (which collapses null to undefined).
  const legacyPresent = config.provider?.[provider] !== undefined && config.provider?.[provider] !== null;
  const currentPresent = config.providers?.[provider] !== undefined;
  const legacy = providerBlock(config.provider, provider);
  const current = providerBlock(config.providers, provider);
  if (!legacyPresent && !currentPresent) return undefined;
  if (legacyPresent && legacy === undefined) return undefined;
  if (currentPresent && current === undefined) return undefined;
  // Both schemas present: both must be well-formed.
  if (legacyPresent && currentPresent) {
    if (!isRecord(legacy) || !isRecord(current)) return undefined;
    if (isMalformedBlock(legacy) || isMalformedBlock(current)) return undefined;
    config.provider = { ...config.provider, [provider]: injectEndpoint(legacy, endpoint) };
    config.providers = { ...config.providers, [provider]: injectEndpoint(current, endpoint) };
  } else if (legacy !== undefined) {
    config.provider = { ...config.provider, [provider]: injectEndpoint(legacy, endpoint) };
  } else if (currentPresent && isRecord(current)) {
    config.providers = { ...config.providers, [provider]: injectEndpoint(current, endpoint) };
  }
  return config;
}

/** True when the value is a non-null, non-array plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True when a block declares `options`/`settings` but they are not objects
 *  (i.e. the block is present-but-malformed). */
function isMalformedBlock(block: Record<string, unknown>): boolean {
  const options = block.options;
  const settings = block.settings;
  return (
    (options !== undefined && options !== null && (typeof options !== "object" || Array.isArray(options))) ||
    (settings !== undefined && settings !== null && (typeof settings !== "object" || Array.isArray(settings)))
  );
}

function providerBlock(
  block: Record<string, unknown> | undefined,
  provider: string,
): Record<string, unknown> | undefined {
  if (!isRecord(block)) return undefined;
  // The caller passes the whole provider map; return the named entry only.
  const entry = block[provider];
  if (!isRecord(entry)) return undefined;

  // Check for malformed blocks: options/settings must be objects if present
  const options = entry.options;
  const settings = entry.settings;
  if (
    (options !== undefined && options !== null && (typeof options !== "object" || Array.isArray(options))) ||
    (settings !== undefined && settings !== null && (typeof settings !== "object" || Array.isArray(settings)))
  ) {
    return undefined;
  }

  // Accept either schema: legacy (options), current (settings), or both
  return entry;
}

export function globalOpencodeConfigPath(home: string): string {
  return path.join(home, ".config", "opencode", "opencode.json");
}

/**
 * Detect the CLI generation from the server's startup banner line.
 *
 * v1 prints `opencode server listening on <url>`; v2 prints `server listening
 * on <url>`. v2's bare form is a subset of v1's prefixed form, so one banner
 * regex covers both — but only the banner line carries the "opencode " prefix
 * (the extracted url cannot), which is why detection reads the banner.
 */
function detectProtocol(banner: string): "v1" | "v2" {
  // v1's banner is prefixed with "opencode "; v2's is not.
  if (banner.includes("opencode ")) return "v1";
  return "v2";
}

/**
 * Live adapter: starts a headless `opencode serve` bound to localhost by default,
 * drives it with the protocol backend selected by banner.
 */
export class LiveOpenCodeAdapter implements OpenCodeAdapter {
  readonly kind = "live" as const;
  readonly options: Required<
    Pick<
      OpenCodeAdapterOptions,
      "projectDirectory" | "model" | "startupTimeoutMs"
    >
  > &
    OpenCodeAdapterOptions;
  private server: ServerHandle | null = null;
  private client: V1Client | V2Client | null = null;
  /** In-flight startup, shared by all concurrent callers. */
  private starting: Promise<void> | null = null;
  private currentSessionId: string | null = null;
  /** Track the agent bound to the current session for v2. */
  private currentSessionAgent: string | undefined = undefined;
  /**
   * Track the working directory the current v2 session was created with. A v2
   * session binds both its agent and its location at creation, so reusing a
   * session across two different project directories would run the second
   * prompt inside the first project's tree.
   */
  private currentSessionDirectory: string | undefined = undefined;
  private readonly modelProvider: string;
  private readonly modelId: string;
  private readonly locationDirectory: string;

  constructor(options: OpenCodeAdapterOptions) {
    const parsed = parseModelString(options.model);
    this.modelProvider = parsed.providerID;
    this.modelId = parsed.modelID;
    this.locationDirectory = options.projectDirectory;
    this.options = {
      projectDirectory: options.projectDirectory,
      model: options.model,
      agent: options.agent,
      port: options.port,
      hostname: options.hostname ?? DEFAULT_HOSTNAME,
      startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_MS,
      workDirectory: options.workDirectory ?? options.projectDirectory,
      endpoint: options.endpoint,
      configOverrides: options.configOverrides,
      catalogReadiness: options.catalogReadiness,
    };
  }

  private async start(): Promise<void> {
    if (this.server !== null && this.client !== null) return;
    // Concurrent callers (probe + prompt, catalog reads, stage execution)
    // must share one spawn: a second `opencode serve` would race for the same
    // configured port or leak an unreferenced child process.
    if (this.starting !== null) return this.starting;

    const attempt = this.startServer();
    this.starting = attempt;
    try {
      await attempt;
    } finally {
      if (this.starting === attempt) this.starting = null;
    }
  }

  private async startServer(): Promise<void> {
    const { hostname, port, startupTimeoutMs, endpoint, configOverrides } = this.options;
    let baseConfig: Record<string, unknown> | undefined;
    if (endpoint !== undefined) {
      baseConfig = configWithEndpoint(globalOpencodeConfigPath(os.homedir()), this.modelProvider, endpoint);
      // A present-but-unhonorable endpoint must fail loudly rather than
      // silently keep a stale provider baseURL (see configWithEndpoint).
      if (baseConfig === undefined) {
        throw new Error("cannot honor endpoint override (no parsable provider block in the global opencode config)");
      }
    }
    // Overrides are shallow-merged OVER the endpoint-patched global config so
    // a whole top-level key (e.g. `permission`) can be replaced wholesale.
    const config =
      configOverrides === undefined
        ? baseConfig
        : baseConfig === undefined
          ? { ...configOverrides }
          : { ...baseConfig, ...configOverrides };
    const server = await spawnOpenCodeServer({
      hostname: hostname ?? DEFAULT_HOSTNAME,
      port: port ?? 0,
      timeout: startupTimeoutMs ?? DEFAULT_STARTUP_MS,
      ...(config !== undefined ? { config } : {}),
    });
    try {
      const protocol = detectProtocol(server.banner ?? server.url);
      const client =
        protocol === "v1"
          ? createV1Client(server, {
              directory: this.options.projectDirectory,
              password: server.password,
              hostname: hostname ?? DEFAULT_HOSTNAME,
              port: port ?? 0,
              timeout: startupTimeoutMs ?? DEFAULT_STARTUP_MS,
            })
          : createV2Client(server, {
              directory: this.locationDirectory,
              location: { directory: this.locationDirectory },
              model: { providerID: this.modelProvider, modelID: this.modelId },
              // v2 selects the agent at session creation (no per-prompt agent);
              // undefined keeps the server default.
              agent: this.options.agent,
              password: server.password,
              hostname: hostname ?? DEFAULT_HOSTNAME,
              port: port ?? 0,
              timeout: startupTimeoutMs ?? DEFAULT_STARTUP_MS,
              catalogReadiness: this.options.catalogReadiness,
            });
      this.server = server;
      this.client = client;
    } catch (err) {
      // A spawned server without a client is unusable; never leak it.
      server.close();
      throw err;
    }
  }

  /** Create a session and make it the current one; the only create call site.
   *  `directory` scopes the session's working directory; without it the
   *  adapter's projectDirectory applies. */
  private async createSession(agent?: string, directory?: string): Promise<string> {
    const client = this.client;
    if (client === null || this.server === null) {
      throw new Error("opencode adapter not started");
    }
    // create() is the only session-creating call; callers must go through
    // ensureSession()/beginSession() so session ids stay tracked accurately.
    this.currentSessionId = await client.create(agent, directory);
    // For v2, the agent is bound at session creation; track it.
    // For v1, the agent is per-prompt; we still track what was requested.
    this.currentSessionAgent = agent ?? this.options.agent;
    // Record the directory the session was actually created with so a later
    // prompt for a different project cannot silently reuse it. With no explicit
    // directory the v2 client falls back to the adapter's own location, which
    // is constant for this adapter — store that resolved value so the reuse
    // check in ensureSession compares like with like.
    this.currentSessionDirectory = directory ?? this.locationDirectory;
    return this.currentSessionId;
  }


  /** Check connectivity without running a prompt; returns the server URL. */
  async probe(): Promise<string> {
    await this.start();
    if (this.client === null || this.server === null) {
      throw new Error("opencode adapter not started");
    }
    // the client was constructed with `directory`, which scopes all calls
    if (this.client instanceof V1ClientImpl) {
      const agents = await this.client.probe();
      if (agents === undefined || agents === null) {
        throw new Error("opencode agents probe failed");
      }
      return agents;
    }
    const agents = await this.client.probe();
    if (agents === undefined || agents === null) {
      throw new Error("opencode agents probe failed");
    }
    return agents;
  }

  /** Real readiness probe: starts the server if needed and verifies the agent
   *  catalog is readable. Returns false instead of throwing. */
  async isReady(): Promise<boolean> {
    try {
      await this.probe();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Start (if needed) and create a NEW session, replacing the current one.
   * Used by the discovery engine so every area runs in its own session: no
   * prompt/response history from a previous area is visible to the next.
   * A create failure rejects with the underlying client error — the caller
   * (the engine) attributes it to the area that asked for the session.
   */
  async beginSession(agent?: string, directory?: string): Promise<string> {
    await this.start();
    return this.createSession(agent, directory);
  }

  /**
   * Ensure the adapter has an active session. For v2 backends, creates a new
   * session when the requested agent or project directory differs from the
   * current session's, ensuring per-prompt agent selection and that a prompt
   * never runs inside another project's working directory. For v1 backends,
   * always reuses the same session (agent and project directory are passed per
   * prompt; a v1 session has no per-session location).
   */
  private async ensureSession(inputAgent?: string, directory?: string): Promise<string> {
    await this.start();
    // For v2: create new session if agent or directory differs
    if (this.client instanceof V2ClientImpl) {
      const effectiveAgent = inputAgent ?? this.options.agent;
      // An explicit directory always wins; without one the session keeps the
      // adapter's projectDirectory, which is constant for this adapter.
      const effectiveDirectory = directory ?? this.locationDirectory;
      if (
        this.currentSessionId !== null &&
        this.currentSessionAgent === effectiveAgent &&
        this.currentSessionDirectory === effectiveDirectory
      ) {
        return this.currentSessionId;
      }
      return this.createSession(effectiveAgent, directory);
    }
    // For v1: reuse existing session; agent is handled per-prompt
    if (this.currentSessionId === null) {
      return this.createSession(undefined, directory);
    }
    return this.currentSessionId;
  }

  async prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
    onActivity?: (activity: OpenCodeActivity) => void;
  }): Promise<OpenCodePromptResult> {
    await this.start();
    const client = this.client;
    if (client === null || this.server === null) {
      throw new Error("opencode adapter not started");
    }
    // Use ensureSession which handles v2 per-prompt agent selection
    await this.ensureSession(input.agent, input.directory);
    if (client instanceof V1ClientImpl) {
      const v1client = client as V1Client;
      return v1client.prompt({
        sessionId: this.currentSessionId ?? "",
        title: input.title,
        description: input.description,
        projectDirectory: input.directory,
        // Per-call agent wins; otherwise the configured primary agent from
        // the orchestrator config applies (runner/verify pass no agent).
        agent: input.agent ?? this.options.agent,
        tools: input.tools,
        model: parseModelString(this.options.model),
        onActivity: input.onActivity,
      });
    }
    const v2client = client as V2Client;
    return v2client.prompt({
      sessionId: this.currentSessionId ?? "",
      title: input.title,
      description: input.description,
      projectDirectory: input.directory,
      onActivity: input.onActivity,
    });
  }

  async abort(sessionId?: string): Promise<void> {
    const client = this.client;
    if (client === null) return;
    const target = sessionId ?? this.currentSessionId;
    if (target === null) return;
    try {
      await client.abort(target);
    } catch {
      // aborting an already-finished session is fine; late results are
      // discarded by the caller regardless
    }
  }

  activeSessionId(): string | undefined {
    return this.currentSessionId ?? undefined;
  }

  describeModel(): {
    snapshot: { providerId: string | null; providerName: string; providerModelId: string; modelId: string | null };
    source: "assignment" | "default";
  } {
    return {
      snapshot: { providerId: null, providerName: this.modelProvider, providerModelId: this.modelId, modelId: null },
      source: "default",
    };
  }

  async close(): Promise<void> {
    const pending = this.starting;
    if (pending !== null) {
      // A close during startup must wait for the attempt to settle, then close
      // whatever handle it produced. A failed attempt cleans up after itself.
      try {
        await pending;
      } catch {
        // startup failure: nothing was assigned
      }
    }
    this.currentSessionId = null;
    this.currentSessionAgent = undefined;
    this.currentSessionDirectory = undefined;
    if (this.server !== null) {
      this.server.close();
      this.server = null;
      this.client = null;
    }
  }

  /** List agents from the OpenCode server catalog. */
  async listAgents(): Promise<AgentDescriptor[]> {
    await this.start();
    const client = this.client;
    if (client === null || this.server === null) {
      throw new Error("opencode adapter not started");
    }
    // v2 uses agent.list(), v1 uses app.agents()
    if (client instanceof V2ClientImpl) {
      return (client as V2Client).listAgents(this.locationDirectory);
    }
    // v1: use appAgents and map results
    const v1client = client as import("./opencode-v1.ts").V1Client;
    const result = await v1client.appAgents();
    if (!result.data) {
      throw new Error("No agent data returned");
    }
    return result.data.map(mapV1Agent);
  }

  /** Get a specific agent by ID for validation. */
  async getAgent(agentId: string): Promise<AgentDescriptor> {
    await this.start();
    const client = this.client;
    if (client === null || this.server === null) {
      throw new Error("opencode adapter not started");
    }
    // v2 uses agent.get() which validates existence
    if (client instanceof V2ClientImpl) {
      return (client as V2Client).getAgent(agentId, this.locationDirectory);
    }
    // v1 validates by name membership in app.agents() result
    const v1client = client as import("./opencode-v1.ts").V1Client;
    const result = await v1client.appAgents();
    if (!result.data) {
      throw new UnknownAgentError(agentId);
    }
    const found = result.data.find((a) => a.name === agentId);
    if (!found) {
      throw new UnknownAgentError(agentId);
    }
    return mapV1Agent(found);
  }
}

/** Map v1 SDK Agent to AgentDescriptor. */
function mapV1Agent(v1Agent: { name: string; description?: string; mode: string }): AgentDescriptor {
  return {
    id: v1Agent.name,
    name: v1Agent.name,
    description: v1Agent.description,
    mode: v1Agent.mode as "primary" | "subagent" | "all",
    hidden: false,
  };
}

/** Test double: records inputs and returns canned replies; never touches a server. */
export class MockOpenCodeAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options: OpenCodeAdapterOptions;
  readonly calls: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    /** Session the prompt ran in, recorded so session-scoping tests can assert it. */
    sessionId?: string;
  }[] = [];
  readonly aborted: (string | undefined)[] = [];
  /** Session ids handed out by beginSession(), in call order — lets tests
   *  assert one distinct session per discovery area. */
  readonly createdSessions: string[] = [];
  /** Track agents used for each session creation (for testing). */
  readonly sessionAgents: (string | undefined)[] = [];
  /** Track the working directory each mock session was created with. */
  readonly sessionDirectories: (string | undefined)[] = [];
  /** Tests can flip this to model an adapter whose readiness probe fails. */
  ready = true;
  /**
   * Scripted activity emitted by the next prompt, in order. The queue is
   * consumed so a multi-stage test can script each turn independently.
   */
  readonly activityQueue: OpenCodeActivity[] = [];
  private readonly reply: (input: { title: string; description: string; directory: string }) =>
    | string
    | Promise<string>;
  private sessionSeq = 0;
  private currentSessionId = "ses_mock";
  private currentSessionAgent: string | undefined = undefined;

  constructor(
    reply: (input: { title: string; description: string; directory: string }) =>
      | string
      | Promise<string>,
  ) {
    this.reply = reply;
    this.options = {
      projectDirectory: "",
      model: "",
      agent: undefined,
      port: undefined,
      hostname: undefined,
      startupTimeoutMs: undefined,
      workDirectory: undefined,
      endpoint: undefined,
    };
  }

  probe(): Promise<string> {
    return Promise.resolve("mock:localhost:4096");
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(this.ready);
  }

  beginSession(agent?: string, directory?: string): Promise<string> {
    this.sessionSeq += 1;
    this.currentSessionId = `ses_mock_${this.sessionSeq}`;
    this.createdSessions.push(this.currentSessionId);
    this.currentSessionAgent = agent ?? this.options.agent;
    this.sessionAgents.push(this.currentSessionAgent);
    this.sessionDirectories.push(directory);
    return Promise.resolve(this.currentSessionId);
  }

  async prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
    onActivity?: (activity: OpenCodeActivity) => void;
  }): Promise<OpenCodePromptResult> {
    this.calls.push({ ...input, sessionId: this.currentSessionId });
    const scripted = this.activityQueue.splice(0);
    for (const activity of scripted) {
      input.onActivity?.(activity);
    }
    const reply = await this.reply(input);
    const finish = String(reply).toLowerCase();
    const parts = [{ type: "text", text: reply }];
    const info = { finish: finish === "tool-calls" ? "tool-calls" : "stop", role: "assistant" };
    return {
      // Same id activeSessionId() reports, mirroring the live adapter where
      // result.sessionId === activeSessionId() (runner.ts records the former).
      sessionId: this.currentSessionId,
      finish: String(info.finish),
      role: String(info.role),
      text: reply,
      raw: { info, parts },
    };
  }

  abort(sessionId?: string): Promise<void> {
    this.aborted.push(sessionId);
    return Promise.resolve();
  }

  activeSessionId(): string | undefined {
    return this.currentSessionId;
  }

  describeModel():
    | { snapshot: { providerId: string | null; providerName: string; providerModelId: string; modelId: string | null }; source: "default" }
    | undefined {
    try {
      const parsed = parseModelString(this.options.model);
      return {
        snapshot: { providerId: null, providerName: parsed.providerID, providerModelId: parsed.modelID, modelId: null },
        source: "default",
      };
    } catch {
      return undefined;
    }
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  /** List agents from mock data. */
  listAgents(): Promise<AgentDescriptor[]> {
    // Return empty by default — tests can configure via options if needed
    return Promise.resolve([]);
  }

  /** Get a specific agent by ID for validation. */
  getAgent(agentId: string): Promise<AgentDescriptor> {
    return Promise.reject(new UnknownAgentError(agentId));
  }
}

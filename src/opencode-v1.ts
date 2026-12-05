import { createOpencodeClient, type Agent, type OpencodeClient } from "@opencode-ai/sdk";
import { spawnOpenCodeServer, basicAuthHeader, type ServerOptions } from "./opencode-server.ts";

import type { OpenCodeActivity, OpenCodePromptResult } from "./opencode.ts";

/** Map v1 SDK Agent to AgentDescriptor. */
function mapV1Agent(v1Agent: Agent): import("./agent-catalog.ts").AgentDescriptor {
  return {
    id: v1Agent.name,
    name: v1Agent.name,
    description: v1Agent.description,
    mode: v1Agent.mode,
    hidden: false,
  };
}

/**
 * OpenCode v1 backend (CLI ≤ v1.x, SDK 1.19.x).
 *
 * Preserves the previously validated v1 flow exactly:
 *   * session.create({ body: {} })
 *   * session.promptAsync({ path, query, body }) -> 204, returns immediately
 *   * GET /event SSE for progress, `session.idle` as the terminal signal
 *   * session.messages({ path }) for the final assistant message
 *   * session.abort({ path }) for interruption
 *
 * The server is now started through the shared lifecycle module, which injects
 * `OPENCODE_SERVER_PASSWORD` so both CLI generations accept the same Basic
 * `opencode:<password>` header (v1.2.0 enables auth only when a password is
 * present; the header is a no-op for servers that don't require it).
 */

export interface V1SessionInfo {
  sessionId: string;
  finish: string;
  role: string;
  text: string;
  raw: { info: { finish?: string; role?: string } | undefined; parts: unknown[] };
}

export interface V1Client {
  readonly url: string;
  readonly directory: string;
  /** `GET /app/agents` connectivity probe; resolves to the server url. */
  probe(): Promise<string>;
  /** List agents from the catalog. Returns SDK response object. */
  appAgents(): Promise<V1AgentListResponse>;
  /** `POST /session` -> session id, or throws on failure. */
  create(): Promise<string>;
  /** Submit a prompt and wait for the terminal event + final message. */
  prompt(input: V1PromptInput): Promise<OpenCodePromptResult>;
  /** `POST /session/{id}/abort`; no-op on a finished session. */
  abort(sessionId: string): Promise<void>;
}

interface V1AgentListResponse {
  error?: { message: string };
  data?: Agent[];
}

/** Implementation of appAgents method */
function v1AppAgents(client: OpencodeClient): Promise<V1AgentListResponse> {
  return new Promise((resolve, reject) => {
    void client
      .app.agents({})
      .then((result) => {
        // Cast SDK response to our local type for proper error handling
        const localResult = result as V1AgentListResponse;
        if (localResult.error) {
          reject(new Error(localResult.error.message || "Failed to list agents"));
          return;
        }
        if (!localResult.data) {
          reject(new Error("No agent data returned"));
          return;
        }
        resolve(localResult);
      })
      .catch(reject);
  });
}

export interface V1PromptInput {
  sessionId: string;
  title: string;
  description: string;
  projectDirectory: string;
  model: { providerID: string; modelID: string };
  agent?: string;
  tools?: Record<string, boolean>;
  /** Observational side channel; never affects the prompt result. */
  onActivity?: (activity: OpenCodeActivity) => void;
}

export interface V1ServerOptions extends ServerOptions {
  directory: string;
  password: string;
}

function makeClient(options: { baseUrl: string; directory: string; headers?: Record<string, string> }): OpencodeClient {
  return createOpencodeClient({ baseUrl: options.baseUrl, directory: options.directory, headers: options.headers });
}

export function createV1Client(server: { url: string; close(): void }, options: V1ServerOptions): V1Client {
  const baseUrl = server.url;
  const client = makeClient({
    baseUrl,
    directory: options.directory,
    headers: { authorization: basicAuthHeader(options.password) },
  });
  return new V1ClientImpl({ url: baseUrl, directory: options.directory, client });
}

function v1Probe(client: OpencodeClient, baseUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    void client
      .app.agents({})
      .then((agents) => (agents.error ? reject(new Error(`opencode agents probe failed: ${JSON.stringify(agents.error).slice(0, 300)}`)) : resolve(baseUrl)))
      .catch(reject);
  });
}

export class V1ClientImpl implements V1Client {
  readonly url: string;
  readonly directory: string;
  private readonly client: OpencodeClient;
  constructor({ url, directory, client }: { url: string; directory: string; client: OpencodeClient }) {
    this.url = url;
    this.directory = directory;
    this.client = client;
  }
  probe(): Promise<string> {
    return v1Probe(this.client, this.url);
  }
  create(): Promise<string> {
    return v1Create(this.client);
  }
  prompt(input: V1PromptInput): Promise<OpenCodePromptResult> {
    return v1Prompt(this.client, input);
  }
  abort(sessionId: string): Promise<void> {
    return v1Abort(this.client, sessionId);
  }
  /** List agents from the OpenCode server catalog. */
  async appAgents(): Promise<V1AgentListResponse> {
    return v1AppAgents(this.client);
  }
}

function v1Create(client: OpencodeClient): Promise<string> {
  return new Promise((resolve, reject) => {
    void client
      .session.create({ body: {} })
      .then((created) => {
        if (created.error || created.data?.id === undefined) {
          reject(new Error(`failed to create opencode session: ${JSON.stringify(created.error ?? {})}`));
          return;
        }
        resolve(created.data.id);
      })
      .catch(reject);
  });
}

function v1Abort(client: OpencodeClient, sessionId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    void client
      .session.abort({ path: { id: sessionId } })
      .then(() => resolve())
      .catch(() => resolve());
  });
}

/**
 * Assistant reply text for the JSON scan: text parts only, in order.
 * Reasoning and tool parts never enter the scanned text (mirrors the v2
 * normalizeText filter, opencode-v2.ts) — a reasoning part's prose is full of
 * balanced bracket fragments that would otherwise surface as bogus parse
 * errors. Typeless parts that still carry text keep working (older replies).
 * Exported for tests.
 */
export function v1ReplyText(parts: unknown[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    const p = part as { type?: unknown; text?: unknown };
    if (p.type !== undefined && p.type !== "text") continue;
    if (typeof p.text !== "string" || p.text.length === 0) continue;
    texts.push(p.text);
  }
  return texts.join(" ").trim();
}

/**
 * Emit the privacy-safe activity the final v1 parts prove happened.
 *
 * The v1 wire protocol has no live tool stream, so this runs once the turn is
 * complete. Reasoning text and tool input/output stay out of the feed.
 */
function emitV1PartActivity(
  parts: unknown[],
  onActivity: ((activity: OpenCodeActivity) => void) | undefined,
): void {
  if (onActivity === undefined) return;
  const emit = (activity: OpenCodeActivity): void => {
    try {
      onActivity(activity);
    } catch {
      // activity is observational: never break the prompt
    }
  };
  const seenTools = new Set<string>();
  let stepCount = 0;
  for (const part of parts) {
    const p = part as {
      type?: unknown;
      id?: unknown;
      callID?: unknown;
      tool?: unknown;
      reason?: unknown;
      state?: { status?: unknown; time?: { start?: unknown; end?: unknown } };
    };
    if (p.type === "step-start") {
      stepCount += 1;
      emit({ type: "step.started", step: stepCount });
      continue;
    }
    if (p.type === "step-finish") {
      emit({
        type: "step.completed",
        step: stepCount > 0 ? stepCount : undefined,
        finish: typeof p.reason === "string" ? p.reason.slice(0, 80) : undefined,
      });
      continue;
    }
    if (p.type !== "tool") continue;
    const callId =
      typeof p.callID === "string" && p.callID.length > 0
        ? p.callID
        : typeof p.id === "string" && p.id.length > 0
          ? p.id
          : undefined;
    const tool = typeof p.tool === "string" && p.tool.length > 0 ? p.tool : "unknown";
    const identity = callId ?? `tool:${tool}`;
    if (seenTools.has(identity)) continue;
    seenTools.add(identity);
    const status = p.state?.status;
    const start = typeof p.state?.time?.start === "number" ? p.state.time.start : undefined;
    const end = typeof p.state?.time?.end === "number" ? p.state.time.end : undefined;
    const durationMs =
      start !== undefined && end !== undefined && end >= start ? end - start : undefined;
    if (status === "completed") {
      emit({ type: "tool.completed", tool, toolCallId: callId, durationMs });
    } else if (status === "error") {
      emit({ type: "tool.failed", tool, toolCallId: callId, durationMs });
    } else {
      emit({ type: "tool.started", tool, toolCallId: callId });
    }
  }
  emit({ type: "text.completed" });
}

async function v1Prompt(client: OpencodeClient, input: V1PromptInput): Promise<OpenCodePromptResult> {
  const text = [
    `Task: ${input.title}`,
    input.description.length > 0 ? `\nDescription:\n${input.description}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  // Subscribe BEFORE firing the prompt so no early events are lost. There is
  // no client-side deadline: the prompt runs until the server reports the
  // session idle or an error, or the caller cancels it.
  const events = await client.event.subscribe({});
  let idle = false;
  let streamErrorMessage: string | undefined;
  try {
    const accepted = await client.session.promptAsync({
      path: { id: input.sessionId },
      query: { directory: input.projectDirectory },
      body: {
        model: input.model,
        ...(input.agent !== undefined ? { agent: input.agent } : {}),
        ...(input.tools !== undefined ? { tools: input.tools } : {}),
        parts: [{ type: "text", text }],
      },
    });
    if (accepted.error !== undefined) {
      throw new Error(
        `opencode promptAsync failed: ${JSON.stringify(accepted.error).slice(0, 400)} (session ${input.sessionId})`,
      );
    }

    for await (const rawEvent of events.stream) {
      const event = rawEvent as { type?: string; properties?: { sessionID?: string; error?: unknown } };
      if (event.type === "session.idle" && event.properties?.sessionID === input.sessionId) {
        idle = true;
        break;
      }
      if (event.type === "session.error" && (event.properties?.sessionID ?? input.sessionId) === input.sessionId) {
        streamErrorMessage = JSON.stringify(event.properties?.error ?? event.properties ?? {}).slice(0, 400);
        break;
      }
    }
  } finally {
    // The SSE result exposes an AsyncGenerator, which does have return() —
    // dispose it on every exit path so a prompt that never reaches "idle"
    // does not leave the stream open.
    void events.stream.return(undefined).catch(() => undefined);
  }
  if (!idle) {
    throw new Error(
      streamErrorMessage !== undefined
        ? `opencode prompt ended with a session error (session ${input.sessionId}): ${streamErrorMessage}`
        : `opencode prompt returned no terminal event (session ${input.sessionId})`,
    );
  }

  let lastMessagesError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const messages = await client.session.messages({ path: { id: input.sessionId } });
    if (messages.error !== undefined || messages.data === undefined) {
      lastMessagesError = messages.error;
      if (attempt === 4) {
        throw new Error(`failed to read opencode messages: ${JSON.stringify(lastMessagesError ?? {})}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    const assistantMessages = messages.data.filter((m) => m.info?.role === "assistant");
    const assistant = assistantMessages[assistantMessages.length - 1];
    if (assistant === undefined) {
      throw new Error(`opencode session ${input.sessionId} has no assistant message`);
    }
    const parts = assistant.parts ?? [];
    const info = assistant.info as { finish?: string; role?: string };
    emitV1PartActivity(parts, input.onActivity);
    return {
      sessionId: input.sessionId,
      finish: String(info.finish ?? "unknown"),
      role: String(info.role ?? "assistant"),
      text: v1ReplyText(parts),
      raw: { info, parts },
    };
  }
  throw new Error(`opencode messages remained unreadable (session ${input.sessionId})`);
}

/** Shared with the facade; the facade owns the server + session state. */
export function parseModelString(model: string): { providerID: string; modelID: string } {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(`invalid model string "${model}"; expected "<providerID>/<modelID>\"`);
  }
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
}

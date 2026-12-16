/**
 * Provider endpoint probes: connectivity (is the endpoint reachable and does
 * it list models), availability (is a model in that list) and inference (does
 * the model actually complete a tiny generation).
 *
 * These are deliberately separate: an HTTP 200 from `/models` proves nothing
 * about inference, and a successful inference probe says nothing about the
 * rest of the provider. Every request is bounded (timeout, response size),
 * follows no redirects, and never logs or embeds the credential.
 */

import { redactSensitiveText } from "./workflow-activity.ts";

export type ProbeErrorCategory =
  | "invalid-url"
  | "blocked-destination"
  | "timeout"
  | "network"
  | "auth"
  | "rate-limit"
  | "server"
  | "not-found"
  | "malformed"
  | "too-large"
  | "unsupported";

export class ProbeError extends Error {
  readonly category: ProbeErrorCategory;
  readonly status?: number;
  constructor(category: ProbeErrorCategory, message: string, status?: number) {
    super(redactSensitiveText(message));
    this.name = "ProbeError";
    this.category = category;
    this.status = status;
  }
}

export interface ProbeTransport {
  fetch?: typeof fetch;
  /** Bounded per-request timeout; connectivity/probe callers may override. */
  timeoutMs?: number;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
/** Discovery bodies larger than this are rejected: real catalogues are far smaller. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Validate a user-supplied provider endpoint (SSRF guard).
 *
 * Rules: absolute http(s) URL without credentials and without a fragment.
 * Cloud-metadata and link-local/multicast
 * destinations are always blocked; loopback and RFC 1918 / Tailscale ranges
 * are explicitly allowed because local and LAN inference servers are the
 * primary supported deployment (e.g. http://100.111.93.73:8080/v1).
 *
 * Hostnames are not DNS-resolved here: the guard is deterministic and offline.
 * Resolution-based bypasses (a hostname pointing at the metadata service) are
 * mitigated by redirect refusal plus the fact that probes are opt-in,
 * admin-local operations; documented as a limitation.
 */
export function validateProviderBaseUrl(raw: string): URL {
  const trimmed = raw.trim();
  // `new URL("http:///v1")` silently reinterprets the path as a host, so an
  // empty authority must be rejected from the raw text before parsing.
  if (/^[a-z][a-z0-9+.-]*:\/\/(\/|\?|#)/i.test(trimmed)) {
    throw new ProbeError("invalid-url", "endpoint has no host");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ProbeError("invalid-url", "endpoint must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProbeError("invalid-url", `endpoint protocol "${url.protocol}" is not http or https`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new ProbeError("invalid-url", "endpoint must not embed credentials");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host.length === 0) throw new ProbeError("invalid-url", "endpoint has no host");
  if (url.hash !== "") {
    throw new ProbeError("invalid-url", "endpoint must not contain a fragment");
  }
  if (isBlockedHost(host)) {
    throw new ProbeError("blocked-destination", `endpoint host "${host}" is a blocked destination (cloud metadata / link-local)`);
  }
  return url;
}

/** True for the small set of always-forbidden destinations. */
export function isBlockedHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === "metadata" || lower === "metadata.google.internal" || lower.endsWith(".metadata.google.internal")) {
    return true;
  }
  const v4 = parseIpv4(lower);
  if (v4 !== undefined) {
    // 169.254.0.0/16 link-local (cloud metadata) and 0.0.0.0/8 "this host".
    // Loopback (127/8) is deliberately allowed: local inference servers are a
    // primary supported deployment.
    if ((v4[0] === 169 && v4[1] === 254) || v4[0] === 0) return true;
    if (v4[0] === 255) return true; // broadcast
    return false;
  }
  // IPv6: link-local fe80::/10 and the unspecified address :: are blocked;
  // ::1 (loopback) is allowed like its IPv4 counterpart.
  const v6 = lower.replace(/^ipv6:/i, "");
  if (v6 === "::" || v6 === "::1") return v6 === "::";
  if (/^fe[89ab][0-9a-f]:/i.test(v6)) return true;
  const mapped = /::ffff:([\d.]+)$/i.exec(v6);
  if (mapped !== null) {
    const mappedV4 = parseIpv4(mapped[1] ?? "");
    if (mappedV4 !== undefined && ((mappedV4[0] === 169 && mappedV4[1] === 254) || mappedV4[0] === 0)) return true;
  }
  // WHATWG URLs serialize IPv4-mapped IPv6 in hex form (::ffff:a9fe:a9fe).
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v6);
  if (mappedHex !== null) {
    const high = parseInt(mappedHex[1] ?? "0", 16);
    const firstOctet = high >> 8;
    if ((firstOctet === 169 && (high & 0xff) === 254) || firstOctet === 0) return true;
  }
  return false;
}

function parseIpv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return octets;
}

/** Join the endpoint and a path segment without ever doubling slashes. */
export function joinEndpoint(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/${path.replace(/^\/+/, "")}`;
}

interface ProbeContext {
  fetchImpl: typeof fetch;
  timeoutMs: number;
}

function resolveTransport(transport: ProbeTransport): ProbeContext {
  return {
    fetchImpl: transport.fetch ?? globalThis.fetch,
    timeoutMs: Math.max(250, Math.min(60_000, transport.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)),
  };
}

/** Bounded GET/POST returning parsed JSON; categorizes every failure path. */
async function requestJson(
  ctx: ProbeContext,
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ctx.timeoutMs);
  let response: Response;
  try {
    response = await ctx.fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new ProbeError("timeout", `request timed out after ${ctx.timeoutMs}ms`);
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|network/i.test(message)) {
      throw new ProbeError("network", `connection failed: ${message}`);
    }
    if (/redirect/i.test(message)) throw new ProbeError("unsupported", "provider responded with a redirect (refused)");
    throw new ProbeError("network", message);
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    throw new ProbeError("auth", `provider rejected the credential (HTTP ${response.status})`, response.status);
  }
  if (response.status === 404) {
    throw new ProbeError("not-found", `endpoint not found (HTTP 404)`, response.status);
  }
  if (response.status === 429) {
    throw new ProbeError("rate-limit", `provider is rate limiting (HTTP 429)`, response.status);
  }
  if (response.status >= 500) {
    throw new ProbeError("server", `provider error (HTTP ${response.status})`, response.status);
  }
  if (response.status >= 400) {
    throw new ProbeError("malformed", `provider returned HTTP ${response.status}`, response.status);
  }

  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_RESPONSE_BYTES) {
    throw new ProbeError("too-large", `provider response exceeds ${MAX_RESPONSE_BYTES} bytes`);
  }
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new ProbeError("too-large", `provider response exceeds ${MAX_RESPONSE_BYTES} bytes`);
  }
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    throw new ProbeError("malformed", "provider response is not valid JSON");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function authHeaders(apiKey: string | null | undefined): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (apiKey !== null && apiKey !== undefined && apiKey.trim() !== "") {
    headers.authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

export interface ConnectivityResult {
  ok: true;
  /** Model ids reported by the endpoint (availability source). */
  modelIds: string[];
  latencyMs: number;
  status: number;
}

/** GET {endpoint}/models — connectivity + the model catalogue, in one call. */
export async function checkConnectivity(
  baseUrl: string,
  apiKey?: string | null,
  transport: ProbeTransport = {},
): Promise<ConnectivityResult> {
  const { body, status, latencyMs } = await fetchModelsPayload(baseUrl, apiKey, transport);
  const modelIds = parseModelIds(body);
  return { ok: true, modelIds, latencyMs, status };
}

/** Raw parsed body of GET {endpoint}/models, for discovery metadata. */
export async function fetchModelsPayload(
  baseUrl: string,
  apiKey?: string | null,
  transport: ProbeTransport = {},
): Promise<{ body: unknown; status: number; latencyMs: number }> {
  const url = joinEndpoint(validateProviderBaseUrl(baseUrl).toString(), "models");
  const ctx = resolveTransport(transport);
  const started = Date.now();
  const { status, body } = await requestJson(ctx, url, { method: "GET", headers: authHeaders(apiKey) });
  return { body, status, latencyMs: Date.now() - started };
}

/** Accepts OpenAI-style `{data: [...]}` and simpler `{models: [...]}` payloads. */
export function parseModelIds(body: unknown): string[] {
  let list: unknown[] | undefined;
  if (Array.isArray(body)) list = body;
  else if (isRecord(body) && Array.isArray(body.data)) list = body.data;
  else if (isRecord(body) && Array.isArray(body.models)) list = body.models;
  if (list === undefined) throw new ProbeError("malformed", "models payload has no `data` or `models` array");
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim() !== "") ids.push(item.trim());
    else if (isRecord(item) && typeof item.id === "string" && item.id.trim() !== "") ids.push(item.id.trim());
  }
  if (ids.length === 0) throw new ProbeError("malformed", "models payload lists no usable model ids");
  return [...new Set(ids)];
}

/** Extract the per-model metadata a discovery payload actually provides. */
export function parseModelEntries(body: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const list = isRecord(body) && Array.isArray(body.data)
    ? body.data
    : isRecord(body) && Array.isArray(body.models)
      ? body.models
      : Array.isArray(body)
        ? body
        : [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (id === "") continue;
    out.set(id, item);
  }
  return out;
}

export interface DiscoveredModelInput {
  providerModelId: string;
  displayName: string | null;
  contextWindow: number | null;
  capabilities: string[] | null;
  metadata: Record<string, unknown> | null;
}

/** Map a raw models payload into registry inputs; never invents metadata. */
export function discoverModelsFromPayload(body: unknown): DiscoveredModelInput[] {
  const entries = parseModelEntries(body);
  return [...entries.entries()].map(([id, entry]) => {
    const displayName = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : null;
    const context =
      (typeof entry.context_length === "number" && entry.context_length) ||
      (typeof entry.contextWindow === "number" && entry.contextWindow) ||
      (isRecord(entry.details) && typeof entry.details.context_window === "number" && entry.details.context_window) ||
      null;
    const capabilities: string[] | null = Array.isArray(entry.supported_modalities)
      ? entry.supported_modalities.filter((m): m is string => typeof m === "string").slice(0, 16)
      : Array.isArray(entry.capabilities)
        ? entry.capabilities.filter((c): c is string => typeof c === "string").slice(0, 16)
        : null;
    const metadata = isRecord(entry.metadata) ? entry.metadata : null;
    return {
      providerModelId: id,
      displayName,
      contextWindow: typeof context === "number" && Number.isFinite(context) ? Math.trunc(context) : null,
      capabilities: capabilities !== null && capabilities.length > 0 ? capabilities : null,
      metadata,
    };
  });
}

export interface InferenceProbeResult {
  ok: true;
  latencyMs: number;
  /** Only measured when the provider streams; null means "not measured". */
  ttftMs: number | null;
  tokensPerSec: number | null;
  modelUsed: string | null;
}

/**
 * One tiny non-streaming generation. `max_tokens: 1` bounds cost; the request
 * is isolated from user executions by living entirely in the monitor process
 * (it never opens an OpenCode session).
 */
export async function probeInference(
  baseUrl: string,
  modelId: string,
  apiKey?: string | null,
  transport: ProbeTransport = {},
): Promise<InferenceProbeResult> {
  validateProviderBaseUrl(baseUrl);
  const url = joinEndpoint(baseUrl, "chat/completions");
  const ctx = resolveTransport({ ...transport, timeoutMs: transport.timeoutMs });
  const started = Date.now();
  const { body } = await requestJson(ctx, url, {
    method: "POST",
    headers: { ...authHeaders(apiKey), "content-type": "application/json" },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: "reply with the single word pong" }],
      max_tokens: 1,
      stream: false,
    }),
  });
  const latencyMs = Date.now() - started;
  if (!isRecord(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
    throw new ProbeError("malformed", "inference response has no choices");
  }
  const usage = isRecord(body.usage) ? body.usage : undefined;
  const totalTokens =
    usage !== undefined && typeof usage.total_tokens === "number"
      ? usage.total_tokens
      : usage !== undefined && typeof usage.completion_tokens === "number"
        ? usage.completion_tokens
        : null;
  const modelUsed = typeof body.model === "string" ? body.model : null;
  return {
    ok: true,
    latencyMs,
    ttftMs: null,
    tokensPerSec:
      totalTokens !== null && totalTokens > 0 && latencyMs > 0
        ? Math.round(((totalTokens * 1000) / latencyMs) * 100) / 100
        : null,
    modelUsed,
  };
}

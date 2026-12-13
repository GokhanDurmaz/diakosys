/** MiMo model served through the M5 llama.cpp server (defaults; all overridable via env). */
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_PROVIDER = "mimo-llama-m5";
export const DEFAULT_MODEL_ID = "mimo-2.6-9b-q6";

/** Hostname the headless OpenCode server binds to and connects through. */
export const DEFAULT_HOSTNAME = "localhost";

/** Port the model server is expected on (llama.cpp default). */
export const DEFAULT_MODEL_PORT = 8082;

/** Default endpoint template — populated from global OpenCode config if available. */
let _DEFAULT_ENDPOINT: string | undefined;

/**
 * Read the first provider's baseURL from the global OpenCode config.
 *
 * The read is synchronous so the value is available on the first call. The
 * previous version started an unawaited async read, which could only change the
 * value for a later call — the first call always returned the fallback.
 */
function endpointFromGlobalConfig(): string | undefined {
  const configPath = path.join(process.env.HOME ?? ".", ".config", "opencode", "opencode.json");
  if (!fs.existsSync(configPath)) return undefined;

  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as { providers?: Record<string, unknown> };
    for (const block of Object.values(config.providers ?? {})) {
      if (typeof block !== "object" || block === null) continue;
      const fields = block as Record<string, unknown>;
      const settings = fields.settings;
      const options = fields.options;
      const baseURL = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>).baseURL : undefined;
      const configured = typeof options === "object" && options !== null ? (options as Record<string, unknown>).baseURL : undefined;
      const value = baseURL ?? configured;
      if (typeof value === "string" && value.length > 0) return value;
    }
  } catch {
    // Malformed or unreadable config: fall back to the documented default.
  }

  return undefined;
}

export function getDefaultEndpoint(): string {
  if (_DEFAULT_ENDPOINT !== undefined) return _DEFAULT_ENDPOINT;
  _DEFAULT_ENDPOINT = endpointFromGlobalConfig() ?? `http://${DEFAULT_HOSTNAME}:${DEFAULT_MODEL_PORT}/v1`;
  return _DEFAULT_ENDPOINT;
}

/** Default project directory (the working directory). */
export const DEFAULT_PROJECT_DIR = process.cwd();

/** Default model server port. */
export const DEFAULT_PORT = 4096;

/** Default OpenCode server startup timeout (ms). */
export const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;

/** Default max validated proposals per discovery area. */
export const DEFAULT_DISCOVERY_MAX_PROPOSALS = 3;

/** Default max discovery areas per run. */
export const DEFAULT_DISCOVERY_MAX_AREAS = 8;

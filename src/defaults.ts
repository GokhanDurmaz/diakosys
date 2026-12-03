/** MiMo model served through the M5 llama.cpp server (defaults; all overridable via env). */
export const DEFAULT_PROVIDER = "mimo-llama-m5";
export const DEFAULT_MODEL_ID = "mimo-2.6-9b-q6";

/** Hostname the headless OpenCode server binds to and connects through. */
export const DEFAULT_HOSTNAME = "localhost";

/** Port the model server is expected on (llama.cpp default). */
export const DEFAULT_MODEL_PORT = 8082;

/** Default endpoint template — populated from global OpenCode config if available. */
let _DEFAULT_ENDPOINT: string | undefined;
export function getDefaultEndpoint(): string {
  if (_DEFAULT_ENDPOINT !== undefined) return _DEFAULT_ENDPOINT;
  // Try to read the global OpenCode config and extract the first provider's baseURL
  (async () => {
    try {
      const pathMod = await import("node:path");
      const fsMod = await import("node:fs");
      const path = pathMod.default || pathMod;
      const fs = fsMod.default || fsMod;
      const configPath = path.join(process.env.HOME ?? ".", ".config", "opencode", "opencode.json");
      if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
        const providers = config.providers || {};
        for (const [providerId, block] of Object.entries(providers)) {
          if (typeof block === "object" && block !== null) {
            const blockTyped = block as Record<string, unknown>;
            const settings: any = blockTyped.settings || {};
            const options: any = blockTyped.options || {};
            const baseURL = settings.baseURL || options.baseURL;
            if (baseURL) {
              _DEFAULT_ENDPOINT = String(baseURL);
              break;
            }
          }
        }
      }
    } catch {
      // Fall through to the documented safe default
    }
  })().finally(() => {});

  if (_DEFAULT_ENDPOINT === undefined) {
    _DEFAULT_ENDPOINT = `http://${DEFAULT_HOSTNAME}:${DEFAULT_MODEL_PORT}/v1`;
  }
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

/// <reference types="vite/client" />

/**
 * Vite exposes `import.meta.env` as an index signature of `any`. Declaring the
 * variables the app actually reads keeps `VITE_API_URL` a string at the
 * boundary instead of leaking `any` into the API client.
 */
interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

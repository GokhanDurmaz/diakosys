import fs from "node:fs";
import path from "node:path";
import { openDatabase, closeDatabase, applyMigrations } from "../db.ts";
import { TaskStore } from "../store.ts";
import { DiscoveryRunStore } from "../discovery.ts";

export interface ApiServerConfig {
  host: string;
  port: number;
  dbPath?: string;
}

/**
 * The port the HTTP API listens on. `DIAKOSYS_API_PORT` is the canonical name
 * and `PORT` is the conventional platform variable; both are read so the
 * backend and the Vite proxy can be pointed at the same instance. The default
 * is 3000, which is what `frontend/vite.config.ts` proxies `/api` to.
 */
export function apiPort(): number {
  const raw = process.env.DIAKOSYS_API_PORT ?? process.env.PORT ?? "3000";
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`invalid API port "${raw}": expected an integer between 1 and 65535`);
  }
  return port;
}

export function defaultDbPath(): string {
  if (process.env.DIAKOSYS_ORCHESTRATOR_DB !== undefined && process.env.DIAKOSYS_ORCHESTRATOR_DB !== "") {
    return String(process.env.DIAKOSYS_ORCHESTRATOR_DB);
  }
  const dataHome =
    process.env.XDG_DATA_HOME ?? path.join(process.env.HOME ?? ".", ".local", "share");
  return path.join(dataHome, "diakosys-orchestrator", "tasks.db");
}

export function createApiConfig(host: string, port: number, dbPath?: string): ApiServerConfig {
  return {
    host,
    port,
    dbPath: dbPath ?? defaultDbPath(),
  };
}

export function initializeApiDatabase(dbPath: string): Promise<{ store: TaskStore; runs: DiscoveryRunStore }> {
  console.log(`[API] Initializing database at: ${dbPath}`);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = openDatabase(dbPath);
  console.log("[API] Database opened, applying migrations...");
  applyMigrations(db);
  console.log("[API] Migrations applied successfully");
  const store = new TaskStore(db);
  const runs = new DiscoveryRunStore(db);
  return Promise.resolve({ store, runs });
}

export function closeApiDatabase(db: ReturnType<typeof openDatabase>): void {
  closeDatabase(db);
}

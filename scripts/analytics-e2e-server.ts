/**
 * Fixture API instance used by the deterministic Playwright suites.
 *
 * It serves the fixtures written by scripts/seed-analytics-e2e.ts or
 * scripts/seed-executions-e2e.ts on a dedicated port so those specs stay
 * deterministic even when other specs mutate the shared E2E database.
 *
 *   DIAKOSYS_ORCHESTRATOR_DB=.analytics-e2e.db E2E_FIXTURE_PORT=3100 \
 *     node scripts/analytics-e2e-server.ts
 */

import { createApiServer } from "../src/server/api.ts";
import { resolveConfig } from "../src/config.ts";
import { LiveOpenCodeAdapter } from "../src/opencode.ts";
import type { OpenCodeAdapter } from "../src/opencode.ts";

const port = Number(process.env.E2E_FIXTURE_PORT ?? process.env.ANALYTICS_E2E_PORT ?? 3100);

async function main(): Promise<void> {
  // Every /api/agents request builds and closes its own OpenCode adapter in
  // production. Several Playwright workers hitting the fixture at once would
  // then start competing OpenCode servers on the same port. Reusing one adapter
  // per fixture process keeps the catalog live while removing that contention;
  // no agent data is invented or stubbed.
  const config = await resolveConfig();
  let sharedCatalogAdapter: OpenCodeAdapter | null = null;

  const catalogAdapterFactory = (): OpenCodeAdapter => {
    // `??=` keeps the lazily created adapter: the constructor only runs while
    // there is no adapter yet.
    return (sharedCatalogAdapter ??= new LiveOpenCodeAdapter({
      projectDirectory: config.projectDirectory,
      model: config.model,
      agent: config.agent,
      port: config.port,
      startupTimeoutMs: config.startupTimeoutMs,
      endpoint: config.endpoint,
    }));
  };

  const server = await createApiServer("127.0.0.1", port, { catalogAdapterFactory });
  console.log(`[e2e-fixture] agent catalog adapter is shared across catalog requests`);

  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      // already closed
    }
    try {
      await sharedCatalogAdapter?.close();
    } catch {
      // adapter never started
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  console.error("[e2e-fixture] failed to start:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});

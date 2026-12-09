/**
 * Analytics-only API instance used by the Phase 2D Playwright suite.
 *
 * It serves the deterministic fixtures written by scripts/seed-analytics-e2e.ts
 * on a dedicated port so analytics E2E assertions stay deterministic even when
 * other specs mutate the shared E2E database.
 *
 *   DIAKOSYS_ORCHESTRATOR_DB=.analytics-e2e.db ANALYTICS_E2E_PORT=3100 \
 *     node scripts/analytics-e2e-server.ts
 */

import { createApiServer } from "../src/server/api.ts";

const port = Number(process.env.ANALYTICS_E2E_PORT ?? 3100);

createApiServer("127.0.0.1", port).catch((err) => {
  console.error("[analytics-e2e] failed to start:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});

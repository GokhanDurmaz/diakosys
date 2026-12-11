import analyticsFixtureSetup from './analytics-fixture-server';
import executionsFixtureSetup from './executions-fixture-server';
import navigationFixtureSetup from './navigation-fixture-server';
import phase2fFixtureSetup from './phase2f-fixture-server';

/**
 * Single Playwright global setup for the deterministic E2E fixtures.
 *
 * Each suite owns its own SQLite file and API port so that parallel specs
 * cannot change the counts the other suite asserts:
 *   - analytics.spec.ts            -> .analytics-e2e.db   on port 3100
 *   - executions/agents.spec.ts    -> .executions-e2e.db  on port 3101
 *   - overview/backlog.spec.ts     -> .phase2f-e2e.db     on port 3103
 *   - navigation.spec.ts           -> .navigation-<project>-e2e.db
 *                                      on 3104/3105/3106, one per viewport so
 *                                      notification events stay isolated
 */
export default async function globalSetup(): Promise<() => void> {
  const stopAnalytics = await analyticsFixtureSetup();
  const stopExecutions = await executionsFixtureSetup();
  const stopPhase2F = await phase2fFixtureSetup();
  const stopNavigation = await navigationFixtureSetup();

  return () => {
    stopAnalytics();
    stopExecutions();
    stopPhase2F();
    stopNavigation();
  };
}

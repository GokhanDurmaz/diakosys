import activityFixtureSetup from './activity-fixture-server';
import analyticsFixtureSetup from './analytics-fixture-server';
import completionFixtureSetup from './completion-fixture-server';
import executionsFixtureSetup from './executions-fixture-server';
import eventsPaginationFixtureSetup from './events-pagination-fixture-server';
import kanbanFixtureSetup from './kanban-fixture-server';
import modelManagementFixtureSetup from './model-management-fixture-server';
import navigationFixtureSetup from './navigation-fixture-server';
import phase2fFixtureSetup from './phase2f-fixture-server';
import workflowModelFixtureSetup from './workflow-model-fixture-server';

/**
 * Single Playwright global setup for the deterministic E2E fixtures.
 *
 * Each suite owns its own SQLite file and API port so that parallel specs
 * cannot change the counts the other suite asserts:
 *   - analytics.spec.ts            -> .analytics-e2e.db   on port 3100
 *   - executions/agents.spec.ts    -> .executions-e2e.db  on 3101
 *   - overview/backlog.spec.ts     -> .phase2f-e2e.db     on 3103
 *   - navigation.spec.ts           -> .navigation-<project>-e2e.db
 *                                      on 3104/3105/3106, one per viewport so
 *                                      notification events stay isolated
 *   - completion.spec.ts           -> .completion-<project>-e2e.db
 *                                      on 3107/3108/3109, because completing a
 *                                      task permanently changes a row
 *   - kanban-multi-client.spec.ts  -> .kanban-<project>-e2e.db
 *                                      on 3110/3111/3112, because every scenario
 *                                      measures column counts it changes itself
 *   - events-pagination.spec.ts    -> .events-pagination-e2e.db on 3113
 *   - model-management.spec.ts     -> .model-management-e2e.db  on 3115
 *                                      (fake OpenAI provider on 3116/3117)
 *   - workflow-model-integration.spec.ts -> .workflow-model-e2e.db
 *                                      on 3119 (fake OpenAI provider on
 *                                      3120/3121), a separate instance of the
 *                                      model-management fixture script
 *   - activity.spec.ts             -> .activity-e2e.db   on 3125
 *                                      (malformed-event control endpoint
 *                                      on 3126)
 */
export default async function globalSetup(): Promise<() => void> {
  const stopAnalytics = await analyticsFixtureSetup();
  const stopExecutions = await executionsFixtureSetup();
  const stopKanban = await kanbanFixtureSetup();
  const stopPhase2F = await phase2fFixtureSetup();
  const stopNavigation = await navigationFixtureSetup();
  const stopCompletion = await completionFixtureSetup();
  const stopEventsPagination = await eventsPaginationFixtureSetup();
  const stopModelManagement = await modelManagementFixtureSetup();
  const stopWorkflowModel = await workflowModelFixtureSetup();
  const stopActivity = await activityFixtureSetup();

  return () => {
    stopAnalytics();
    stopExecutions();
    stopKanban();
    stopPhase2F();
    stopNavigation();
    stopCompletion();
    stopEventsPagination();
    stopModelManagement();
    stopWorkflowModel();
    stopActivity();
  };
}

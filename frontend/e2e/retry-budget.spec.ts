import { test, expect, type Page } from '@playwright/test';

/**
 * Retry budget UX for the stage timeline.
 *
 * The backend caps stage retries at 3 attempts per execution
 * (workflow_executions.retry_attempts) and answers the 4th retry request with
 * HTTP 429. The timeline must disable retry actions once that execution-wide
 * budget is exhausted and must never derive the budget from a single stage's
 * retryHistory. Every API call is mocked so the test is deterministic and
 * touches no real database.
 */

const WORKFLOW_ID = 'wf_e2e_retry_budget';
const EXECUTION_ID = 'exec_e2e_retry_budget';
const MAX_RETRY_ATTEMPTS = 3;

interface MockExecution {
  id: string;
  workflowId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  currentStage: number;
  totalStages: number;
  startedAt: number;
  completedAt: number | null;
  error?: string | null;
  retryAttempts: number;
  stages: Array<{
    stageIndex: number;
    status: string;
    agentAssignments: string[];
    startedAt?: number;
    completedAt?: number;
    error?: string;
    retryHistory?: Array<{ attempt: number; error: string; started_at: number }>;
  }>;
}

interface MockState {
  execution: MockExecution;
  retryPosts: number;
}

function makeExecution(retryAttempts: number, stageHistoryLength: number): MockExecution {
  return {
    id: EXECUTION_ID,
    workflowId: WORKFLOW_ID,
    status: 'failed',
    currentStage: 0,
    totalStages: 2,
    startedAt: 1,
    completedAt: 2,
    error: 'stage 1 failed',
    retryAttempts,
    stages: [
      {
        stageIndex: 0,
        status: 'failed',
        agentAssignments: ['build'],
        startedAt: 1,
        completedAt: 2,
        error: 'prompt timed out',
        retryHistory: Array.from({ length: stageHistoryLength }, (_, i) => ({
          attempt: i + 1,
          error: 'prompt timed out',
          started_at: 1,
        })),
      },
      {
        stageIndex: 1,
        status: 'pending',
        agentAssignments: ['plan'],
      },
    ],
  };
}

async function openTimeline(page: Page, state: MockState): Promise<void> {
  await page.route('**://*/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();

    if (path === '/api/health') {
      return route.fulfill({ json: { status: 'ok', database: true, migrationsApplied: 1 } });
    }
    if (path === '/api/events') {
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: '',
      });
    }
    if (path === '/api/workflows' && method === 'GET') {
      return route.fulfill({
        json: [
          {
            id: WORKFLOW_ID,
            name: 'Retry Budget Test',
            description: '',
            projectDirectory: '',
            createdAt: 1,
            updatedAt: 1,
            stages: [
              { id: 'stage_1', name: 'Stage 1', description: '', instructions: 'one', agentAssignments: ['build'], conditions: {}, order: 0 },
              { id: 'stage_2', name: 'Stage 2', description: '', instructions: 'two', agentAssignments: ['plan'], conditions: {}, order: 1 },
            ],
          },
        ],
      });
    }
    if (path === '/api/agents') {
      return route.fulfill({
        json: [
          { id: 'build', name: 'Build', mode: 'primary', hidden: false },
          { id: 'plan', name: 'Plan', mode: 'primary', hidden: false },
        ],
      });
    }
    if (path === '/api/projects') {
      return route.fulfill({ json: [] });
    }
    if (path === `/api/workflows/${WORKFLOW_ID}/executions` && method === 'GET') {
      return route.fulfill({ json: [state.execution] });
    }
    if (
      path === `/api/workflows/${WORKFLOW_ID}/executions/${EXECUTION_ID}/stages/0/retry` &&
      method === 'POST'
    ) {
      state.retryPosts += 1;
      state.execution = {
        ...state.execution,
        retryAttempts: state.execution.retryAttempts + 1,
        stages: state.execution.stages.map((stage) =>
          stage.stageIndex === 0
            ? {
                ...stage,
                retryHistory: [
                  ...(stage.retryHistory ?? []),
                  { attempt: state.execution.retryAttempts + 1, error: 'prompt timed out', started_at: 2 },
                ],
              }
            : stage,
        ),
      };
      return route.fulfill({
        json: {
          statusCode: 200,
          message: `Retry started for stage 0 (attempt ${state.execution.retryAttempts})`,
          executionId: EXECUTION_ID,
          stageIndex: 0,
          retryAttempt: state.execution.retryAttempts,
          executionStatus: 'running',
        },
      });
    }

    return route.fulfill({ status: 404, json: { message: `unmocked ${method} ${path}` } });
  });

  await page.goto('/workflow');
  await page.getByRole('button', { name: 'Monitor' }).click();
  await page.getByRole('tab', { name: 'Timeline' }).click();
}

test('retry budget exhausted: retry is disabled and the message is shown', async ({ page }) => {
  // Execution-wide counter is exhausted while the stage's own history is only
  // 2 entries long: the budget must come from retryAttempts, not stage history.
  const state: MockState = { execution: makeExecution(3, 2), retryPosts: 0 };
  await openTimeline(page, state);

  await expect(
    page.getByText(`Retry budget exhausted (${MAX_RETRY_ATTEMPTS}/${MAX_RETRY_ATTEMPTS})`),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry stage 1' })).toBeDisabled();

  // Give the page a moment; no retry request may reach the API.
  await page.waitForTimeout(500);
  expect(state.retryPosts).toBe(0);
});

test('retry budget available: retry works and the exhausted state appears on the third attempt', async ({ page }) => {
  // Two attempts used; the click is the third and exhausts the execution budget.
  const state: MockState = { execution: makeExecution(2, 2), retryPosts: 0 };
  await openTimeline(page, state);

  await expect(page.getByText('Retry budget: 2/3 used')).toBeVisible();
  const retryButton = page.getByRole('button', { name: 'Retry stage 1' });
  await expect(retryButton).toBeEnabled();

  await retryButton.click();

  await expect(
    page.getByText(`Retry budget exhausted (${MAX_RETRY_ATTEMPTS}/${MAX_RETRY_ATTEMPTS})`),
  ).toBeVisible();
  await expect(retryButton).toBeDisabled();
  expect(state.retryPosts).toBe(1);
});

test('budget is execution-wide, not derived from a stage retry history', async ({ page }) => {
  // Stage 0 has 3 retry history entries but the execution has used only 1
  // attempt: retry must remain enabled with 2/3 budget left.
  const state: MockState = { execution: makeExecution(1, 3), retryPosts: 0 };
  await openTimeline(page, state);

  await expect(page.getByText('Retry budget: 1/3 used')).toBeVisible();
  await expect(page.getByText('Retry budget exhausted')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Retry stage 1' })).toBeEnabled();

  // The per-stage badge stays a stage-level label, not a budget.
  await expect(page.getByText('Stage attempt: 4')).toBeVisible();
});

import { test, expect } from '@playwright/test';

/**
 * Phase 2E Executions E2E.
 *
 * The suite runs against a real backend instance seeded by
 * scripts/seed-executions-e2e.ts (started by e2e/executions-fixture-server.ts on
 * port 3101), so the page is verified against the actual
 * `/api/workflows` + `/api/workflows/:id/executions` endpoints instead of stubs.
 *
 * Fixtures:
 *   - workflow `wf_exec_e2e` "E2E Orchestration Workflow" with 2 stages
 *     (Plan -> plan, Build -> build) and 8 executions:
 *       exec_running          running   (stage 1 success, stage 2 running)
 *       exec_clean            completed (no retries)
 *       exec_retried          completed (2 retry attempts)
 *       exec_retryable        failed    (1 attempt spent -> Retry available)
 *       exec_failed           failed    (3 attempts -> budget exhausted)
 *       exec_cancelled        cancelled (stage 2 still pending)
 *       exec_unassigned       completed (stage 2 has no agent)
 *       exec_no_stages        completed (no stage rows at all)
 *   - workflow `wf_cancel_e2e` "Cancel Fixture Workflow" with 1 running
 *     execution, used only by the cancel test so that mutating a record cannot
 *     disturb the counts asserted by the read-only tests.
 */

const FIXTURE_API = 'http://127.0.0.1:3101';
const ORCHESTRATION = 'wf_exec_e2e';
const CANCEL_WORKFLOW = 'wf_cancel_e2e';

const FIXTURES = {
  orchestration: { total: 8, running: 1, completed: 4, failed: 2, cancelled: 1 },
};

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

/** Send every workflow/health request to the seeded fixture backend. */
async function useFixtureApi(page: import('@playwright/test').Page): Promise<void> {
  // Playwright glob `*` does not cross path separators, so the collection and
  // the nested execution routes are registered separately.
  await page.route('**/api/workflows', (route) =>
    route.continue({ url: `${FIXTURE_API}/api/workflows` }),
  );
  await page.route('**/api/workflows/**', (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
  await page.route('**/api/health', (route) =>
    route.continue({ url: `${FIXTURE_API}/api/health` }),
  );
}

async function apiGet(page: import('@playwright/test').Page, path: string): Promise<unknown> {
  const response = await page.request.get(`${FIXTURE_API}${path}`);
  expect(response.status()).toBe(200);
  return response.json();
}

async function openExecutions(page: import('@playwright/test').Page): Promise<void> {
  await useFixtureApi(page);
  await page.goto('/executions');
  await expect(page.getByRole('heading', { name: 'Executions' })).toBeVisible();
  await expect(page.getByTestId('execution-list')).toBeVisible();
}

async function filterByWorkflow(page: import('@playwright/test').Page, workflowId: string): Promise<void> {
  await page.selectOption('select[aria-label="Filter executions by workflow"]', workflowId);
}

async function statusSelect(page: import('@playwright/test').Page, status: string): Promise<void> {
  await page.selectOption('select[aria-label="Filter executions by status"]', status);
}

function statusBadgeText(detail: import('@playwright/test').Locator, index: number): Promise<string> {
  return detail.getByTestId('execution-stage').nth(index).textContent().then((text) => (text ?? '').toLowerCase());
}

test('the page loads execution history from the persisted store with status counts', async ({ page }) => {
  await openExecutions(page);

  await filterByWorkflow(page, ORCHESTRATION);

  const summary = page.getByTestId('executions-summary');
  await expect(summary.getByTestId('executions-stat-total-executions')).toContainText(String(FIXTURES.orchestration.total));
  await expect(summary.getByTestId('executions-stat-running')).toContainText(String(FIXTURES.orchestration.running));
  await expect(summary.getByTestId('executions-stat-completed')).toContainText(String(FIXTURES.orchestration.completed));
  await expect(summary.getByTestId('executions-stat-failed')).toContainText(String(FIXTURES.orchestration.failed));
  await expect(summary.getByTestId('executions-stat-cancelled')).toContainText(String(FIXTURES.orchestration.cancelled));

  await expect(page.getByTestId('execution-item')).toHaveCount(FIXTURES.orchestration.total);
});

test('the list is ordered newest first exactly as the API returns it', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  const executions = (await apiGet(page, `/api/workflows/${ORCHESTRATION}/executions`)) as Array<{ id: string; startedAt: number }>;
  const expectedOrder = executions.map((execution) => execution.id);

  const renderedIds = await page.getByTestId('execution-item').evaluateAll((items) =>
    items.map((item) => item.getAttribute('data-execution-id') ?? ''),
  );

  expect(renderedIds).toEqual(expectedOrder);
  expect(expectedOrder[0]).toBe('exec_running');
  expect(expectedOrder[expectedOrder.length - 1]).toBe('exec_cancelled');
});

test('status filters narrow the list to the matching executions', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  await statusSelect(page, 'failed');
  await expect(page.getByTestId('execution-item')).toHaveCount(2);
  await expect(page.getByTestId('executions-stat-failed')).toContainText('2');

  await statusSelect(page, 'completed');
  await expect(page.getByTestId('execution-item')).toHaveCount(4);

  await statusSelect(page, 'running');
  await expect(page.getByTestId('execution-item')).toHaveCount(1);
  await expect(page.getByTestId('execution-item').first()).toContainText('exec_running');

  await statusSelect(page, 'all');
  await expect(page.getByTestId('execution-item')).toHaveCount(FIXTURES.orchestration.total);
});

test('search matches execution id and workflow name and reports no match clearly', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  await page.fill('input[aria-label="Search executions by id or workflow name"]', 'exec_clean');
  await expect(page.getByTestId('execution-item')).toHaveCount(1);

  await page.fill('input[aria-label="Search executions by id or workflow name"]', 'Orchestration');
  await expect(page.getByTestId('execution-item')).toHaveCount(FIXTURES.orchestration.total);

  await page.fill('input[aria-label="Search executions by id or workflow name"]', 'does-not-exist');
  await expect(page.getByTestId('executions-filter-empty')).toBeVisible();
  await expect(page.getByTestId('execution-item')).toHaveCount(0);
});

test('stage detail shows status, agent, duration and retry history', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  const cleanItem = page.getByTestId('execution-item').filter({ hasText: 'exec_clean' }).first();
  await cleanItem.getByRole('button', { name: 'Show stages' }).click();

  const detail = cleanItem.getByTestId('execution-detail');
  await expect(detail.getByTestId('execution-stage')).toHaveCount(2);
  await expect(detail).toContainText('Stage 1');
  await expect(detail).toContainText('Stage 2');
  await expect(detail).toContainText('Agent: plan');
  await expect(detail).toContainText('Agent: build');
  // Fixture stage 1 ran for 20 000 ms.
  await expect(detail).toContainText('20s');
  await expect(cleanItem).toContainText('2/2 stages completed');
});

test('a running execution reports in-progress stage state instead of a duration', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  const item = page.getByTestId('execution-item').filter({ hasText: 'exec_running' }).first();
  await item.getByRole('button', { name: 'Show stages' }).click();

  const detail = item.getByTestId('execution-detail');
  await expect(detail.getByTestId('execution-stage')).toHaveCount(2);
  expect(await statusBadgeText(detail, 0)).toContain('success');
  expect(await statusBadgeText(detail, 1)).toContain('running');
  await expect(item).toContainText('in progress');
  await item.getByRole('button', { name: 'Hide stages' }).click();
  await expect(detail).toHaveCount(0);
});

test('a failed execution surfaces its error and the exhausted retry budget', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  const item = page.getByTestId('execution-item').filter({ hasText: 'exec_failed' }).first();
  await item.getByRole('button', { name: 'Show stages' }).click();

  const detail = item.getByTestId('execution-detail');
  await expect(detail).toContainText('stage prompt failed: no VERDICT line');
  await expect(detail).toContainText('Retry history: 3');
  await expect(detail.getByTestId('execution-retry-budget')).toBeVisible();
  await expect(detail.getByTestId('execution-retry-budget')).toContainText('Retry budget exhausted (3/3)');
  await expect(detail.getByRole('button', { name: /^Retry stage/ })).toHaveCount(0);
  await expect(item).toContainText('retries 3/3');
});

test('an execution with retry attempts left offers a Retry control', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  const item = page.getByTestId('execution-item').filter({ hasText: 'exec_retryable' }).first();
  await item.getByRole('button', { name: 'Show stages' }).click();

  const detail = item.getByTestId('execution-detail');
  const retry = detail.getByRole('button', { name: 'Retry stage 2 of execution exec_retryable' });
  await expect(retry).toBeVisible();
  await expect(retry).toBeEnabled();
  await expect(item).toContainText('retries 1/3');
});

test('executions without stage rows are rendered explicitly', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  const item = page.getByTestId('execution-item').filter({ hasText: 'exec_no_stages' }).first();
  await item.getByRole('button', { name: 'Show stages' }).click();

  await expect(item.getByTestId('execution-detail')).toContainText('No stages were recorded for this execution.');
  await expect(item.getByTestId('execution-stage')).toHaveCount(0);
});

test('stages without an agent assignment are labelled unassigned', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  const item = page.getByTestId('execution-item').filter({ hasText: 'exec_unassigned' }).first();
  await item.getByRole('button', { name: 'Show stages' }).click();

  await expect(item.getByTestId('execution-detail')).toContainText('Agent: unassigned');
});

test('cancelling a running execution updates the persisted record', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, CANCEL_WORKFLOW);

  const item = page.getByTestId('execution-item').filter({ hasText: 'exec_cancel_running' }).first();
  const cancelButton = item.getByRole('button', { name: 'Cancel execution exec_cancel_running' });

  // Parallel workers share the fixture database: a worker that arrives after
  // another one cancelled the run must not see a Cancel affordance for a
  // terminal execution.
  if (await cancelButton.isVisible()) {
    await cancelButton.click();
    const settled = item
      .getByTestId('execution-status')
      .filter({ hasText: 'cancelled' })
      .or(item.getByTestId('execution-action-error'));
    await expect(settled).toBeVisible();
  }

  // The backend refuses to cancel an execution that is already terminal.
  const conflict = await page.request.post(
    `${FIXTURE_API}/api/workflows/${CANCEL_WORKFLOW}/executions/exec_cancel_running/cancel`,
  );
  expect(conflict.status()).toBe(409);

  await page.getByRole('button', { name: 'Refresh execution history' }).click();
  const refreshed = page.getByTestId('execution-item').filter({ hasText: 'exec_cancel_running' }).first();
  await expect(refreshed.getByTestId('execution-status')).toContainText('cancelled');
  await expect(refreshed.getByRole('button', { name: 'Cancel execution exec_cancel_running' })).toHaveCount(0);
});

test('refresh reloads the execution history', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  await page.getByRole('button', { name: 'Refresh execution history' }).click();
  await expect(page.getByTestId('execution-list')).toBeVisible();
  await expect(page.getByTestId('execution-item')).toHaveCount(FIXTURES.orchestration.total);
});

test('an empty execution store shows an empty state with a link to workflows', async ({ page }) => {
  await useFixtureApi(page);
  await page.route('**/api/workflows', (route) => route.fulfill({ status: 200, json: [] }));
  await page.goto('/executions');

  await expect(page.getByTestId('executions-empty')).toBeVisible();
  await expect(page.getByTestId('executions-empty')).toContainText('No executions yet');
  await expect(page.getByRole('link', { name: 'Go to Workflows' })).toHaveAttribute('href', '/workflow');
  await expect(page.getByTestId('execution-list')).toHaveCount(0);
});

test('an API failure shows an error state and Retry recovers it', async ({ page }) => {
  await useFixtureApi(page);

  let attempts = 0;
  await page.route('**/api/workflows', async (route) => {
    attempts += 1;
    if (attempts === 1) {
      await route.fulfill({ status: 500, json: { statusCode: 500, error: 'Internal Server Error', message: 'Execution store unavailable' } });
      return;
    }
    await route.fulfill({ status: 200, json: [{ id: 'wf_exec_e2e', name: 'E2E Orchestration Workflow', stages: [] }] });
  });

  await page.goto('/executions');
  await expect(page.getByTestId('executions-error')).toBeVisible();
  await expect(page.getByTestId('executions-error')).toContainText('Execution store unavailable');

  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('execution-list')).toBeVisible();
  await expect(page.getByTestId('execution-item')).toHaveCount(FIXTURES.orchestration.total);
});

test('a partial failure reports the workflow that could not be loaded', async ({ page }) => {
  await useFixtureApi(page);

  await page.route('**/api/workflows/wf_broken/executions', (route) =>
    route.fulfill({ status: 500, json: { statusCode: 500, error: 'Internal Server Error', message: 'Broken workflow' } }),
  );
  await page.route('**/api/workflows', (route) =>
    route.fulfill({
      status: 200,
      json: [
        { id: ORCHESTRATION, name: 'E2E Orchestration Workflow', description: '', stages: [], createdAt: 0, updatedAt: 0 },
        { id: 'wf_broken', name: 'Broken Workflow', description: '', stages: [], createdAt: 0, updatedAt: 0 },
      ],
    }),
  );

  await page.goto('/executions');
  await filterByWorkflow(page, ORCHESTRATION);

  await expect(page.getByTestId('executions-partial')).toContainText('Broken Workflow');
  await expect(page.getByTestId('execution-item')).toHaveCount(FIXTURES.orchestration.total);
});

test('the loading state is shown before the history renders', async ({ page }) => {
  await useFixtureApi(page);
  await page.route('**/api/workflows', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue({ url: fixtureUrl(route.request().url()) });
  });

  await page.goto('/executions');
  await expect(page.getByTestId('executions-loading')).toBeVisible();
  await expect(page.getByTestId('execution-list')).toBeVisible();
});

test('filters, summary and stage detail stay usable on narrow viewports', async ({ page }) => {
  await openExecutions(page);
  await filterByWorkflow(page, ORCHESTRATION);

  await expect(page.locator('select[aria-label="Filter executions by status"]')).toBeVisible();
  await expect(page.locator('select[aria-label="Filter executions by workflow"]')).toBeVisible();
  await expect(page.getByTestId('executions-summary')).toBeVisible();

  const item = page.getByTestId('execution-item').filter({ hasText: 'exec_failed' }).first();
  await item.getByRole('button', { name: 'Show stages' }).click();
  await expect(item.getByTestId('execution-detail')).toBeVisible();

  const viewportWidth = await page.evaluate(() => window.innerWidth);
  const boundingBox = await item.boundingBox();
  expect(boundingBox).not.toBeNull();
  expect(boundingBox!.x + boundingBox!.width).toBeLessThanOrEqual(viewportWidth + 1);
});

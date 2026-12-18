import { test, expect, type Page } from '@playwright/test';

/**
 * Backlog workflow-origin E2E (Issue #68).
 *
 * Runs against the activity fixture (port 3125, scripts/activity-e2e-server.ts):
 * its seeded backlog tasks carry real workflow-origin metadata in the shape the
 * executor writes at decomposition, so the board badge and the task drawer's
 * origin section render from execution metadata alone. The drawer link
 * deep-links into the Workflow Monitor for the originating execution.
 *
 * These tests are stateless (no execution is triggered, nothing is mutated),
 * so they run on every configured project — desktop and responsive alike.
 */

const FIXTURE_API = 'http://127.0.0.1:3125';

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

/** Route every /api request to the fixture instance. */
async function routeToFixture(page: Page): Promise<void> {
  await page.route((url) => url.pathname.startsWith('/api/'), (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
}

async function openBacklog(page: Page): Promise<void> {
  await routeToFixture(page);
  await page.goto('/backlog');
  await expect(page.locator('#kanban-board')).toBeVisible();
}

function card(page: Page, taskId: string) {
  return page.locator(`[data-testid="task-card"][data-id="${taskId}"]`);
}

test('workflow-origin tasks show the origin badge on the board', async ({ page }) => {
  await openBacklog(page);

  // A BACKLOG deliverable carries the badge in its column.
  const backlogCard = card(page, 'task_origin_backlog');
  await expect(backlogCard).toBeVisible({ timeout: 15_000 });
  await expect(backlogCard.getByTestId('task-origin-badge')).toHaveText('Origin Link Workflow · Origin Stage');

  // The same badge renders for an in-progress origin task.
  const progressCard = card(page, 'task_origin_progress');
  await expect(progressCard).toBeVisible({ timeout: 15_000 });
  await expect(progressCard.getByTestId('task-origin-badge')).toHaveText('Origin Link Workflow · Origin Stage');

  // Manual tasks render no origin UI at all — no badge, no fabricated link.
  const manualCard = card(page, 'task_origin_manual');
  await expect(manualCard).toBeVisible({ timeout: 15_000 });
  await expect(manualCard.getByTestId('task-origin-badge')).toHaveCount(0);
});

test('the task drawer links an origin task back to its execution monitor', async ({ page }) => {
  await openBacklog(page);

  const cardLocator = card(page, 'task_origin_backlog');
  await expect(cardLocator).toBeVisible({ timeout: 15_000 });
  await cardLocator.click();

  const drawer = page.locator('[data-testid="task-drawer"]');
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  await expect(drawer.locator('h2')).toContainText('Origin task waiting in backlog');

  // The origin section names the workflow and stage that created the task.
  await expect(drawer.getByTestId('task-drawer-origin')).toBeVisible();
  await expect(drawer.getByTestId('task-origin-detail')).toHaveText('Origin Link Workflow · Origin Stage');

  // The execution link deep-links into the Workflow Monitor for this exact
  // execution, not the workflow's latest one.
  const link = drawer.getByTestId('task-origin-execution-link');
  await expect(link).toBeVisible();
  await expect(link).toContainText('exec_activity_origin');
  await link.click();

  await expect(page).toHaveURL(/\/workflow\?workflowId=wf_activity_origin&executionId=exec_activity_origin/);

  // The deep link opens the Workflow Monitor dialog for the originating
  // execution (the dialog description shows its id prefix).
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Workflow Monitor')).toBeVisible();
  await expect(dialog).toContainText('exec_act...');
});

test('tasks without workflow origin keep the plain drawer', async ({ page }) => {
  await openBacklog(page);

  const manualCard = card(page, 'task_origin_manual');
  await expect(manualCard).toBeVisible({ timeout: 15_000 });
  await manualCard.click();

  const drawer = page.locator('[data-testid="task-drawer"]');
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  await expect(drawer.locator('h2')).toContainText('Manual task without workflow origin');
  // No origin section, no execution link — nothing is fabricated for manual
  // tasks; the rest of the drawer renders exactly as before.
  await expect(drawer.getByTestId('task-drawer-origin')).toHaveCount(0);
  await expect(drawer.getByTestId('task-origin-execution-link')).toHaveCount(0);
});

test('partial origin metadata degrades gracefully', async ({ page }) => {
  await openBacklog(page);

  // Execution link and stage index only: no workflow identity. The badge and
  // drawer fall back to a generic label instead of rendering nothing or
  // crashing.
  const partialCard = card(page, 'task_origin_partial');
  await expect(partialCard).toBeVisible({ timeout: 15_000 });
  await expect(partialCard.getByTestId('task-origin-badge')).toHaveText('Workflow');

  await partialCard.click();
  const drawer = page.locator('[data-testid="task-drawer"]');
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  await expect(drawer.getByTestId('task-drawer-origin')).toBeVisible();
  await expect(drawer.getByTestId('task-origin-detail')).toHaveText('Workflow');

  // Without a workflow id there is no deep link to build: the link degrades
  // to the workflow list rather than pointing at a dead execution route.
  const link = drawer.getByTestId('task-origin-execution-link');
  await expect(link).toBeVisible();
  await expect(link).toContainText('exec_activity_origin');
  await link.click();

  await expect(page).toHaveURL(/\/workflow$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
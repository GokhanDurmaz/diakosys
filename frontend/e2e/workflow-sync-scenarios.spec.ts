import { test, expect, type Page, type TestInfo } from '@playwright/test';

/**
 * Workflow → Backlog synchronization acceptance scenarios (Issue #69, E2E layer).
 *
 * Runs against the deterministic fixture on port 3125
 * (scripts/activity-e2e-server.ts): the REAL API endpoints, the REAL sequential
 * executor, and the scripted agent-live adapter. Two dedicated sync workflows
 * keep the scenarios independent under fully-parallel workers, because the
 * Monitor dialog always shows the latest execution of the workflow it opens:
 *
 *   - wf_activity_sync      -> Scenario A evidence (decomposition into ordered
 *                             BACKLOG deliverables; anchors complete through the
 *                             established completion API)
 *   - wf_activity_sync_seq  -> Scenario F evidence (strict sequential stage
 *                             ordering, observed in both the activity API and
 *                             the Monitor Activity tab)
 *
 * Coverage in this spec (exercisable on main):
 *   A: every stage decomposes into ordered BACKLOG deliverables linked to the
 *      execution and stage; the stage anchors reach DONE; deliverables stay
 *      BACKLOG because the engine never executes them.
 *   F: stages run strictly sequentially; the activity feed records
 *      stage.started/stage.completed pairs in sequence order, and the Monitor
 *      shows the same order.
 *
 * Dependency-blocked scenarios (reported in the PR, never faked here):
 *   B, C, D — need PR #72 (Issue #67): deliverable lifecycle movement
 *     IN_PROGRESS → REVIEW → VERIFYING → DONE and workflow.sync events.
 *   G, I — need PR #73 (Issue #68): task.created/task.transition activity
 *     events, the task activity category, and workflow deep links.
 * Scenario E (retry idempotence) and H (restart/recovery) are covered at the
 * backend level in tests/workflow-sync-scenarios.test.ts against the same
 * engine code paths.
 */

const FIXTURE_API = 'http://127.0.0.1:3125';

const SYNC_WORKFLOW = 'wf_activity_sync';
const SEQ_WORKFLOW = 'wf_activity_sync_seq';

interface FixtureTask {
  id: string;
  title: string;
  state: string;
  executionMetadata?: Record<string, unknown> | null;
}

interface ActivityRow {
  id: string;
  executionId: string;
  stageIndex: number;
  kind: string;
  timestamp: number;
  sequence: number;
}

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

/** Route every /api request to the fixture instance (streaming-safe). */
async function routeToFixture(page: Page): Promise<void> {
  await page.route((url) => url.pathname.startsWith('/api/'), (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
}

function desktopOnly(testInfo: TestInfo): void {
  test.skip(testInfo.project.name !== 'chromium desktop', 'desktop-only stateful fixture');
}

/** Start an execution from Node against the fixture API (no CORS involved). */
async function startExecution(workflowId: string): Promise<string> {
  const response = await fetch(`${FIXTURE_API}/api/workflows/${workflowId}/execute`, {
    method: 'POST',
  });
  expect(response.ok).toBe(true);
  const execution = (await response.json()) as { id: string };
  return execution.id;
}

/**
 * Poll the execution endpoint until the expected status. agent-live streams a
 * scripted timeline (~7s per stage), so two stages finish in roughly 15s; the
 * generous timeout absorbs scheduling jitter without asserting a duration.
 */
async function waitForExecutionStatus(
  workflowId: string,
  executionId: string,
  status: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(
      `${FIXTURE_API}/api/workflows/${workflowId}/executions/${executionId}`,
    );
    if (response.ok) {
      const execution = (await response.json()) as { status: string };
      if (execution.status === status) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`execution ${executionId} did not reach status ${status}`);
}

/**
 * Open the Monitor dialog for a workflow. Under parallel load the Monitor
 * click can be lost to a layout shift while the workflow list renders, so the
 * dialog never mounts; retry until it does (Escape clears a stray dialog).
 */
async function openMonitorDialog(page: Page, workflowId: string): Promise<void> {
  await page.goto('/workflow');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page
      .locator(`[data-workflow-id="${workflowId}"]`)
      .getByRole('button', { name: 'Monitor' })
      .click();
    try {
      await expect(page.getByRole('dialog')).toBeVisible({ timeout: 3_000 });
      break;
    } catch {
      await page.keyboard.press('Escape');
    }
  }
  await expect(page.getByRole('dialog')).toBeVisible();
}

test('Scenario A: stages decompose into ordered BACKLOG deliverables while anchors complete to DONE', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  desktopOnly(testInfo);
  await routeToFixture(page);

  const executionId = await startExecution(SYNC_WORKFLOW);
  await waitForExecutionStatus(SYNC_WORKFLOW, executionId, 'completed');

  // --- API evidence: the real task store after a real execution -----------
  const tasksResponse = await fetch(`${FIXTURE_API}/api/tasks?limit=500`);
  expect(tasksResponse.ok).toBe(true);
  const taskList = (await tasksResponse.json()) as { items: FixtureTask[]; total: number };
  // Filter by this execution's origin so parallel suites sharing the fixture
  // database can never perturb the assertion.
  const owned = taskList.items.filter(
    (task) => task.executionMetadata?.workflowExecutionId === executionId,
  );

  // 2 stage anchors + 2 deliverables per stage.
  expect(owned).toHaveLength(6);

  const deliverables = owned.filter((task) => task.executionMetadata?.workflowDeliverable === true);
  expect(deliverables).toHaveLength(4);

  const expectedStages: Array<{
    stageIndex: number;
    stageName: string;
    titles: [string, string];
  }> = [
    { stageIndex: 0, stageName: 'Sync Plan', titles: ['Sync scenario planning', 'Sync scenario migration'] },
    { stageIndex: 1, stageName: 'Sync Build', titles: ['Sync scenario build', 'Sync scenario verification'] },
  ];
  for (const expected of expectedStages) {
    const stageDeliverables = deliverables
      .filter((task) => task.executionMetadata?.workflowStageIndex === expected.stageIndex)
      .sort(
        (a, b) =>
          Number(a.executionMetadata?.decompositionOrdinal) -
          Number(b.executionMetadata?.decompositionOrdinal),
      );
    expect(stageDeliverables).toHaveLength(2);
    // Ordered decomposition: ordinal 0 then 1, titles from the Markdown headings.
    expect(stageDeliverables.map((task) => task.executionMetadata?.decompositionOrdinal)).toEqual([0, 1]);
    expect(stageDeliverables.map((task) => task.title)).toEqual(expected.titles);
    for (const task of stageDeliverables) {
      // Deliverables stay BACKLOG: the engine never executes them on main.
      expect(task.state).toBe('BACKLOG');
      expect(task.executionMetadata?.workflowStageName).toBe(expected.stageName);
      expect(task.executionMetadata?.workflowName).toBe('Sync Scenario Workflow');
      expect(typeof task.executionMetadata?.workflowStageTaskId).toBe('string');
    }
  }

  const anchors = owned.filter((task) => task.executionMetadata?.workflowDeliverable !== true);
  expect(anchors).toHaveLength(2);
  expect(anchors.map((task) => task.title).sort()).toEqual([
    'Sync Scenario Workflow: Sync Build',
    'Sync Scenario Workflow: Sync Plan',
  ]);
  for (const anchor of anchors) {
    // Anchors reach DONE through the established completion API, never FAILED.
    expect(anchor.state).toBe('DONE');
  }

  // --- Browser evidence: the real Backlog board ----------------------------
  await page.goto('/backlog');
  await expect(page.locator('#kanban-board')).toBeVisible();
  const backlogCards = page.locator(
    '[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"]',
  );
  for (const title of [
    'Sync scenario planning',
    'Sync scenario migration',
    'Sync scenario build',
    'Sync scenario verification',
  ]) {
    await expect(backlogCards.filter({ hasText: title }).first()).toBeVisible();
  }
  // Completed anchors leave the board (DONE is not a board column), so they
  // must not appear anywhere on it.
  for (const title of ['Sync Scenario Workflow: Sync Plan', 'Sync Scenario Workflow: Sync Build']) {
    await expect(page.locator('[data-testid="task-card"]').filter({ hasText: title })).toHaveCount(0);
  }
});

test('Scenario F: stages run strictly sequentially and the activity feed records ordered stage entries', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  desktopOnly(testInfo);
  await routeToFixture(page);

  const executionId = await startExecution(SEQ_WORKFLOW);
  await waitForExecutionStatus(SEQ_WORKFLOW, executionId, 'completed');

  // --- API evidence: the activity rows for this execution -------------------
  const activityResponse = await fetch(
    `${FIXTURE_API}/api/workflows/${SEQ_WORKFLOW}/executions/${executionId}/activity`,
  );
  expect(activityResponse.ok).toBe(true);
  const rows = (await activityResponse.json()) as ActivityRow[];

  const stageRows = rows.filter(
    (row) => row.kind === 'stage.started' || row.kind === 'stage.completed',
  );
  expect(stageRows).toHaveLength(4);
  // Strict sequential order: stage 0 starts and completes before stage 1 even
  // starts. The endpoint returns rows in sequence order.
  expect(stageRows.map((row) => [row.kind, row.stageIndex])).toEqual([
    ['stage.started', 0],
    ['stage.completed', 0],
    ['stage.started', 1],
    ['stage.completed', 1],
  ]);
  for (let i = 1; i < stageRows.length; i += 1) {
    expect(stageRows[i].sequence).toBeGreaterThan(stageRows[i - 1].sequence);
    expect(stageRows[i].timestamp).toBeGreaterThanOrEqual(stageRows[i - 1].timestamp);
  }

  // --- Browser evidence: the Monitor Activity tab shows the same order ------
  await openMonitorDialog(page, SEQ_WORKFLOW);
  await page.getByRole('tab', { name: 'Activity' }).click();
  // The last stage entry proves the whole timeline rendered; wait for it first.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Stage completed — Seq Verify' }),
  ).toBeVisible({ timeout: 15_000 });

  const badgeTexts = await page.getByTestId('activity-entry-badge').allTextContents();
  const indexOfBadge = (needle: string) => badgeTexts.findIndex((text) => text.includes(needle));
  const startedDraft = indexOfBadge('Stage started — Seq Draft');
  const completedDraft = indexOfBadge('Stage completed — Seq Draft');
  const startedVerify = indexOfBadge('Stage started — Seq Verify');
  const completedVerify = indexOfBadge('Stage completed — Seq Verify');
  expect(startedDraft).toBeGreaterThanOrEqual(0);
  expect(completedDraft).toBeGreaterThan(startedDraft);
  expect(startedVerify).toBeGreaterThan(completedDraft);
  expect(completedVerify).toBeGreaterThan(startedVerify);
});
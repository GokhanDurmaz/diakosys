import { test, expect, type Page, type TestInfo } from '@playwright/test';

/**
 * Workflow → Backlog synchronization acceptance scenarios (Issue #69, E2E layer).
 *
 * Runs against the deterministic fixture on port 3125
 * (scripts/activity-e2e-server.ts): the REAL API endpoints, the REAL sequential
 * executor, the REAL lifecycle sync (#67), and the REAL task activity recording
 * (#68). Dedicated sync workflows keep the scenarios independent under
 * fully-parallel workers, because the Monitor dialog always shows the latest
 * execution of the workflow it opens:
 *
 *   - wf_activity_sync      -> Scenario A (decomposition into deliverables that
 *                             start in Backlog and complete with the stage) and
 *                             Scenario G (task.created / task.transition
 *                             activity in the Monitor)
 *   - wf_activity_sync_seq  -> Scenario F (strict sequential stage ordering)
 *   - wf_activity_sync_fail -> Scenario D (a real stage failure blocking its
 *                             deliverables in the Backlog blocked view, and
 *                             the retry rewind)
 *
 * Coverage in this spec:
 *   A: every stage decomposes into ordered deliverables linked to the
 *      execution and stage; they start in BACKLOG (persisted event origin),
 *      complete through the lifecycle corridor with the stage, and leave the
 *      active board for the completed history.
 *   D: a real failing stage blocks its deliverables (BLOCKED with the reason
 *      in the task event history); the Backlog board shows them in the BLOCKED
 *      column with their workflow origin; a real retry rewinds and re-fails
 *      them, reflected in the persisted state.
 *   F: stages run strictly sequentially; the activity feed records
 *      stage.started/stage.completed pairs in sequence order, and the Monitor
 *      shows the same order.
 *   G: workflow task creation and lifecycle transitions appear as task activity
 *      in the Monitor (task.created / task.transition entries, distinct from
 *      stage entries, chronologically ordered, stable across reopening).
 *
 * Backend-level scenarios B, C, E, H and I are covered in
 * tests/workflow-sync-scenarios.test.ts against the same integrated engine.
 */

const FIXTURE_API = 'http://127.0.0.1:3125';

const SYNC_WORKFLOW = 'wf_activity_sync';
const SEQ_WORKFLOW = 'wf_activity_sync_seq';
const FAIL_WORKFLOW = 'wf_activity_sync_fail';

interface FixtureTask {
  id: string;
  title: string;
  state: string;
  executionMetadata?: Record<string, unknown> | null;
}

interface TaskEvent {
  seq: number;
  taskId: string;
  eventType: string;
  fromState: string | null;
  toState: string | null;
  detail: string | null;
  createdAt: number;
}

interface ActivityRow {
  id: string;
  executionId: string;
  stageIndex: number;
  kind: string;
  timestamp: number;
  sequence: number;
  payload: Record<string, unknown>;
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

test('Scenario A: stages decompose into ordered deliverables that start in Backlog and complete with the stage', async ({ page }, testInfo) => {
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
      // Lifecycle sync (#67): deliverables complete through the corridor with
      // their stage. Their Backlog origin is the first persisted transition
      // event, asserted below.
      expect(task.state).toBe('DONE');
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

  // The deliverable's persisted origin: it started in BACKLOG and was carried
  // forward by the lifecycle sync (event history is append-only).
  const originResponse = await fetch(`${FIXTURE_API}/api/tasks/${deliverables[0].id}`);
  expect(originResponse.ok).toBe(true);
  const originDetail = (await originResponse.json()) as { events: TaskEvent[] };
  const firstTransition = originDetail.events.find((event) => event.eventType === 'transition');
  expect(firstTransition?.fromState).toBe('BACKLOG');

  // --- Browser evidence: the real Backlog page ------------------------------
  await page.goto('/backlog');
  await expect(page.locator('#kanban-board')).toBeVisible();
  // Lifecycle-completed tasks (DONE) leave the active board entirely: neither
  // the anchors nor the deliverables may appear in any column.
  for (const title of [
    'Sync Scenario Workflow: Sync Plan',
    'Sync Scenario Workflow: Sync Build',
    'Sync scenario planning',
    'Sync scenario migration',
    'Sync scenario build',
    'Sync scenario verification',
  ]) {
    await expect(page.locator('[data-testid="task-card"]').filter({ hasText: title })).toHaveCount(0);
  }
  // The deliverables are user-visible in the completed history, where DONE
  // tasks live — the Backlog view of the decomposition output.
  await page.getByTestId('completed-search').fill('Sync scenario');
  const completedList = page.getByTestId('completed-list');
  await expect(completedList).toBeVisible();
  for (const title of [
    'Sync scenario planning',
    'Sync scenario migration',
    'Sync scenario build',
    'Sync scenario verification',
  ]) {
    await expect(completedList.getByTestId('completed-task').filter({ hasText: title }).first()).toBeVisible();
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

test('Scenario D: a real stage failure blocks its deliverables in the Backlog blocked view and the retry reflects through the lifecycle', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  desktopOnly(testInfo);
  await routeToFixture(page);

  const executionId = await startExecution(FAIL_WORKFLOW);
  await waitForExecutionStatus(FAIL_WORKFLOW, executionId, 'failed');

  // --- API evidence: the failed stage's deliverables are BLOCKED -----------
  const tasksResponse = await fetch(`${FIXTURE_API}/api/tasks?limit=500`);
  expect(tasksResponse.ok).toBe(true);
  const taskList = (await tasksResponse.json()) as { items: FixtureTask[]; total: number };
  // Filter by this execution's origin so parallel suites sharing the fixture
  // database can never perturb the assertion.
  const deliverables = taskList.items.filter(
    (task) =>
      task.executionMetadata?.workflowExecutionId === executionId &&
      task.executionMetadata?.workflowDeliverable === true,
  );
  expect(deliverables).toHaveLength(2);
  for (const task of deliverables) {
    expect(task.state).toBe('BLOCKED');
    expect(task.executionMetadata?.workflowStageName).toBe('Sync Fail');
    expect(task.executionMetadata?.workflowName).toBe('Sync Fail Scenario Workflow');
  }

  // The failure reason is persisted in the task event history.
  const detailResponse = await fetch(`${FIXTURE_API}/api/tasks/${deliverables[0].id}`);
  expect(detailResponse.ok).toBe(true);
  const detail = (await detailResponse.json()) as { state: string; events: TaskEvent[] };
  expect(detail.state).toBe('BLOCKED');
  const blockedEvent = detail.events.find((event) => event.toState === 'BLOCKED');
  expect(blockedEvent).toBeDefined();
  expect(blockedEvent?.fromState).toBe('IN_PROGRESS');
  expect(String(blockedEvent?.detail)).toMatch(/failed/);

  // --- Browser evidence: the blocked column shows them with their origin ---
  await page.goto('/backlog');
  await expect(page.locator('#kanban-board')).toBeVisible();
  const blockedCards = page.locator(
    '[data-testid="kanban-column"][data-state="BLOCKED"] [data-testid="task-card"]',
  );
  for (const title of ['Sync fail unit one', 'Sync fail unit two']) {
    const card = blockedCards.filter({ hasText: title }).first();
    await expect(card).toBeVisible();
    // Failed workflow deliverables are distinguishable from ordinary tasks:
    // the origin badge names the workflow and stage they came from.
    await expect(card.locator('[data-testid="task-origin-badge"]')).toBeVisible();
  }

  // --- Retry: the real retry path rewinds, re-runs, and fails again --------
  const retryResponse = await fetch(
    `${FIXTURE_API}/api/workflows/${FAIL_WORKFLOW}/executions/${executionId}/stages/0/retry`,
    { method: 'POST' },
  );
  expect(retryResponse.ok).toBe(true);

  // Poll the append-only event log until the rewind (BLOCKED → BACKLOG) is
  // recorded and the stage has failed again with the deliverable blocked.
  await expect
    .poll(
      async () => {
        const response = await fetch(`${FIXTURE_API}/api/tasks/${deliverables[0].id}`);
        if (!response.ok) return 'error';
        const data = (await response.json()) as { state: string; events: TaskEvent[] };
        const rewind = data.events.find(
          (event) => event.fromState === 'BLOCKED' && event.toState === 'BACKLOG',
        );
        if (!rewind) return 'not-rewound';
        const reBlocked = data.events.filter(
          (event) => event.toState === 'BLOCKED' && event.seq > rewind.seq,
        );
        return data.state === 'BLOCKED' && reBlocked.length >= 1 ? 'settled' : 'in-progress';
      },
      { timeout: 60_000 },
    )
    .toBe('settled');

  // The board reflects it after a refresh: still blocked, origin intact.
  await page.getByTestId('backlog-refresh').click();
  await expect(blockedCards.filter({ hasText: 'Sync fail unit one' }).first()).toBeVisible();
});

test('Scenario G: workflow task creation and transitions appear as task activity in Monitor', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  desktopOnly(testInfo);
  await routeToFixture(page);

  const executionId = await startExecution(SYNC_WORKFLOW);
  await waitForExecutionStatus(SYNC_WORKFLOW, executionId, 'completed');

  // --- API evidence: the persisted activity rows ---------------------------
  const activityResponse = await fetch(
    `${FIXTURE_API}/api/workflows/${SYNC_WORKFLOW}/executions/${executionId}/activity`,
  );
  expect(activityResponse.ok).toBe(true);
  const rows = (await activityResponse.json()) as ActivityRow[];

  const created = rows.filter((row) => row.kind === 'task.created');
  const transitions = rows.filter((row) => row.kind === 'task.transition');
  // 2 deliverables per stage × 2 stages, recorded once per first decomposition.
  expect(created).toHaveLength(4);
  // 5 lifecycle transitions per deliverable: READY, IN_PROGRESS, REVIEW,
  // VERIFYING, DONE — the same corridor the backend suite asserts.
  expect(transitions).toHaveLength(20);

  // Task rows preserve the task/execution/workflow relationships.
  expect(created.map((row) => String(row.payload.title)).sort()).toEqual([
    'Sync scenario build',
    'Sync scenario migration',
    'Sync scenario planning',
    'Sync scenario verification',
  ]);
  for (const row of created) {
    expect(typeof row.payload.taskId).toBe('string');
    expect(row.payload.stageName).toBeDefined();
    expect(row.executionId).toBe(executionId);
  }
  // The first transition of the first deliverable is the Backlog → Ready step.
  const firstTransition = transitions[0];
  expect(firstTransition.payload.fromState).toBe('BACKLOG');
  expect(firstTransition.payload.toState).toBe('READY');

  // Chronological ordering: the endpoint returns rows in sequence order.
  const sequences = rows.map((row) => row.sequence);
  expect(sequences).toEqual([...sequences].sort((a, b) => a - b));

  // --- Browser evidence: the Monitor Activity tab ---------------------------
  await openMonitorDialog(page, SYNC_WORKFLOW);
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Task created: Sync scenario planning' }),
  ).toBeVisible({ timeout: 15_000 });
  // Task entries are distinct from generic stage entries: both render. The
  // BACKLOG → READY transition appears once per deliverable.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Task BACKLOG → READY' }).first(),
  ).toBeVisible();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Stage started — Sync Plan' }),
  ).toBeVisible();

  const badgeTexts = await page.getByTestId('activity-entry-badge').allTextContents();
  const createdIdx = badgeTexts.findIndex((text) => text.includes('Task created: Sync scenario planning'));
  const readyIdx = badgeTexts.findIndex((text) => text.includes('Task BACKLOG → READY'));
  expect(createdIdx).toBeGreaterThanOrEqual(0);
  expect(readyIdx).toBeGreaterThan(createdIdx);

  // Refreshing does not lose or duplicate entries: reopening the dialog keeps
  // the same event count and the same task entries.
  const countBefore = await page.getByTestId('activity-count').textContent();
  await page.keyboard.press('Escape');
  await openMonitorDialog(page, SYNC_WORKFLOW);
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Task created: Sync scenario planning' }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('activity-count')).toHaveText(countBefore ?? '');
});
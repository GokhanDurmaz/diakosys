import { test, expect, type Page, type TestInfo } from '@playwright/test';

/**
 * Workflow Monitor activity timeline suite (Issue #59).
 *
 * Runs against the deterministic fixture on port 3125 (scripts/
 * activity-e2e-server.ts): the real API endpoints, a scripted adapter that
 * streams a known activity timeline, and a control endpoint (3126) that
 * publishes malformed `workflow.activity` envelopes on the real event bus.
 *
 * Coverage (the ten acceptance areas):
 *   1. historical rendering            -> "renders the persisted history..."
 *   2. human-readable descriptions    -> same test (no raw log text)
 *   3. event-type distinguishability  -> badges/categories per class
 *   4. live updates                   -> "streams live updates..."
 *   5. duplicate prevention           -> same test (reopen keeps counts)
 *   6. chronological ordering         -> timestamp attribute check
 *   7. meaningful failure descriptions-> "describes provider failures..."
 *   8. raw-detail access              -> "expands raw details..."
 *   9. empty/malformed handling       -> empty + malformed + error tests
 *  10. existing Monitor preserved     -> "preserves the monitor dialog..."
 *
 * Issue #63 additions (semantic message/event separation):
 *   - "renders separate agent messages..."  -> multi-message history: one
 *     entry per logical message, tool entries between them, exact DOM order
 *   - "streams multiple messages..."        -> live interleaving of four
 *     messages around tool events, reopen dedup, raw message source rows
 *
 * Issue #68 additions (task lifecycle in the Monitor):
 *   - "renders persisted task lifecycle..."  -> task.created/task.transition
 *     rows render as distinct task-category entries; a task event closes any
 *     open agent message, so text never groups across it
 *   - "records task lifecycle rows from a real execution..." -> the real
 *     executor decomposes the seeded instructions, the backlog holds exactly
 *     the deliverables the feed references (cross-view agreement)
 *   - "streams a live task.created event..." -> deterministic live delivery
 *     of a task.created envelope through the real SSE channel
 *   - "streams a live task.transition..."    -> moving an origin task through
 *     the real task API while the Monitor is subscribed streams the transition
 */

const FIXTURE_API = 'http://127.0.0.1:3125';
const CONTROL_API = 'http://127.0.0.1:3126';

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

async function openActivityTab(page: Page, workflowId: string): Promise<void> {
  await page.goto('/workflow');
  // The listing is paginated (10 per page), so search by workflow id
  // (search matches ids) to bring the target onto the visible page.
  await page.getByTestId('workflow-search').fill(workflowId);
  await page.locator(`[data-workflow-id="${workflowId}"]`).first().waitFor({ state: 'visible', timeout: 15_000 });
  // Under parallel load the Monitor click can be lost to a layout shift while
  // the workflow list renders, so the dialog never mounts. Retry until it
  // does; Escape clears a stray dialog before re-clicking.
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
  await page.getByRole('tab', { name: 'Activity' }).click();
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

async function waitForExecutionStatus(
  workflowId: string,
  executionId: string,
  status: string,
  timeoutMs = 20_000,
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
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`execution ${executionId} did not reach status ${status}`);
}

test('renders the persisted history as a human-readable chronological timeline', async ({ page }) => {
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_history');

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  // 12 persisted rows collapse into 10 entries: the two consecutive text
  // deltas merge into one agent message and text.completed finalizes it.
  await expect(page.getByTestId('activity-entry')).toHaveCount(10);
  await expect(page.getByTestId('activity-count')).toHaveText('12 events');

  // Stage transitions are human-readable, never raw log lines.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Stage started — Research' }),
  ).toBeVisible();
  // Scope the agent metadata to the Research entry: both stage.started rows
  // use agent-live, so a page-wide text match would be ambiguous.
  const researchEntry = page
    .getByTestId('activity-entry')
    .filter({
      has: page
        .getByTestId('activity-entry-badge')
        .filter({ hasText: 'Stage started — Research' }),
    });
  await expect(researchEntry).toHaveCount(1);
  await expect(researchEntry).toContainText('Agent: agent-live');

  // Consecutive text deltas of one stage render as a single agent message.
  const messageEntries = page
    .getByTestId('activity-entry')
    .filter({ has: page.getByTestId('activity-entry-text') });
  await expect(messageEntries).toHaveCount(1);
  await expect(messageEntries.first()).toContainText(
    'Analyzing the repository structure and mapping the module graph.',
  );

  // Tools carry their meaningful names and durations.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Running tool: read' }),
  ).toBeVisible();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Tool completed: read' }),
  ).toBeVisible();
  await expect(page.getByText('Took 1.2s')).toBeVisible();

  // Warnings and failures are distinguishable from progress events.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Tool failed: bash' }),
  ).toBeVisible();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Provider retrying' }),
  ).toBeVisible();
  await expect(page.getByText('Attempt 2')).toBeVisible();

  // The second stage is its own transition pair.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Stage completed — Implement' }),
  ).toBeVisible();
  await expect(page.getByText('Took 1m')).toBeVisible();

  // Chronological order: data-timestamp values never decrease.
  const timestamps = await page
    .locator('[data-testid="activity-entry"]')
    .evaluateAll((nodes) =>
      nodes.map((node) => Number((node as HTMLElement).dataset.timestamp)),
    );
  expect(timestamps).toHaveLength(10);
  expect([...timestamps].sort((a, b) => a - b)).toEqual(timestamps);
});

test('renders separate agent messages and execution events as distinct entries (Issue #63)', async ({ page }) => {
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_messages');

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  // 15 persisted rows: three logical messages (each closed by text.completed)
  // around independent tool and lifecycle entries -> 11 entries.
  await expect(page.getByTestId('activity-entry')).toHaveCount(11);
  await expect(page.getByTestId('activity-count')).toHaveText('15 events');

  // Exact DOM order: messages and execution events interleave without
  // reordering; tool entries stay between the messages they surround.
  const badges = await page
    .locator('[data-testid="activity-entry-badge"]')
    .evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim() ?? ''));
  expect(badges).toEqual([
    'Stage started — Messages Stage',
    'Step 1 started',
    'Agent Message',
    'Running tool: read',
    'Tool completed: read',
    'Agent Message',
    'Running tool: bash',
    'Tool failed: bash',
    'Agent Message',
    'Provider retrying',
    'Stage completed — Messages Stage',
  ]);

  const categories = await page
    .locator('[data-testid="activity-entry"]')
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.category));
  expect(categories).toEqual([
    'stage', 'step', 'message', 'tool', 'tool', 'message', 'tool', 'tool', 'message', 'status', 'stage',
  ]);

  // One logical message = one entry; the two deltas of message 1 merged.
  const messageEntries = page
    .getByTestId('activity-entry')
    .filter({ has: page.getByTestId('activity-entry-text') });
  await expect(messageEntries).toHaveCount(3);
  await expect(messageEntries.nth(0)).toContainText('First logical message: analyzing the repository layout.');
  await expect(messageEntries.nth(1)).toContainText('Second message after the read tool.');
  await expect(messageEntries.nth(2)).toContainText('Third message after the failed tool.');

  // Regression pin for the old merging bug: no single entry may contain two
  // logical messages (the boundary markers must close the open entry).
  await expect(
    page
      .getByTestId('activity-entry')
      .filter({ hasText: 'First logical message' })
      .filter({ hasText: 'Second message after the read tool.' }),
  ).toHaveCount(0);

  // Distinct tools are identifiable by name; the failure is visible.
  await expect(page.getByTestId('activity-entry-badge').filter({ hasText: 'Running tool: read' })).toHaveCount(1);
  await expect(page.getByTestId('activity-entry-badge').filter({ hasText: 'Tool completed: read' })).toHaveCount(1);
  await expect(page.getByTestId('activity-entry-badge').filter({ hasText: 'Running tool: bash' })).toHaveCount(1);
  await expect(page.getByTestId('activity-entry-badge').filter({ hasText: 'Tool failed: bash' })).toHaveCount(1);
  await expect(page.getByText('Took 1.2s')).toBeVisible();
  await expect(page.getByText('Attempt 1')).toBeVisible();

  // Chronological order preserved.
  const timestamps = await page
    .locator('[data-testid="activity-entry"]')
    .evaluateAll((nodes) =>
      nodes.map((node) => Number((node as HTMLElement).dataset.timestamp)),
    );
  expect(timestamps).toHaveLength(11);
  expect([...timestamps].sort((a, b) => a - b)).toEqual(timestamps);
});

test('keeps the running indicator for an execution with a stage in flight', async ({ page }) => {
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_running');

  // Stage 0 completed but stage 1 is still running: the per-stage heuristic
  // must keep the feed marked as running.
  await expect(page.getByTestId('activity-running')).toBeVisible();
  await expect(page.getByTestId('activity-count')).toHaveText('4 events');
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Stage completed — First Stage' }),
  ).toBeVisible();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Stage started — Second Stage' }),
  ).toBeVisible();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Step 1 started' }),
  ).toBeVisible();

  // The SSE connection state is reported, not dead.
  await expect(page.getByTestId('activity-connection')).toContainText('Live updates active', {
    timeout: 10_000,
  });
});

test('shows the empty state when an execution has no activity rows', async ({ page }) => {
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_noactivity');

  await expect(page.getByTestId('activity-empty')).toBeVisible();
  await expect(page.getByTestId('activity-count')).toHaveText('0 events');
  await expect(page.getByTestId('activity-entry')).toHaveCount(0);
  await expect(page.getByTestId('activity-running')).toHaveCount(0);
});

test('survives a failed history load and recovers through Retry', async ({ page }) => {
  const activityPath = '/api/workflows/wf_activity_history/executions/exec_activity_history/activity';
  let attempts = 0;

  // One combined handler: Playwright route precedence between multiple
  // matching registrations is not guaranteed, so the activity-specific
  // failure and the general reroute share a single predicate.
  // StrictMode double-mounts the load effect in dev: the first mount's fetch
  // is discarded by the component's disposed guard, so the second attempt is
  // the one that decides the initial error state. Failing the first two
  // attempts keeps the error state deterministic in dev and production.
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const requestUrl = route.request().url();
    if (new URL(requestUrl).pathname === activityPath) {
      attempts += 1;
      if (attempts <= 2) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ statusCode: 500, message: 'fixture history failure' }),
        });
        return;
      }
    }
    await route.continue({ url: fixtureUrl(requestUrl) });
  });

  await openActivityTab(page, 'wf_activity_history');

  await expect(page.getByTestId('activity-error')).toBeVisible();

  // Retry re-runs the load effect. Dev needs one click (attempts 1-2 were
  // consumed by the StrictMode double-mount), production needs two. Settle
  // each load, then click until the feed renders. The predicate must await
  // each isVisible() call: a Promise is always truthy, so `a || b` over
  // unawaited promises would never observe the error state.
  for (let click = 0; click < 3; click += 1) {
    if (await page.getByTestId('activity-feed').isVisible()) break;
    await expect
      .poll(
        async () => {
          const feed = await page.getByTestId('activity-feed').isVisible();
          const error = await page.getByTestId('activity-error').isVisible();
          return feed || error;
        },
        { timeout: 5_000 },
      )
      .toBe(true);
    if (await page.getByTestId('activity-feed').isVisible()) break;
    // The error state unmounts as soon as a retry load lands with entries, so
    // the button can disappear between the check above and the click. Only
    // click while it is actually present; the next iteration observes the
    // rendered feed instead of waiting for a detached button.
    const retry = page.getByRole('button', { name: 'Retry' });
    if (await retry.isVisible()) await retry.click();
  }

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  await expect(page.getByTestId('activity-entry')).toHaveCount(10);
  expect(attempts).toBeGreaterThanOrEqual(3);
});

test('streams live updates and does not duplicate rows on reopen', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await routeToFixture(page);

  const executionId = await startExecution('wf_activity_live');
  // Let the first events persist before the dialog subscribes; history rows
  // and live rows must merge without duplicates either way.
  await page.waitForTimeout(1_500);
  await openActivityTab(page, 'wf_activity_live');

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Stage started — Live Stage' }),
  ).toBeVisible();
  await expect(page.getByTestId('activity-running')).toBeVisible();

  // Events published after the subscription stream in live.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Tool completed: bash' }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByTestId('activity-entry-text').filter({ hasText: 'Writing the implementation plan.' }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('120 in / 45 out tokens')).toBeVisible({ timeout: 15_000 });

  // The execution finalizes: stage completion and the spinner clears.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Stage completed — Live Stage' }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('activity-running')).toHaveCount(0);
  // 11 events: the stage's fallback deliverable adds one task.created row.
  // Issue #75: completing the stage records no task transitions — the
  // deliverable stays BACKLOG, so no corridor rows appear here.
  await expect(page.getByTestId('activity-count')).toHaveText('11 events');
  // 11 rows collapse into 9 entries: the task.created row for the stage's
  // fallback deliverable leads the feed, and tool.completed sits between the
  // text deltas, so they render as two separate agent messages.
  await expect(page.getByTestId('activity-entry')).toHaveCount(9);

  // Reopen: the refetched history overlaps the live rows; ids must dedup.
  // Two buttons share the name "Close" (footer button + dialog X); the
  // footer button comes first in DOM order.
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).first().click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openActivityTab(page, 'wf_activity_live');

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  await expect(page.getByTestId('activity-count')).toHaveText('11 events');
  await expect(page.getByTestId('activity-entry')).toHaveCount(9);
  expect(executionId).toMatch(/^exec_/);
});

test('streams multiple messages around tool events without duplicates on reopen (Issue #63)', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await routeToFixture(page);

  const executionId = await startExecution('wf_activity_messages_live');
  // Persist the first events (stage.started, step.started, message 1, tool
  // started) before the dialog subscribes; message 2 streams in live.
  await page.waitForTimeout(1_500);
  await openActivityTab(page, 'wf_activity_messages_live');

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  await expect(page.getByTestId('activity-running')).toBeVisible();
  // The pre-subscription message rendered from history.
  await expect(
    page.getByTestId('activity-entry-text').filter({ hasText: 'First message opens the turn.' }),
  ).toBeVisible();

  // Message 2 streams as three chunks after subscription and accumulates
  // into ONE entry; the read tool completion arrives as its own entry.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Tool completed: read' }),
  ).toBeVisible({ timeout: 15_000 });

  const secondMessage = page.getByTestId('activity-entry').filter({ hasText: 'Second message' });
  await expect(secondMessage).toHaveCount(1);
  await expect(secondMessage).toContainText('Second message accumulates across chunks while streaming.');

  // Messages 3 and 4 follow the tools as separate entries; the failed bash
  // tool is its own visible entry between them.
  await expect(
    page.getByTestId('activity-entry-text').filter({ hasText: 'Third message follows the tool.' }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Tool failed: bash' }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByTestId('activity-entry-text').filter({ hasText: 'Fourth message after the failure.' }),
  ).toBeVisible({ timeout: 15_000 });

  // The execution finalizes: 19 rows -> 13 entries, four agent messages. The
  // task.created row for the fallback deliverable leads the feed and closes no
  // open message, so message grouping is unchanged; issue #75 records no task
  // transitions for a completed stage.
  await waitForExecutionStatus('wf_activity_messages_live', executionId, 'completed', 20_000);
  await expect(page.getByTestId('activity-running')).toHaveCount(0);
  await expect(page.getByTestId('activity-count')).toHaveText('19 events');
  await expect(page.getByTestId('activity-entry')).toHaveCount(13);
  await expect(
    page.getByTestId('activity-entry').filter({ has: page.getByTestId('activity-entry-text') }),
  ).toHaveCount(4);

  // Raw details: the second message entry exposes its three source delta rows.
  await secondMessage.getByTestId('activity-entry-toggle').click();
  await expect(secondMessage.getByTestId('activity-entry-raw')).toContainText('"text": "Second message accumulates ');

  // Reopen: refetched history overlaps the live rows; ids must dedup.
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).first().click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openActivityTab(page, 'wf_activity_messages_live');
  await expect(page.getByTestId('activity-feed')).toBeVisible();
  await expect(page.getByTestId('activity-count')).toHaveText('19 events');
  await expect(page.getByTestId('activity-entry')).toHaveCount(13);
  expect(executionId).toMatch(/^exec_/);
});

test('describes provider failures with the real error, not raw output', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await routeToFixture(page);

  const executionId = await startExecution('wf_activity_fail');
  await waitForExecutionStatus('wf_activity_fail', executionId, 'failed');
  await openActivityTab(page, 'wf_activity_fail');

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  // 6 events: the stage's fallback deliverable adds a task.created row that
  // leads the feed, and the failure sync (#67, still wired under #75) adds one
  // task.transition row blocking the deliverable with the reason. Completing a
  // stage records no transitions (#75), but a failed stage still blocks its
  // deliverables.
  await expect(page.getByTestId('activity-count')).toHaveText('6 events');
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Provider error' }),
  ).toBeVisible();
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Tool failed: bash' }),
  ).toBeVisible();

  const stageFailedEntry = page
    .getByTestId('activity-entry')
    .filter({
      has: page
        .getByTestId('activity-entry-badge')
        .filter({ hasText: 'Stage failed — Failing Stage' }),
    });
  await expect(stageFailedEntry).toHaveCount(1);
  await expect(stageFailedEntry).toContainText('fixture provider failure: model unavailable');
});

test('expands raw details for an entry on demand', async ({ page }) => {
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_history');

  await expect(page.getByTestId('activity-entry')).toHaveCount(10);
  await expect(page.getByTestId('activity-entry-raw')).toHaveCount(0);

  const toolEntry = page
    .getByTestId('activity-entry')
    .filter({
      has: page
        .getByTestId('activity-entry-badge')
        .filter({ hasText: 'Tool completed: read' }),
    });
  await expect(toolEntry).toHaveCount(1);

  await toolEntry.getByTestId('activity-entry-toggle').click();
  await expect(toolEntry.getByTestId('activity-entry-raw')).toBeVisible();
  await expect(toolEntry.getByTestId('activity-entry-raw')).toContainText('"tool": "read"');

  // Collapsing again removes the raw view.
  await toolEntry.getByTestId('activity-entry-toggle').click();
  await expect(toolEntry.getByTestId('activity-entry-raw')).toHaveCount(0);
});

test('ignores malformed live events without crashing the feed', async ({ page }, testInfo) => {
  // The probe is published on the shared event bus; only this test's page
  // subscribes to the isolated execution, and only the desktop project runs
  // it, so no concurrent feed can observe the probe.
  desktopOnly(testInfo);
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_malformed');

  await expect(page.getByTestId('activity-entry')).toHaveCount(1);
  await expect(page.getByTestId('activity-count')).toHaveText('1 events');
  // The SSE subscription must be established before the probe is published.
  await expect(page.getByTestId('activity-connection')).toContainText('Live updates active', {
    timeout: 10_000,
  });

  const response = await fetch(
    `${CONTROL_API}/__malformed?executionId=exec_activity_malformed`,
    { method: 'POST' },
  );
  expect(response.ok).toBe(true);

  // The valid probe after the two bad envelopes renders.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Running tool: probe' }),
  ).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('activity-count')).toHaveText('2 events');
  await expect(page.getByTestId('activity-entry')).toHaveCount(2);

  // Malformed envelopes are ignored, never rendered.
  await expect(page.getByText('orphan text without identity')).toHaveCount(0);
  await expect(page.getByTestId('activity-feed')).toBeVisible();
});

test('preserves the existing monitor dialog functionality', async ({ page }) => {
  await routeToFixture(page);
  await page.goto('/workflow');

  // Workflow rows still render (with the testability attribute). The listing
  // is paginated, so search by id to bring the target onto the visible page.
  await page.getByTestId('workflow-search').fill('wf_activity_running');
  await expect(page.locator('[data-workflow-id="wf_activity_running"]')).toBeVisible();
  await page
    .locator('[data-workflow-id="wf_activity_running"]')
    .getByRole('button', { name: 'Monitor' })
    .click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(page.getByText('Workflow Monitor')).toBeVisible();

  // Overview still reports the execution status.
  await expect(dialog.getByText('running')).toBeVisible();

  // Timeline still renders the execution progress card.
  await page.getByRole('tab', { name: 'Timeline' }).click();
  await expect(page.getByText('Execution Progress')).toBeVisible();

  // Activity still renders the feed.
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(page.getByTestId('activity-feed')).toBeVisible();

  // Close still works.
  // Two buttons share the name "Close" (footer button + dialog X); the
  // footer button comes first in DOM order.
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).first().click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('renders persisted task lifecycle rows as distinct entries (Issue #68)', async ({ page }) => {
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_tasks');

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  // 12 persisted rows -> 11 entries: the task transition between the two text
  // deltas closes the first agent message, so they render as two separate
  // messages; text.completed is a boundary marker that never renders.
  await expect(page.getByTestId('activity-entry')).toHaveCount(11);
  await expect(page.getByTestId('activity-count')).toHaveText('12 events');

  // Exact DOM order: task lifecycle entries interleave with messages, tools
  // and stage transitions without reordering. Raw state names come from the
  // task API values, matching what the Backlog board moves tasks through.
  const badges = await page
    .locator('[data-testid="activity-entry-badge"]')
    .evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim() ?? ''));
  expect(badges).toEqual([
    'Stage started — Task Stage',
    'Task created: Draft the design document',
    'Task created: Write the migration script',
    'Task BACKLOG → READY',
    'Agent Message',
    'Task READY → IN_PROGRESS',
    'Agent Message',
    'Running tool: read',
    'Tool completed: read',
    'Task BACKLOG → READY',
    'Stage completed — Task Stage',
  ]);

  const categories = await page
    .locator('[data-testid="activity-entry"]')
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.category));
  expect(categories).toEqual([
    'stage', 'task', 'task', 'task', 'message', 'task', 'message', 'tool', 'tool', 'task', 'stage',
  ]);

  // Task entries carry the backlog task id and the stage context.
  const createdEntry = page
    .getByTestId('activity-entry')
    .filter({
      has: page
        .getByTestId('activity-entry-badge')
        .filter({ hasText: 'Task created: Draft the design document' }),
    });
  await expect(createdEntry).toHaveCount(1);
  await expect(createdEntry).toHaveAttribute('data-category', 'task');
  await expect(createdEntry.getByTestId('activity-entry-detail')).toContainText('Backlog task: task_lc_1');
  await expect(createdEntry.getByTestId('activity-entry-detail')).toContainText('Stage: Task Stage');

  // Regression pin for message grouping: a task event closes the open agent
  // message, so the two deltas never merge into one entry.
  const messageEntries = page
    .getByTestId('activity-entry')
    .filter({ has: page.getByTestId('activity-entry-text') });
  await expect(messageEntries).toHaveCount(2);
  await expect(messageEntries.nth(0)).toContainText('Reviewing the repository layout before drafting.');
  await expect(messageEntries.nth(1)).toContainText('Continuing after the task event closed the previous message.');
  await expect(
    page
      .getByTestId('activity-entry')
      .filter({ hasText: 'Reviewing the repository layout' })
      .filter({ hasText: 'Continuing after the task event' }),
  ).toHaveCount(0);

  // Chronological order preserved.
  const timestamps = await page
    .locator('[data-testid="activity-entry"]')
    .evaluateAll((nodes) =>
      nodes.map((node) => Number((node as HTMLElement).dataset.timestamp)),
    );
  expect(timestamps).toHaveLength(11);
  expect([...timestamps].sort((a, b) => a - b)).toEqual(timestamps);
});

test('records task lifecycle rows from a real execution and the backlog agrees (Issue #68)', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await routeToFixture(page);

  // The real executor decomposes the seeded markdown instructions into two
  // deliverables and records a task.created row for each; the scripted agent
  // timeline then runs to completion.
  const executionId = await startExecution('wf_activity_tasks_live');
  await waitForExecutionStatus('wf_activity_tasks_live', executionId, 'completed', 25_000);
  await openActivityTab(page, 'wf_activity_tasks_live');

  await expect(page.getByTestId('activity-feed')).toBeVisible();
  await expect(page.getByTestId('activity-running')).toHaveCount(0);

  // Decomposition rows lead the feed, one distinct entry per deliverable, in
  // decomposition order — then the stage's own start follows.
  const badges = await page
    .locator('[data-testid="activity-entry-badge"]')
    .evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim() ?? ''));
  expect(badges.slice(0, 3)).toEqual([
    'Task created: Draft the plan',
    'Task created: Review the plan',
    'Stage started — Task Live Stage',
  ]);

  // Backlog and Monitor agree: the task store holds exactly the deliverables
  // the feed references, linked to the execution origin and still in their
  // initial BACKLOG state (#75 — stage completion never completes them).
  const response = await fetch(`${FIXTURE_API}/api/tasks`);
  expect(response.ok).toBe(true);
  const body = (await response.json()) as {
    items: Array<{
      id: string;
      title: string;
      status: string;
      executionMetadata?: Record<string, unknown>;
    }>;
  };
  const deliverables = body.items.filter(
    (task) =>
      task.executionMetadata?.workflowExecutionId === executionId &&
      task.executionMetadata?.workflowDeliverable === true,
  );
  expect(deliverables.map((task) => task.title).sort()).toEqual(['Draft the plan', 'Review the plan']);
  for (const task of deliverables) {
    expect(task.status).toBe('BACKLOG');
  }

  // Every deliverable id the backlog holds is referenced by a feed entry.
  const details = await page
    .locator('[data-testid="activity-entry-detail"]')
    .evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ''));
  for (const task of deliverables) {
    expect(details.some((text) => text.includes(`Backlog task: ${task.id}`))).toBe(true);
  }
});

test('streams a live task.created event through the activity channel (Issue #68)', async ({ page }, testInfo) => {
  // The probe is published on the shared event bus; only this test's page
  // subscribes to the isolated probe execution, and only the desktop project
  // runs it, so no concurrent feed can observe the probe. Nothing is persisted.
  desktopOnly(testInfo);
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_tasks_probe');

  await expect(page.getByTestId('activity-entry')).toHaveCount(1);
  await expect(page.getByTestId('activity-count')).toHaveText('1 events');
  // The SSE subscription must be established before the probe is published.
  await expect(page.getByTestId('activity-connection')).toContainText('Live updates active', {
    timeout: 10_000,
  });

  const response = await fetch(
    `${CONTROL_API}/__task-event?executionId=exec_activity_tasks_probe`,
    { method: 'POST' },
  );
  expect(response.ok).toBe(true);

  // The task.created envelope renders as its own task-category entry, live.
  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Task created: Probe deliverable streamed live' }),
  ).toBeVisible({ timeout: 10_000 });
  const taskEntry = page
    .getByTestId('activity-entry')
    .filter({
      has: page
        .getByTestId('activity-entry-badge')
        .filter({ hasText: 'Task created: Probe deliverable streamed live' }),
    });
  await expect(taskEntry).toHaveCount(1);
  await expect(taskEntry).toHaveAttribute('data-category', 'task');
  await expect(page.getByTestId('activity-count')).toHaveText('2 events');
  await expect(page.getByTestId('activity-entry')).toHaveCount(2);
});

test('streams a live task.transition when the task API moves an origin task (Issue #68)', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await routeToFixture(page);
  await openActivityTab(page, 'wf_activity_origin_live');

  await expect(page.getByTestId('activity-entry')).toHaveCount(1);
  await expect(page.getByTestId('activity-connection')).toContainText('Live updates active', {
    timeout: 10_000,
  });

  // Move the seeded origin task through the real task API while the Monitor
  // is subscribed: the transition is recorded on the execution's activity
  // channel and published on the bus like every other activity row.
  const response = await fetch(`${FIXTURE_API}/api/tasks/task_origin_live`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'READY' }),
  });
  expect(response.ok).toBe(true);

  await expect(
    page.getByTestId('activity-entry-badge').filter({ hasText: 'Task BACKLOG → READY' }),
  ).toBeVisible({ timeout: 10_000 });
  const transitionEntry = page
    .getByTestId('activity-entry')
    .filter({
      has: page
        .getByTestId('activity-entry-badge')
        .filter({ hasText: 'Task BACKLOG → READY' }),
    });
  await expect(transitionEntry).toHaveCount(1);
  await expect(transitionEntry).toHaveAttribute('data-category', 'task');
  await expect(transitionEntry.getByTestId('activity-entry-detail')).toContainText('Backlog task: task_origin_live');
  await expect(page.getByTestId('activity-count')).toHaveText('2 events');

  // The transition is persisted on the execution channel with the real state
  // pair, so a reopened Monitor shows the same entry.
  const activityResponse = await fetch(
    `${FIXTURE_API}/api/workflows/wf_activity_origin_live/executions/exec_activity_origin_live/activity`,
  );
  expect(activityResponse.ok).toBe(true);
  const rows = (await activityResponse.json()) as Array<{ kind: string; payload?: Record<string, unknown> }>;
  const transition = rows.find((row) => row.kind === 'task.transition');
  expect(transition).toBeDefined();
  expect(transition?.payload?.fromState).toBe('BACKLOG');
  expect(transition?.payload?.toState).toBe('READY');
  expect(transition?.payload?.taskId).toBe('task_origin_live');
});
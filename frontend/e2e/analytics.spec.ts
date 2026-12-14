import { test, expect } from '@playwright/test';

/**
 * Phase 2D Analytics & Observability E2E.
 *
 * These tests run against the real backend with the deterministic fixtures
 * created by scripts/seed-analytics-e2e.ts. The Playwright global setup
 * (e2e/analytics-fixture-server.ts) seeds those fixtures and starts a
 * dedicated analytics API on port 3100, and every /api/analytics request made
 * by these tests is routed there. That keeps the fixture counts stable even
 * though the other specs create, transition and delete tasks in the shared
 * E2E database in parallel.
 *
 * Fixtures:
 *   - 6 workflow executions: 4 completed, 1 failed, 1 cancelled
 *     (1 retried with 3 attempts, average finished duration 1700ms,
 *     1 execution inside the last 24 hours)
 *   - 5 tasks: 3 DONE (only 2 with transition events), 2 BACKLOG
 *   - 5 stages: build ×4, plan ×1, 1 stage with no agent assignment
 *   - 12 lifecycle events inside the default explorer window, one with a
 *     credential-shaped payload and one malformed (non-JSON) payload
 *   - 120 additional events 20 days back to exercise page sizes and
 *     cross-page sorting
 */

const FIXTURES = {
  executions: { total: 6, completed: 4, failed: 1, cancelled: 1, running: 0 },
  tasks: { all: 5, created: 5, completed: 2, backlog: 2 },
  events: { total: 12, taskCreated: 5 },
  // 120 extra events seeded 20 days ago to exercise UI pagination.
  bulkEvents: 120,
};

const TOTAL_EVENTS = FIXTURES.events.total + FIXTURES.bulkEvents;
const DEFAULT_PAGE_SIZE = 10;
const ALL_EVENTS_FROM_DAYS = 25;

/** Analytics fixture API started by the Playwright global setup. */
const FIXTURE_API = 'http://127.0.0.1:3100';

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

test.beforeEach(async ({ page }) => {
  // Serve every analytics request from the fixture database. Tests that need
  // to delay or replace a response register their own route afterwards, which
  // Playwright matches first.
  await page.route('**/api/analytics/**', (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
});

/** WCAG contrast ratio between a text element and its nearest opaque background. */
async function contrastRatio(locator: import('@playwright/test').Locator): Promise<number> {
  const measurement = await locator.evaluate((el) => {
    const parse = (value: string): number[] => (value.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = ([r, g, b]: number[]): number => {
      const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2);
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0593 * channel(b);
    };
    const foreground = parse(getComputedStyle(el).color);
    let node: HTMLElement | null = el;
    let background = 'rgb(255, 255, 255)';
    while (node) {
      const value = getComputedStyle(node).backgroundColor;
      if (value && value !== 'transparent' && !value.startsWith('rgba(0, 0, 0, 0)')) {
        background = value;
        break;
      }
      node = node.parentElement;
    }
    const bg = parse(background);
    const l1 = luminance(foreground);
    const l2 = luminance(bg);
    return {
      ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
      foreground,
      background,
      text: el.textContent,
      htmlClass: document.documentElement.className,
    };
  });
  console.log(
    `[contrast] "${(measurement.text ?? '').slice(0, 24)}" text=${measurement.foreground.join(',')} bg=${measurement.background} ratio=${measurement.ratio.toFixed(2)} html=${measurement.htmlClass}`,
  );
  return measurement.ratio;
}

async function apiJson(page: import('@playwright/test').Page, path: string): Promise<unknown> {
  const response = await page.request.get(`${FIXTURE_API}${path}`);
  expect(response.status()).toBe(200);
  return response.json();
}

function dateDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

/** Widen the event date filters so the bulk fixtures 20 days back are included. */
async function setEventRangeToAll(page: import('@playwright/test').Page): Promise<void> {
  await page.fill(
    'input[aria-label="Event range start date (UTC)"]',
    dateDaysAgo(ALL_EVENTS_FROM_DAYS),
  );
  await page.fill('input[aria-label="Event range end date (UTC)"]', dateDaysAgo(0));
}

async function visibleSequences(page: import('@playwright/test').Page): Promise<number[]> {
  return page
    .getByTestId('event-item')
    .evaluateAll((items) => items.map((item) => Number(item.getAttribute('data-sequence'))));
}

async function visibleTimestamps(page: import('@playwright/test').Page): Promise<number[]> {
  return page
    .getByTestId('event-item')
    .evaluateAll((items) => items.map((item) => Number(item.getAttribute('data-timestamp'))));
}

async function visibleEventTypes(page: import('@playwright/test').Page): Promise<string[]> {
  return page
    .getByTestId('event-item')
    .evaluateAll((items) => items.map((item) => item.getAttribute('data-event-type') ?? ''));
}

interface ExecutionMetrics {
  totals: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    successRate: number | null;
    failureRate: number | null;
    averageDurationMs: number | null;
    finishedExecutions: number;
    retriedExecutions: number;
    totalRetryAttempts: number;
  };
  trend: Array<{ bucketStart: string; executions: number }>;
  interval: string;
}

test('execution metrics aggregate persisted data with correct status and retry semantics', async ({ page }) => {
  const metrics = (await apiJson(page, '/api/analytics/executions')) as ExecutionMetrics;

  expect(metrics.totals.total).toBe(FIXTURES.executions.total);
  expect(metrics.totals.completed).toBe(FIXTURES.executions.completed);
  expect(metrics.totals.failed).toBe(FIXTURES.executions.failed);
  expect(metrics.totals.cancelled).toBe(FIXTURES.executions.cancelled);
  expect(metrics.totals.running).toBe(FIXTURES.executions.running);
  // Rates use finished executions (completed+failed+cancelled) as denominator.
  expect(metrics.totals.finishedExecutions).toBe(6);
  expect(metrics.totals.successRate).toBeCloseTo(4 / 6, 6);
  expect(metrics.totals.failureRate).toBeCloseTo(1 / 6, 6);
  // Durations of the 5 executions that actually finished: 1000, 2000, 3000, 1500, 1000
  expect(metrics.totals.averageDurationMs).toBe(1700);
  // Retries live inside executions: one execution retried three times,
  // and it is still counted as ONE execution.
  expect(metrics.totals.retriedExecutions).toBe(1);
  expect(metrics.totals.totalRetryAttempts).toBe(3);
  // Trend has one bucket per day over the default 30-day range.
  expect(metrics.trend.length).toBe(30);
});

test('task throughput derives completions from transition history, not current status', async ({ page }) => {
  const throughput = (await apiJson(page, '/api/analytics/tasks')) as {
    totals: { allTasks: number; createdInRange: number; completedInRange: number; averageCompletionDurationMs: number | null; backlogNow: number };
    limitations: string[];
  };

  expect(throughput.totals.allTasks).toBe(FIXTURES.tasks.all);
  expect(throughput.totals.createdInRange).toBe(FIXTURES.tasks.created);
  // Only two tasks have DONE transition events; the replayed completion of
  // task t2 is not double-counted.
  expect(throughput.totals.completedInRange).toBe(FIXTURES.tasks.completed);
  // First-completion durations: 5000ms and 8000ms.
  expect(throughput.totals.averageCompletionDurationMs).toBe(6500);
  expect(throughput.totals.backlogNow).toBe(FIXTURES.tasks.backlog);
  // The task that is DONE without transition events is surfaced as a limitation.
  expect(throughput.limitations.some((text) => text.includes('no recorded transition event'))).toBe(true);
});

test('agent performance attributes stages and redacts secrets in error distributions', async ({ page }) => {
  const agents = (await apiJson(page, '/api/analytics/agents')) as {
    totals: { stagesInRange: number; stagesWithoutAgentAssignment: number };
    agents: Array<{ agentId: string; stageCount: number; successCount: number; failedCount: number; successRate: number | null; averageDurationMs: number | null; errorDistribution: Array<{ error: string; count: number }> }>;
  };

  expect(agents.totals.stagesInRange).toBe(5);
  expect(agents.totals.stagesWithoutAgentAssignment).toBe(1);

  const build = agents.agents.find((agent) => agent.agentId === 'build');
  const plan = agents.agents.find((agent) => agent.agentId === 'plan');
  expect(build?.stageCount).toBe(4);
  expect(build?.successCount).toBe(2);
  expect(build?.failedCount).toBe(2);
  expect(build?.successRate).toBeCloseTo(0.5, 6);
  // build durations: 1000, 800, 600, 200
  expect(build?.averageDurationMs).toBe(650);
  expect(plan?.stageCount).toBe(1);

  // The seeded error text contains an api key; it must not leak into analytics.
  const leaked = JSON.stringify(agents).includes('sk-AbcdEfgh123456');
  expect(leaked).toBe(false);
  const redacted = build?.errorDistribution.some((entry) => entry.error.includes('[redacted]'));
  expect(redacted).toBe(true);
});

test('event explorer filters, searches, paginates with stable cursors, and redacts payloads', async ({ page }) => {
  // Explicit 7-day window so the seeded bulk fixtures (20 days back) are excluded.
  const from = encodeURIComponent(new Date(Date.now() - 7 * 86_400_000).toISOString());
  const to = encodeURIComponent(new Date().toISOString());
  const range = `from=${from}&to=${to}`;
  const all = (await apiJson(page, `/api/analytics/events?${range}`)) as {
    total: number;
    events: Array<{ sequence: number; eventType: string }>;
    nextCursor: number | null;
  };
  expect(all.total).toBe(FIXTURES.events.total);
  // Newest first.
  const sequences = all.events.map((event) => event.sequence);
  expect(sequences).toEqual([...sequences].sort((a, b) => b - a));

  const created = (await apiJson(page, `/api/analytics/events?${range}&eventType=task.created`)) as { total: number };
  expect(created.total).toBe(FIXTURES.events.taskCreated);

  const search = (await apiJson(page, `/api/analytics/events?${range}&q=task_page_7`)) as { total: number };
  expect(search.total).toBe(1);

  // LIKE wildcards in the query are escaped and treated literally.
  const wildcard = (await apiJson(page, `/api/analytics/events?${range}&q=%25`)) as { total: number };
  expect(wildcard.total).toBe(0);

  // Cursor pagination walks every event exactly once.
  const seen: number[] = [];
  let cursor: number | null = null;
  let guard = 0;
  while (guard < 10) {
    const page1 = (await apiJson(
      page,
      `/api/analytics/events?${range}&limit=5${cursor !== null ? `&cursor=${cursor}` : ''}`,
    )) as { events: Array<{ sequence: number }>; nextCursor: number | null };
    seen.push(...page1.events.map((event) => event.sequence));
    cursor = page1.nextCursor;
    guard += 1;
    if (cursor === null) break;
  }
  expect(seen.length).toBe(FIXTURES.events.total);
  expect(new Set(seen).size).toBe(FIXTURES.events.total);

  const detail = (await apiJson(page, '/api/analytics/events/evt_e2e_secret')) as { payload: { text: string } };
  expect(detail.payload.text.includes('[redacted]')).toBe(true);
  expect(detail.payload.text.includes('abc123xyz')).toBe(false);

  const malformed = (await apiJson(page, '/api/analytics/events/evt_e2e_malformed')) as { payload: { malformedPayload: boolean } };
  expect(malformed.payload.malformedPayload).toBe(true);
});

test('analytics page renders overview stats and charts from live API data', async ({ page }) => {
  await page.goto('/analytics');
  await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible();

  await expect(page.getByTestId('analytics-stat-executions')).toContainText(String(FIXTURES.executions.total));
  await expect(page.getByTestId('analytics-stat-success-rate')).toContainText('66.7%');
  await expect(page.getByTestId('analytics-stat-backlog-now')).toContainText(String(FIXTURES.tasks.backlog));

  // ECharts renders a canvas for the execution trend.
  await expect(page.locator('canvas').first()).toBeVisible();
});

test('analytics page tabs show execution details, throughput snapshot and agent table', async ({ page }) => {
  await page.goto('/analytics');
  await expect(page.getByTestId('analytics-stat-executions')).toContainText('6');

  await page.getByRole('tab', { name: 'Executions' }).click();
  await expect(page.getByTestId('analytics-stat-running')).toContainText('0');
  await expect(page.getByTestId('analytics-stat-completed')).toContainText('4');
  await expect(page.getByTestId('analytics-stat-failed')).toContainText('1');
  await expect(page.getByTestId('analytics-stat-cancelled')).toContainText('1');
  await expect(page.getByTestId('analytics-stat-executions-with-retries')).toContainText('1');
  await expect(page.getByTestId('analytics-stat-total-retry-attempts')).toContainText('3');

  await page.getByRole('tab', { name: 'Task Throughput' }).click();
  await expect(page.getByTestId('analytics-stat-tasks-all-time')).toContainText('5');
  await expect(page.getByTestId('analytics-stat-completed-in-range')).toContainText('2');
  await expect(page.getByText('no recorded transition event')).toBeVisible();

  await page.getByRole('tab', { name: 'Agents' }).click();
  const agentTable = page.getByRole('table', { name: 'Agent performance table' });
  await expect(agentTable.locator('tr', { hasText: 'build' })).toContainText('50.0%');
  await expect(page.getByTestId('analytics-stat-stages-without-agent-assignment')).toContainText('1');
});

test('range presets and custom dates re-query the backend', async ({ page }) => {
  await page.goto('/analytics');
  await expect(page.getByTestId('analytics-stat-executions')).toContainText('6');

  // Only the execution seeded six hours ago is inside the 24h window.
  const responsePromise = page.waitForResponse((response) => response.url().includes('/api/analytics/executions'));
  await page.getByRole('button', { name: 'Last 24h' }).click();
  const response = await responsePromise;
  const metrics = (await response.json()) as ExecutionMetrics;
  expect(metrics.interval).toBe('hour');
  expect(metrics.totals.total).toBe(1);
  await expect(page.getByTestId('analytics-stat-executions')).toContainText('1');

  // A custom window that predates every fixture shows the empty state.
  const today = new Date();
  const from = new Date(today.getTime() - 15 * 86_400_000).toISOString().slice(0, 10);
  const to = new Date(today.getTime() - 11 * 86_400_000).toISOString().slice(0, 10);
  await page.fill('input[aria-label="Custom range start date (UTC)"]', from);
  await page.fill('input[aria-label="Custom range end date (UTC)"]', to);
  const emptyResponsePromise = page.waitForResponse((response) => response.url().includes('/api/analytics/executions'));
  await page.getByRole('button', { name: 'Apply' }).click();
  const emptyResponse = await emptyResponsePromise;
  const emptyMetrics = (await emptyResponse.json()) as ExecutionMetrics;
  expect(emptyMetrics.totals.total).toBe(0);
  await expect(page.getByText('No executions recorded in this range.')).toBeVisible();
});

test('event explorer UI filters, paginates and shows redacted details', async ({ page }) => {
  await page.goto('/events');
  await expect(page.getByRole('heading', { name: 'Event Log Explorer' })).toBeVisible();

  // Conventional pagination: the default page shows 10 of the 12 recent events.
  await expect(page.getByTestId('event-item')).toHaveCount(DEFAULT_PAGE_SIZE);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u201310 of ${FIXTURES.events.total} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeEnabled();
  await expect(page.getByText('Load more events')).toHaveCount(0);

  const firstPageSequences = await visibleSequences(page);
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(2);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 11\u201312 of ${FIXTURES.events.total} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 2');
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeEnabled();
  const secondPageSequences = await visibleSequences(page);
  expect(secondPageSequences.length).toBe(2);
  expect(secondPageSequences).toEqual([...secondPageSequences].sort((a, b) => b - a));
  expect(Math.max(...secondPageSequences)).toBeLessThan(Math.min(...firstPageSequences));

  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');

  // Changing a filter reloads from page 1 and keeps the page size.
  await page.selectOption('select[aria-label="Filter by event type"]', 'task.created');
  await expect(page.getByTestId('event-item')).toHaveCount(FIXTURES.events.taskCreated);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u20135 of ${FIXTURES.events.taskCreated} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
  await expect(page).toHaveURL(/pageSize=10/);
  await expect(page).toHaveURL(/page=1/);

  await page.fill('input[aria-label="Search event payloads, types and ids"]', 'task_page_7');
  await expect(page.getByTestId('event-item')).toHaveCount(1);
  await expect(page.getByTestId('event-item').first()).toContainText('task_page_7');

  await page.fill('input[aria-label="Search event payloads, types and ids"]', '%');
  await expect(page.getByText('No events match the current filters in this date range.')).toBeVisible();
  await expect(page.getByTestId('events-range')).toHaveText('Showing 0\u20130 of 0 matching events');
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();

  // Detail dialog: the credential-shaped payload is redacted, the malformed
  // payload is surfaced instead of crashing the explorer.
  await page.selectOption('select[aria-label="Filter by event type"]', '');
  await page.fill('input[aria-label="Search event payloads, types and ids"]', '');
  await expect(page.getByTestId('event-item')).toHaveCount(DEFAULT_PAGE_SIZE);

  await page.getByRole('button', { name: 'Inspect event evt_e2e_secret' }).click();
  let payload = page.getByRole('dialog').locator('pre');
  await expect(payload).toContainText('[redacted]');
  await expect(payload).not.toContainText('abc123xyz');
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

  await page.getByRole('button', { name: 'Inspect event evt_e2e_malformed' }).click();
  payload = page.getByRole('dialog').locator('pre');
  await expect(payload).toContainText('malformedPayload');
});

test('the event explorer default range is the last 30 days', async ({ page }) => {
  const defaultRange = (await apiJson(page, '/api/analytics/events')) as {
    range: { fromMs: number; toMs: number };
    total: number;
  };
  expect(defaultRange.total).toBe(TOTAL_EVENTS);
  expect(defaultRange.range.toMs - defaultRange.range.fromMs).toBe(30 * 86_400_000);
});

test('execution trend buckets add up to the reported totals', async ({ page }) => {
  const metrics = (await apiJson(page, '/api/analytics/executions')) as ExecutionMetrics;
  const trendTotal = metrics.trend.reduce((sum, point) => sum + point.executions, 0);
  const trendCompleted = metrics.trend.reduce((sum, point) => sum + point.completed, 0);
  expect(trendTotal).toBe(metrics.totals.total);
  expect(trendCompleted).toBe(metrics.totals.completed);
  // Every bucket in the range is emitted, so the chart has a stable time axis.
  expect(metrics.trend.length).toBe(30);
});

test('agent activity series is consistent with the per-agent totals', async ({ page }) => {
  const agents = (await apiJson(page, '/api/analytics/agents?interval=day')) as {
    interval: string;
    agents: Array<{
      agentId: string;
      stageCount: number;
      successCount: number;
      failedCount: number;
      pendingCount: number;
      activity: Array<{ stages: number; successes: number; failures: number; pending: number }>;
    }>;
  };

  for (const agent of agents.agents) {
    const stages = agent.activity.reduce((sum, point) => sum + point.stages, 0);
    const successes = agent.activity.reduce((sum, point) => sum + point.successes, 0);
    const failures = agent.activity.reduce((sum, point) => sum + point.failures, 0);
    const pending = agent.activity.reduce((sum, point) => sum + point.pending, 0);
    expect(stages).toBe(agent.stageCount);
    expect(successes).toBe(agent.successCount);
    expect(failures).toBe(agent.failedCount);
    expect(pending).toBe(agent.pendingCount);
    expect(agent.activity.length).toBe(30);
  }
});

test('event explorer filters by aggregate type (task vs execution)', async ({ page }) => {
  await page.goto('/events');
  await expect(page.getByTestId('event-item')).toHaveCount(DEFAULT_PAGE_SIZE);

  await page.selectOption('select[aria-label="Filter by aggregate type (task or execution)"]', 'task');
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');

  await page.selectOption('select[aria-label="Filter by aggregate type (task or execution)"]', 'execution');
  await expect(page.getByTestId('event-item')).toHaveCount(2);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
});

test('event explorer API paginates and sorts the complete dataset', async ({ page }) => {
  const from = encodeURIComponent(new Date(Date.now() - ALL_EVENTS_FROM_DAYS * 86_400_000).toISOString());
  const to = encodeURIComponent(new Date().toISOString());
  const range = `from=${from}&to=${to}`;

  interface EventPage {
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    sort: string;
    direction: string;
    limit: number;
    nextCursor: number | null;
    events: Array<{ sequence: number; timestamp: number; eventType: string }>;
  }

  const first = (await apiJson(page, `/api/analytics/events?${range}`)) as EventPage;
  expect(first.total).toBe(TOTAL_EVENTS);
  expect(first.page).toBe(1);
  expect(first.pageSize).toBe(DEFAULT_PAGE_SIZE);
  expect(first.totalPages).toBe(Math.ceil(TOTAL_EVENTS / DEFAULT_PAGE_SIZE));
  expect(first.sort).toBe('sequence');
  expect(first.direction).toBe('desc');
  expect(first.limit).toBe(DEFAULT_PAGE_SIZE);
  expect(first.nextCursor).toBeNull();
  expect(first.events.length).toBe(DEFAULT_PAGE_SIZE);
  expect(first.events.map((event) => event.sequence)).toEqual(
    [...first.events.map((event) => event.sequence)].sort((a, b) => b - a),
  );

  const second = (await apiJson(page, `/api/analytics/events?${range}&page=2&pageSize=50`)) as EventPage;
  expect(second.page).toBe(2);
  expect(second.pageSize).toBe(50);
  expect(second.totalPages).toBe(3);
  expect(second.events.length).toBe(50);

  const largeFirst = (await apiJson(page, `/api/analytics/events?${range}&page=1&pageSize=100`)) as EventPage;
  const largeSecond = (await apiJson(page, `/api/analytics/events?${range}&page=2&pageSize=100`)) as EventPage;
  expect(largeFirst.events.length).toBe(100);
  expect(largeSecond.events.length).toBe(TOTAL_EVENTS - 100);
  expect(largeSecond.totalPages).toBe(2);

  const textFirst = (await apiJson(page, `/api/analytics/events?${range}&pageSize=100&sort=eventType&direction=asc`)) as EventPage;
  const textSecond = (await apiJson(page, `/api/analytics/events?${range}&pageSize=100&page=2&sort=eventType&direction=asc`)) as EventPage;
  const allTypes = [...textFirst.events, ...textSecond.events].map((event) => event.eventType);
  const collator = new Intl.Collator('en', { sensitivity: 'base' });
  expect(allTypes).toEqual([...allTypes].sort((a, b) => collator.compare(a, b)));
  expect(textFirst.events.every((event) => event.eventType === 'task.created')).toBe(true);
  expect(textSecond.events.at(-1)?.eventType).toBe('workflow.activity');

  const timestampFirst = (await apiJson(page, `/api/analytics/events?${range}&pageSize=100&sort=timestamp&direction=asc`)) as EventPage;
  const timestampSecond = (await apiJson(page, `/api/analytics/events?${range}&pageSize=100&page=2&sort=timestamp&direction=asc`)) as EventPage;
  const timestamps = [...timestampFirst.events, ...timestampSecond.events].map((event) => event.timestamp);
  expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b));
  // The newest timestamp is on the last page, not the first page.
  expect(timestampSecond.events.at(-1)?.timestamp).toBeGreaterThan(timestampFirst.events[0]?.timestamp ?? 0);

  for (const query of [
    'page=0',
    'page=abc',
    'pageSize=20',
    'pageSize=1000',
    'sort=payload',
    'direction=sideways',
    'limit=3&pageSize=10',
  ]) {
    const response = await page.request.get(`${FIXTURE_API}/api/analytics/events?${range}&${query}`);
    expect(response.status(), query).toBe(400);
  }
});

test('event explorer page sizes and navigation use the full result set', async ({ page }) => {
  await page.goto('/events');
  const sizeSelect = page.getByLabel('Events per page');
  await expect(sizeSelect).toHaveValue('10');
  await expect(sizeSelect.locator('option')).toHaveText(['10', '50', '100']);
  await expect(page.getByTestId('event-item')).toHaveCount(DEFAULT_PAGE_SIZE);

  // 50 rows at the default 7-day range: all 12 recent events fit on one page.
  await sizeSelect.selectOption('50');
  await expect(page.getByTestId('event-item')).toHaveCount(FIXTURES.events.total);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u201312 of ${FIXTURES.events.total} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
  await expect(page).toHaveURL(/pageSize=50/);
  await expect(page).toHaveURL(/page=1/);

  await setEventRangeToAll(page);
  await expect(page.getByTestId('event-item')).toHaveCount(50);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u201350 of ${TOTAL_EVENTS} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 3');
  await expect(sizeSelect).toHaveValue('50');

  const pageOneSequences = await visibleSequences(page);
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 51\u2013100 of ${TOTAL_EVENTS} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 3');
  await expect(sizeSelect).toHaveValue('50');
  const pageTwoSequences = await visibleSequences(page);
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(TOTAL_EVENTS - 100);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 101\u2013${TOTAL_EVENTS} of ${TOTAL_EVENTS} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 3 of 3');
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
  const pageThreeSequences = await visibleSequences(page);

  // The three pages partition every event exactly once, newest first.
  const allSequences = [...pageOneSequences, ...pageTwoSequences, ...pageThreeSequences];
  expect(allSequences.length).toBe(TOTAL_EVENTS);
  expect(new Set(allSequences).size).toBe(TOTAL_EVENTS);
  expect(allSequences).toEqual([...allSequences].sort((a, b) => b - a));

  await page.getByRole('button', { name: 'Previous page' }).click();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 3');
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled();

  // 100 rows per page: two pages, the second holding the 32 oldest events.
  await sizeSelect.selectOption('100');
  await expect(page.getByTestId('event-item')).toHaveCount(100);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u2013100 of ${TOTAL_EVENTS} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(TOTAL_EVENTS - 100);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 101\u2013${TOTAL_EVENTS} of ${TOTAL_EVENTS} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 2');
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();

  // Changing page size on page 2 resets to page 1 and keeps the date filters.
  await sizeSelect.selectOption('10');
  await expect(page.getByTestId('event-item')).toHaveCount(DEFAULT_PAGE_SIZE);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(
    `Page 1 of ${Math.ceil(TOTAL_EVENTS / DEFAULT_PAGE_SIZE)}`,
  );
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u201310 of ${TOTAL_EVENTS} matching events`,
  );
  await expect(page).toHaveURL(/pageSize=10/);
  await expect(page).toHaveURL(/page=1/);
});

test('event explorer sorts text, numeric, and date columns across page boundaries', async ({ page }) => {
  await page.goto('/events');
  await setEventRangeToAll(page);
  await page.getByLabel('Events per page').selectOption('100');
  await expect(page.getByTestId('event-item')).toHaveCount(100);

  const sequenceHeader = page.getByTestId('sort-header-sequence');
  await expect(sequenceHeader).toHaveAttribute('aria-sort', 'descending');
  await expect(page.getByTestId('sort-indicator-sequence')).toBeVisible();
  await expect(page.getByTestId('sort-header-timestamp')).toHaveAttribute('aria-sort', 'none');

  // Numeric sort: sequence ascending walks 1..100 then 101..132.
  await page.getByRole('button', { name: 'Sort by Sequence' }).click();
  await expect(sequenceHeader).toHaveAttribute('aria-sort', 'ascending');
  await expect(page.getByTestId('sort-indicator-sequence')).toBeVisible();
  await expect(page).toHaveURL(/sort=sequence/);
  await expect(page).toHaveURL(/direction=asc/);
  await expect(page).toHaveURL(/page=1/);
  const ascendingSequencePageOne = await visibleSequences(page);
  expect(ascendingSequencePageOne.length).toBe(100);
  expect(ascendingSequencePageOne).toEqual([...ascendingSequencePageOne].sort((a, b) => a - b));
  expect(new Set(ascendingSequencePageOne).size).toBe(100);
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(TOTAL_EVENTS - 100);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 2');
  const ascendingSequencePageTwo = await visibleSequences(page);
  expect(ascendingSequencePageTwo.length).toBe(TOTAL_EVENTS - 100);
  expect(ascendingSequencePageTwo).toEqual([...ascendingSequencePageTwo].sort((a, b) => a - b));
  expect(ascendingSequencePageTwo[0]).toBeGreaterThan(ascendingSequencePageOne.at(-1) ?? 0);
  expect(new Set([...ascendingSequencePageOne, ...ascendingSequencePageTwo]).size).toBe(TOTAL_EVENTS);

  // Date sort: changing columns while on page 2 resets to page 1 and starts
  // ascending, with the oldest bulk fixtures first.
  await page.getByRole('button', { name: 'Sort by Timestamp' }).click();
  await expect(sequenceHeader).toHaveAttribute('aria-sort', 'none');
  await expect(page.getByTestId('sort-header-timestamp')).toHaveAttribute('aria-sort', 'ascending');
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');
  await expect(page).toHaveURL(/sort=timestamp/);
  await expect(page).toHaveURL(/direction=asc/);
  const ascendingPageOne = await visibleTimestamps(page);
  expect(ascendingPageOne).toEqual([...ascendingPageOne].sort((a, b) => a - b));
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(TOTAL_EVENTS - 100);
  const ascendingPageTwo = await visibleTimestamps(page);
  expect(ascendingPageTwo).toEqual([...ascendingPageTwo].sort((a, b) => a - b));
  expect(ascendingPageTwo.at(-1)).toBeGreaterThan(ascendingPageOne[0] ?? 0);

  // Reversing the active date column sorts newest-first across both pages.
  await page.getByRole('button', { name: 'Sort by Timestamp' }).click();
  await expect(page.getByTestId('sort-header-timestamp')).toHaveAttribute('aria-sort', 'descending');
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');
  const descendingPageOne = await visibleTimestamps(page);
  expect(descendingPageOne).toEqual([...descendingPageOne].sort((a, b) => b - a));
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(TOTAL_EVENTS - 100);
  expect((await visibleTimestamps(page)).at(0)).toBeLessThanOrEqual(descendingPageOne.at(-1) ?? 0);

  // Text sort: locale-aware ascending order spans the page boundary.
  await page.getByRole('button', { name: 'Sort by Event type' }).click();
  await expect(page.getByTestId('sort-header-eventType')).toHaveAttribute('aria-sort', 'ascending');
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');
  const textPageOne = await visibleEventTypes(page);
  expect(textPageOne.every((type) => type === 'task.created')).toBe(true);
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(TOTAL_EVENTS - 100);
  const textPageTwo = await visibleEventTypes(page);
  const allTypes = [...textPageOne, ...textPageTwo];
  const collator = new Intl.Collator('en', { sensitivity: 'base' });
  expect(allTypes).toEqual([...allTypes].sort((a, b) => collator.compare(a, b)));
  expect(textPageTwo.at(-1)).toBe('workflow.activity');

  // Clicking the active text column reverses to descending and resets to page 1.
  await page.getByRole('button', { name: 'Sort by Event type' }).click();
  await expect(page.getByTestId('sort-header-eventType')).toHaveAttribute('aria-sort', 'descending');
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');
  const descendingTypes = await visibleEventTypes(page);
  expect(descendingTypes.slice(0, 2)).toEqual(['workflow.activity', 'workflow.activity']);
  expect(descendingTypes).toEqual([...descendingTypes].sort((a, b) => collator.compare(b, a)));
  await expect(page).toHaveURL(/sort=eventType/);
  await expect(page).toHaveURL(/direction=desc/);
  await expect(page).toHaveURL(/page=1/);
});

test('event explorer shows loading, empty and error states and recovers', async ({ page }) => {
  // Loading state: delay responses so the placeholder is observable.
  const slowHandler = async (route: import('@playwright/test').Route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue({ url: fixtureUrl(route.request().url()) });
  };
  await page.route('**/api/analytics/**', slowHandler);
  await page.goto('/events');
  await expect(page.getByText('Loading event log…')).toBeVisible();
  await expect(page.getByTestId('event-item').first()).toBeVisible();
  await page.unroute('**/api/analytics/**', slowHandler);

  // Empty state: a window that predates every fixture.
  await page.fill('input[aria-label="Event range start date (UTC)"]', dateDaysAgo(45));
  await page.fill('input[aria-label="Event range end date (UTC)"]', dateDaysAgo(40));
  await expect(page.getByText('No events match the current filters in this date range.')).toBeVisible();
  await expect(page.getByTestId('events-range')).toHaveText('Showing 0\u20130 of 0 matching events');
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();

  // Error state: the analytics API is unreachable, and Retry recovers.
  const errorHandler = (route: import('@playwright/test').Route) =>
    route.fulfill({
      status: 500,
      json: { statusCode: 500, error: 'Internal Server Error', message: 'events unavailable' },
    });
  await page.route('**/api/analytics/**', errorHandler);
  await page.goto('/events');
  await expect(page.getByText('events unavailable')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');

  await page.unroute('**/api/analytics/**', errorHandler);
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(DEFAULT_PAGE_SIZE);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');
});

test('event explorer table remains usable in both themes', async ({ page }) => {
  await page.goto('/events');
  await expect(page.getByTestId('events-table')).toBeVisible();
  await expect(page.getByTestId('event-item')).toHaveCount(DEFAULT_PAGE_SIZE);

  const checkTheme = async (theme: 'dark' | 'light') => {
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
    await expect(page.getByRole('heading', { name: 'Event Log Explorer' })).toBeVisible();
    await expect(page.getByTestId('event-item').first()).toBeVisible();
    await expect(page.getByTestId('events-table')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sort by Sequence' })).toBeVisible();
    await expect(page.getByLabel('Events per page')).toBeVisible();
    expect((await visibleSequences(page)).length).toBe(DEFAULT_PAGE_SIZE);
  };

  await checkTheme(
    (await page.locator('html').evaluate((el) => (el.classList.contains('dark') ? 'dark' : 'light'))) as
      | 'dark'
      | 'light',
  );

  await page.getByRole('button', { name: 'Theme settings' }).click();
  await page.getByRole('button', { name: 'Light' }).click();
  await checkTheme('light');

  await page.getByRole('button', { name: 'Theme settings' }).click();
  await page.getByRole('button', { name: 'Dark' }).click();
  await checkTheme('dark');
});

test('analytics charts and headings stay legible in both themes', async ({ page }) => {
  await page.goto('/analytics');
  await expect(page.getByTestId('analytics-execution-chart')).toBeVisible();

  const checkTheme = async (theme: 'dark' | 'light') => {
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
    // The global CSS transition animates colours; measure after it settles so
    // the computed style reflects the final theme values.
    await page.waitForTimeout(2000);
    const heading = page.getByRole('heading', { name: 'Analytics' });
    await expect(heading).toBeVisible();
    const headingRatio = await contrastRatio(heading);
    expect(
      headingRatio,
      `Analytics heading in ${theme} theme has contrast ${headingRatio.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(3);

    const value = page.getByTestId('analytics-stat-executions').locator('div').nth(1);
    const valueRatio = await contrastRatio(value);
    expect(
      valueRatio,
      `Analytics stat value in ${theme} theme has contrast ${valueRatio.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(4.5);
    await expect(page.locator('canvas').first()).toBeVisible();
  };

  await checkTheme((await page.locator('html').evaluate((el) => el.classList.contains('dark') ? 'dark' : 'light')));

  await page.getByRole('button', { name: 'Theme settings' }).click();
  await page.getByRole('button', { name: 'Light' }).click();
  await checkTheme('light');

  await page.getByRole('button', { name: 'Theme settings' }).click();
  await page.getByRole('button', { name: 'Dark' }).click();
  await checkTheme('dark');
});

test('analytics page renders loading, empty and error states', async ({ page }) => {
  // Loading state: delay the analytics responses so the placeholder is observable.
  await page.route('**/api/analytics/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue({ url: fixtureUrl(route.request().url()) });
  });
  await page.goto('/analytics');
  await expect(page.getByText('Loading analytics…')).toBeVisible();
  await expect(page.getByTestId('analytics-execution-chart')).toBeVisible();

  // Empty state: a range that predates every fixture.
  await page.goto('/analytics');
  const from = new Date(Date.now() - 25 * 86_400_000).toISOString().slice(0, 10);
  const to = new Date(Date.now() - 22 * 86_400_000).toISOString().slice(0, 10);
  await page.fill('input[aria-label="Custom range start date (UTC)"]', from);
  await page.fill('input[aria-label="Custom range end date (UTC)"]', to);
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('No executions recorded in this range.')).toBeVisible();

  // Error state: the analytics API is unreachable.
  await page.route('**/api/analytics/**', (route) =>
    route.fulfill({ status: 500, json: { statusCode: 500, error: 'Internal Server Error', message: 'analytics unavailable' } }),
  );
  await page.goto('/analytics');
  await expect(page.getByText('Executions: analytics unavailable')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' }).first()).toBeVisible();
});

test('analytics layout and controls remain usable on every viewport', async ({ page }) => {
  await page.goto('/analytics');
  await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible();
  await expect(page.getByTestId('analytics-stat-executions')).toBeVisible();
  const tabs = page.getByRole('tab');
  await expect(tabs.first()).toBeVisible();
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await tabs.first().focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Executions' })).toHaveAttribute('aria-selected', 'true');

  await page.goto('/events');
  await expect(page.getByRole('heading', { name: 'Event Log Explorer' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Filter by event type' })).toBeVisible();
  await expect(page.getByTestId('events-table')).toBeVisible();
  await expect(page.getByTestId('event-item')).toHaveCount(DEFAULT_PAGE_SIZE);
  await expect(page.getByTestId('events-page-indicator')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeVisible();
  await expect(page.getByLabel('Events per page')).toBeVisible();
});

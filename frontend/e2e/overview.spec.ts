import { test, expect } from '@playwright/test';

/**
 * Phase 2F Overview E2E.
 *
 * The page is verified against the real backend instance started by
 * e2e/phase2f-fixture-server.ts (port 3103, database .phase2f-e2e.db), so every
 * asserted number comes from persisted rows written by scripts/seed-phase2f-e2e.ts.
 *
 * Fixture facts the assertions rely on (relative to the fixture seed time):
 *   - 41 tasks: DISCOVERED 2, BACKLOG 18, READY 4, IN_PROGRESS 3, REVIEW 2,
 *     VERIFYING 1, BLOCKED 3, FAILED 2, DONE 6
 *   - 39 tasks created inside the last 7 days, 2 created 13 days ago
 *   - 4 completion events inside the window (2h, 3h, 4h, 5h → average 3h 30m),
 *     1 completion 12 days ago, and 1 DONE task with no completion event
 *   - 6 workflow executions: 5 started inside the window (3 completed, 1 failed,
 *     1 running), 1 started 10 days ago
 *   - 3 discovery runs: 1 completed (420000 ms), 1 running, 1 failed (180000 ms)
 */

const FIXTURE_API = 'http://127.0.0.1:3103';
const DAY = 86_400_000;

function fixtureUrl(requestUrl: string): string {
  const url = new URL(requestUrl);
  return `${FIXTURE_API}${url.pathname}${url.search}`;
}

async function useFixtureApi(page: import('@playwright/test').Page): Promise<void> {
  await page.route('http://localhost:5173/api/**', (route) => route.continue({ url: fixtureUrl(route.request().url()) }));
}

async function openOverview(page: import('@playwright/test').Page): Promise<void> {
  await useFixtureApi(page);
  await page.goto('/overview');
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect(page.getByTestId('overview-stats')).toBeVisible({ timeout: 20_000 });
}

async function apiJson(page: import('@playwright/test').Page, path: string): Promise<unknown> {
  const response = await page.request.get(`${FIXTURE_API}${path}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

test.describe.serial('Overview metric consistency', () => {
  test('state counts come from the persisted snapshot and add up to the total', async ({ page }) => {
    // Capture the exact snapshot the page is served so the assertions compare
    // the rendered numbers with the same response the page used, rather than a
    // second read of a database other suites may be mutating in parallel.
    let servedSnapshot: {
      totals: { allTasks: number; currentStatusSnapshot: Record<string, number> };
    } | null = null;
    await useFixtureApi(page);
    // Registered after the generic fixture route so it takes precedence.
    await page.route('http://localhost:5173/api/analytics/tasks*', async (route) => {
      try {
        const response = await fetch(fixtureUrl(route.request().url()));
        const body = await response.text();
        servedSnapshot = JSON.parse(body);
        await route.fulfill({ status: response.status, body });
      } catch {
        await route.continue({ url: fixtureUrl(route.request().url()) });
      }
    });

    await page.goto('/overview');
    await expect(page.getByTestId('overview-stats')).toBeVisible({ timeout: 20_000 });
    // The snapshot must actually have been served before the assertions run.
    await expect(page.getByTestId('overview-stat-total-tasks')).not.toContainText('—');

    expect(servedSnapshot).not.toBeNull();
    const snapshot = servedSnapshot!.totals.currentStatusSnapshot;
    const expected = {
      backlog: (snapshot.DISCOVERED ?? 0) + (snapshot.BACKLOG ?? 0) + (snapshot.READY ?? 0),
      progress: (snapshot.IN_PROGRESS ?? 0) + (snapshot.REVIEW ?? 0) + (snapshot.VERIFYING ?? 0),
      blocked: snapshot.BLOCKED ?? 0,
      failed: snapshot.FAILED ?? 0,
      completed: snapshot.DONE ?? 0,
    };

    const stats = page.getByTestId('overview-stats');
    await expect(stats.getByTestId('overview-stat-total-tasks')).toContainText(String(servedSnapshot!.totals.allTasks));
    await expect(stats.getByTestId('overview-stat-in-backlog')).toContainText(String(expected.backlog));
    await expect(stats.getByTestId('overview-stat-in-progress')).toContainText(String(expected.progress));
    await expect(stats.getByTestId('overview-stat-blocked')).toContainText(String(expected.blocked));
    await expect(stats.getByTestId('overview-stat-failed')).toContainText(String(expected.failed));
    await expect(stats.getByTestId('overview-stat-completed')).toContainText(String(expected.completed));

    const breakdown = page.getByTestId('overview-state-breakdown');
    for (const [state, testId] of [
      ['DISCOVERED', 'discovered'],
      ['BACKLOG', 'backlog'],
      ['READY', 'ready'],
      ['IN_PROGRESS', 'in-progress'],
      ['REVIEW', 'review'],
      ['VERIFYING', 'verifying'],
      ['BLOCKED', 'blocked'],
      ['FAILED', 'failed'],
      ['DONE', 'done'],
    ]) {
      await expect(breakdown.getByTestId(`overview-state-${testId}`)).toContainText(String(snapshot[state] ?? 0));
    }

    // The six summary cards partition the nine states, so they must reproduce the
    // total exactly instead of counting the rows of a page-limited task list.
    const sum = expected.backlog + expected.progress + expected.blocked + expected.failed + expected.completed;
    await expect(breakdown).toContainText(`States add up to ${sum} of ${servedSnapshot!.totals.allTasks} tasks`);
    expect(sum).toBe(servedSnapshot!.totals.allTasks);
  });

  test('execution counts are window-scoped while task totals are all-time', async ({ page }) => {
    await openOverview(page);

    const executions = page.getByTestId('overview-executions');
    await expect(executions.getByTestId('overview-exec-total')).toContainText('5');
    await expect(executions.getByTestId('overview-exec-running')).toContainText('1');
    await expect(executions.getByTestId('overview-exec-completed')).toContainText('3');
    await expect(executions.getByTestId('overview-exec-failed')).toContainText('1');
    await expect(executions.getByTestId('overview-exec-cancelled')).toContainText('0');

    // The same endpoint with a 30-day window reports the 6th, older execution.
    const wide = (await apiJson(page, `/api/analytics/executions?from=${new Date(Date.now() - 30 * DAY).toISOString()}&to=${new Date().toISOString()}`)) as {
      totals: { total: number };
    };
    expect(wide.totals.total).toBe(6);
    await expect(executions.getByTestId('overview-exec-total')).not.toContainText('6');
  });

  test('success rate is computed over finished runs only', async ({ page }) => {
    await openOverview(page);

    const executions = page.getByTestId('overview-executions');
    // 3 completed out of 4 finished runs, not out of the 5 started in the window.
    await expect(executions.getByTestId('overview-exec-success-rate')).toContainText('75%');
    await expect(executions).toContainText('4 finished of 5');
    await expect(executions.getByTestId('overview-exec-avg-duration')).toContainText('1m 15s');
  });

  test('throughput figures use the same 7-day window as the execution card', async ({ page }) => {
    await openOverview(page);

    const throughput = page.getByTestId('overview-throughput');
    await expect(throughput.getByTestId('overview-created-in-window')).toContainText('39');
    await expect(throughput.getByTestId('overview-completed-in-window')).toContainText('4');
    await expect(throughput.getByTestId('overview-avg-completion')).toContainText('3h 30m');
    await expect(throughput.getByTestId('overview-open-tasks')).toContainText('35');
    await expect(throughput.getByTestId('overview-limitations')).toContainText('no recorded transition event');
  });

  test('the newest task is listed first even though the API orders by priority', async ({ page }) => {
    await openOverview(page);

    const rows = page.getByTestId('overview-recent-tasks').locator('[data-testid="overview-recent-task"]');
    await expect(rows).toHaveCount(5);
    await expect(rows.first()).toContainText('Phase 2F task 40');
  });

  test('Overview and Backlog report the same task set', async ({ page }) => {
    await useFixtureApi(page);

    await page.goto('/overview');
    await expect(page.getByTestId('overview-stat-total-tasks')).toContainText('41');

    await page.goto('/backlog');
    // The board covers the active tasks and the completed history covers the rest,
    // so the two together are the same set Overview counts.
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(35, { timeout: 10_000 });
    await expect(page.getByTestId('completed-total')).toContainText('6 completed tasks');
  });

  test('discovery run durations are derived from the recorded start and end', async ({ page }) => {
    await openOverview(page);

    const runs = page.getByTestId('overview-discovery-runs');
    await expect(runs).toContainText('7m 0s');
    await expect(runs).toContainText('3m 0s');
    await expect(runs).toContainText('in progress');
    await expect(runs.getByText('0s', { exact: true })).toHaveCount(0);
    await expect(runs).toContainText('4/4 areas');
  });

  test('system health shows the values the health endpoint actually returns', async ({ page }) => {
    await openOverview(page);

    const health = page.getByTestId('overview-health');
    await expect(health).toContainText('Connected');
    // Every migration is applied by the fixture server. Migration 12 (notification
    // read state) is the current highest version, so the health endpoint reports 12.
    await expect(health).toContainText('12');
    await expect(health).not.toContainText('N/A');
  });

  test('a reachable health endpoint with a disconnected database reads as System Degraded', async ({ page }) => {
    await useFixtureApi(page);
    // The server is answering, so the card has a value to report. The headline
    // must reflect that value instead of defaulting to "operational".
    await page.route('http://localhost:5173/api/health', (route) =>
      route.fulfill({
        status: 200,
        json: { status: 'ok', timestamp: Date.now(), database: false, migrationsApplied: 12 },
      }),
    );

    await page.goto('/overview');
    const health = page.getByTestId('overview-health');
    await expect(health.getByRole('heading', { name: 'System Degraded' })).toBeVisible();
    await expect(health.getByText('Disconnected', { exact: true })).toBeVisible();
  });

  test('a connected database reads as All Systems Operational', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');
    const health = page.getByTestId('overview-health');
    await expect(health.getByRole('heading', { name: 'All Systems Operational' })).toBeVisible();
    await expect(health.getByText('Connected', { exact: true })).toBeVisible();
  });

  test('an unreachable health endpoint reads as System health unavailable', async ({ page }) => {
    await useFixtureApi(page);
    await page.route('http://localhost:5173/api/health', (route) =>
      route.fulfill({ status: 503, json: { statusCode: 503, error: 'Service Unavailable', message: 'health check failed' } }),
    );

    await page.goto('/overview');
    const health = page.getByTestId('overview-health');
    await expect(health.getByRole('heading', { name: 'System health unavailable' })).toBeVisible();
    await expect(health.getByText('The health endpoint could not be reached', { exact: false })).toBeVisible();
  });
});

test.describe.serial('Overview failure and refresh behaviour', () => {
  test('a failed source is reported instead of being displayed as zero', async ({ page }) => {
    await useFixtureApi(page);
    await page.route('http://localhost:5173/api/analytics/tasks*', (route) =>
      route.fulfill({
        status: 500,
        json: { statusCode: 500, error: 'Internal Server Error', message: 'Analytics unavailable' },
      }),
    );

    await page.goto('/overview');
    await expect(page.getByTestId('overview-partial')).toContainText('Task counts unavailable');

    // Values that could not be loaded are rendered as "—", never as 0.
    await expect(page.getByTestId('overview-stat-total-tasks')).toContainText('—');
    await expect(page.getByTestId('overview-stat-in-backlog')).toContainText('—');
    await expect(page.getByTestId('overview-throughput')).toContainText('Throughput metrics are unavailable');

    // Sources that did respond keep their real values.
    await expect(page.getByTestId('overview-executions')).toContainText('75%');
    await expect(page.getByTestId('overview-discovery-runs')).toContainText('7m 0s');
  });

  test('retry recovers a transient failure', async ({ page }) => {
    await useFixtureApi(page);
    // Every request issued before the Retry button is clicked is forced to fail.
    // Counting attempts instead would tie the test to how many requests the first
    // render makes: the dev server mounts the page twice under StrictMode, the
    // production bundle mounts it once. Gating on the click keeps the same
    // behaviour in both, and the request triggered by Retry reaches the fixture.
    let retryClicked = false;
    await page.route('http://localhost:5173/api/analytics/executions*', async (route) => {
      if (!retryClicked) {
        await route.fulfill({ status: 503, json: { statusCode: 503, error: 'Service Unavailable', message: 'Analytics busy' } });
        return;
      }
      await route.continue({ url: fixtureUrl(route.request().url()) });
    });

    await page.goto('/overview');
    await expect(page.getByTestId('overview-partial')).toContainText('Analytics busy');
    await expect(page.getByTestId('overview-executions')).toContainText('could not be loaded');

    retryClicked = true;
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('overview-exec-total')).toContainText('5');
    await expect(page.getByTestId('overview-partial')).toHaveCount(0);
  });

  test('empty datasets render empty states with real zeros', async ({ page }) => {
    await useFixtureApi(page);
    await page.route('http://localhost:5173/api/tasks*', (route) =>
      route.fulfill({ status: 200, json: { items: [], total: 0, limit: 1000, offset: 0 } }),
    );
    await page.route('http://localhost:5173/api/analytics/tasks*', (route) =>
      route.fulfill({
        status: 200,
        json: {
          range: { from: '', to: '', fromMs: 0, toMs: 0 },
          interval: 'day',
          totals: {
            allTasks: 0,
            createdInRange: 0,
            completedInRange: 0,
            averageCompletionDurationMs: null,
            currentStatusSnapshot: {},
            backlogNow: 0,
          },
          trend: [],
          limitations: [],
        },
      }),
    );
    await page.route('http://localhost:5173/api/analytics/executions*', (route) =>
      route.fulfill({
        status: 200,
        json: {
          range: { from: '', to: '', fromMs: 0, toMs: 0 },
          interval: 'day',
          totals: {
            total: 0,
            running: 0,
            completed: 0,
            failed: 0,
            cancelled: 0,
            successRate: null,
            failureRate: null,
            averageDurationMs: null,
            finishedExecutions: 0,
            retriedExecutions: 0,
            totalRetryAttempts: 0,
          },
          trend: [],
        },
      }),
    );
    await page.route('http://localhost:5173/api/executions', (route) => route.fulfill({ status: 200, json: [] }));

    await page.goto('/overview');

    await expect(page.getByTestId('overview-stat-total-tasks')).toContainText('0');
    await expect(page.getByTestId('overview-stat-in-backlog')).toContainText('0');
    await expect(page.getByTestId('overview-recent-tasks')).toContainText('No tasks yet');
    await expect(page.getByTestId('overview-executions')).toContainText('No executions in this window');
    await expect(page.getByTestId('overview-discovery-runs')).toContainText('No discovery runs recorded');
    // Nulls are rendered as "—", so an empty store cannot look like a measured
    // zero-duration average.
    await expect(page.getByTestId('overview-avg-completion')).toContainText('—');
    // The state breakdown has no rows, so it reports the total rather than inventing
    // per-state zeros.
    await expect(page.getByTestId('overview-state-breakdown')).toContainText('States add up to 0 of 0 tasks');
  });

  test('loading skeletons are shown before the first snapshot arrives', async ({ page }) => {
    await useFixtureApi(page);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.route('http://localhost:5173/api/analytics/**', async (route) => {
      await gate;
      await route.continue({ url: `${FIXTURE_API}${new URL(route.request().url()).pathname}${new URL(route.request().url()).search}` });
    });

    await page.goto('/overview');
    await expect(page.locator('.animate-pulse').first()).toBeVisible();
    await expect(page.getByTestId('overview-stat-total-tasks')).toContainText('—');

    release();
    await expect(page.getByTestId('overview-stat-total-tasks')).toContainText('41');
    await expect(page.locator('.animate-pulse')).toHaveCount(0);
  });

  test('refresh re-reads every source instead of showing stale values', async ({ page }) => {
    await useFixtureApi(page);

    let refreshClicked = false;
    await page.route('http://localhost:5173/api/analytics/tasks*', async (route) => {
      // The initial load reads the real fixture; the refresh triggered by the
      // Refresh button returns an updated snapshot. Gating on the click instead
      // of on a request count keeps the test independent of how many requests the
      // first render issues (two under StrictMode in development, one in the
      // production bundle).
      if (!refreshClicked) {
        await route.continue({ url: fixtureUrl(route.request().url()) });
        return;
      }
      // The refresh reports a task completed in the meantime, so the snapshot and
      // the window counters must change together.
      await route.fulfill({
        status: 200,
        json: {
          range: { from: '', to: '', fromMs: 0, toMs: 0 },
          interval: 'day',
          totals: {
            allTasks: 41,
            createdInRange: 39,
            completedInRange: 5,
            averageCompletionDurationMs: 12_600_000,
            currentStatusSnapshot: {
              DISCOVERED: 2,
              BACKLOG: 17,
              READY: 4,
              IN_PROGRESS: 3,
              REVIEW: 2,
              VERIFYING: 1,
              BLOCKED: 3,
              FAILED: 2,
              DONE: 7,
            },
            backlogNow: 34,
          },
          trend: [],
          limitations: [],
        },
      });
    });

    await page.goto('/overview');
    await expect(page.getByTestId('overview-stat-completed')).toContainText('6');

    refreshClicked = true;
    await page.getByRole('button', { name: 'Refresh overview data' }).click();
    await expect(page.getByTestId('overview-stat-completed')).toContainText('7');
    await expect(page.getByTestId('overview-completed-in-window')).toContainText('5');
    await expect(page.getByTestId('overview-state-done')).toContainText('7');
    await expect(page.getByTestId('overview-state-backlog')).toContainText('17');
  });
});

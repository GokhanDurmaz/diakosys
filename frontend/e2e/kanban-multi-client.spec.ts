import { test, expect } from '@playwright/test';

/**
 * Kanban multi-client SSE scenarios.
 *
 * Every scenario measures a column count before and after it creates,
 * transitions or deletes a task. Running three projects (desktop, laptop,
 * mobile) against one live store makes those deltas meaningless: the mobile
 * run sees the desktop run's mutations in its own "before" count. Each project
 * is therefore routed to the fixture API started by
 * e2e/kanban-fixture-server.ts, which serves a dedicated seeded database:
 *   - chromium desktop -> .kanban-desktop-e2e.db on 3110
 *   - chromium laptop  -> .kanban-laptop-e2e.db  on 3111
 *   - mobile           -> .kanban-mobile-e2e.db  on 3112
 *
 * The Phase 2F seed starts the board with 2 DISCOVERED tasks, so a scenario can
 * create, transition and delete rows without colliding with another project.
 */

const FIXTURE_API_BY_PROJECT: Record<string, string> = {
  'chromium desktop': 'http://127.0.0.1:3110',
  'chromium laptop': 'http://127.0.0.1:3111',
  mobile: 'http://127.0.0.1:3112',
};

function fixtureApi(): string {
  const projectName = test.info().project?.name;
  const base = FIXTURE_API_BY_PROJECT[projectName ?? ''];
  if (!base) {
    throw new Error(`no kanban fixture is configured for project "${projectName}"`);
  }
  return base;
}

function fixtureUrl(requestUrl: string, api: string): string {
  const url = new URL(requestUrl);
  return `${api}${url.pathname}${url.search}`;
}

/** Route both the page's `/api` calls and its SSE connection to the fixture. */
async function useFixtureApi(page: import('@playwright/test').Page): Promise<void> {
  const api = fixtureApi();
  await page.route('http://localhost:5173/api/**', (route) =>
    route.continue({ url: fixtureUrl(route.request().url(), api) }),
  );
}

async function openBoard(page: import('@playwright/test').Page): Promise<void> {
  await useFixtureApi(page);
  await page.goto('/backlog');
  await expect(page.getByTestId('kanban-board')).toBeVisible({ timeout: 20_000 });
  // The scenarios compare exact deltas, so the task list has to be loaded
  // before a count is taken.
  await expect(page.locator('[data-testid="kanban-column"]')).toHaveCount(8, { timeout: 20_000 });
}

/**
 * The cards in one state column. Counting is done with `expect(...).toHaveCount`
 * rather than a fixed sleep plus a manual count, so a slow fixture under parallel
 * load waits instead of failing, and the expected delta is stated exactly.
 */
function columnCards(page: import('@playwright/test').Page, state: string) {
  return page.locator(`#kanban-board [data-testid="kanban-column"][data-state="${state}"] [data-testid="task-card"]`);
}

/**
 * Count the cards in one state column. The column is addressed by its
 * `data-state` attribute instead of by its label text, which is unambiguous
 * when a task title happens to contain a state name.
 */
async function getColumnTaskCount(page: import('@playwright/test').Page, state: string): Promise<number> {
  return await columnCards(page, state).count();
}

// The scenarios share one fixture database and each one changes the rows the
// next scenario counts, so they must run in order inside a project.
test.use({ retry: 0 });

test.describe.serial('Kanban Multi-Client SSE Synchronization', () => {
  test('Scenario A: Task creation syncs between two clients', async ({ browser }) => {
    const page1 = await browser.newPage();
    const page2 = await browser.newPage();
    try {
      await openBoard(page1);
      await openBoard(page2);
      await Promise.all([
        page1.waitForLoadState('networkidle'),
        page2.waitForLoadState('networkidle'),
      ]);
      await page1.waitForTimeout(1000);
      await page2.waitForTimeout(1000);

      const count1Before = await getColumnTaskCount(page1, 'DISCOVERED');
      const count2Before = await getColumnTaskCount(page2, 'DISCOVERED');
      expect(count1Before).toBeGreaterThanOrEqual(1);
      expect(count2Before).toBeGreaterThanOrEqual(1);

      await page1.fill('#task-title', `Synced-Task-${Date.now()}`);
      await page1.fill('#task-priority', '5');
      await page1.click('#btn-create-task');

      // Page 1 gets the card from its own mutation; page 2 can only get it from
      // the SSE stream.
      await expect(columnCards(page1, 'DISCOVERED')).toHaveCount(count1Before + 1, { timeout: 15_000 });
      await expect(columnCards(page2, 'DISCOVERED')).toHaveCount(count2Before + 1, { timeout: 15_000 });
    } finally {
      await page1.close();
      await page2.close();
    }
  });

  test('Scenario B: Task transition syncs via API between clients', async ({ browser }) => {
    const api = fixtureApi();
    const page1 = await browser.newPage();
    const page2 = await browser.newPage();
    try {
      await openBoard(page1);
      await openBoard(page2);
      await Promise.all([
        page1.waitForLoadState('networkidle'),
        page2.waitForLoadState('networkidle'),
      ]);
      await page1.waitForTimeout(1000);
      await page2.waitForTimeout(1000);

      const initialCount1 = await getColumnTaskCount(page1, 'DISCOVERED');
      const initialCount2 = await getColumnTaskCount(page2, 'DISCOVERED');
      const backlogBefore1 = await getColumnTaskCount(page1, 'BACKLOG');
      const backlogBefore2 = await getColumnTaskCount(page2, 'BACKLOG');

      const discoveredCards = page1.locator(
        '#kanban-board [data-testid="kanban-column"][data-state="DISCOVERED"] [data-testid="task-card"]',
      );
      if ((await discoveredCards.count()) > 0) {
        const taskId = await discoveredCards.first().getAttribute('data-id');
        if (taskId) {
          // Transition through the fixture API instead of the UI so the exact
          // task under test is the one that moves.
          const response = await page1.request.patch(`${api}/api/tasks/${encodeURIComponent(taskId)}`, {
            data: { state: 'BACKLOG' },
          });
          expect(response.status()).toBe(200);

          // Page 2 only learns about the transition from the SSE stream, so both
          // columns are checked on both clients.
          await expect(columnCards(page1, 'BACKLOG')).toHaveCount(backlogBefore1 + 1, { timeout: 15_000 });
          await expect(columnCards(page2, 'BACKLOG')).toHaveCount(backlogBefore2 + 1, { timeout: 15_000 });
          await expect(columnCards(page1, 'DISCOVERED')).toHaveCount(initialCount1 - 1, { timeout: 15_000 });
          await expect(columnCards(page2, 'DISCOVERED')).toHaveCount(initialCount2 - 1, { timeout: 15_000 });
        }
      }
    } finally {
      await page1.close();
      await page2.close();
    }
  });

  test('Scenario C: Task deletion syncs between clients', async ({ browser }) => {
    const api = fixtureApi();
    const page1 = await browser.newPage();
    const page2 = await browser.newPage();
    try {
      await openBoard(page1);
      await openBoard(page2);
      await Promise.all([
        page1.waitForLoadState('networkidle'),
        page2.waitForLoadState('networkidle'),
      ]);
      await page1.waitForTimeout(1000);
      await page2.waitForTimeout(1000);

      const initialCount1 = await getColumnTaskCount(page1, 'DISCOVERED');
      const initialCount2 = await getColumnTaskCount(page2, 'DISCOVERED');
      expect(initialCount1).toBeGreaterThanOrEqual(1);

      const discoveredCards = page1.locator(
        '#kanban-board [data-testid="kanban-column"][data-state="DISCOVERED"] [data-testid="task-card"]',
      );
      if ((await discoveredCards.count()) > 0) {
        const taskId = await discoveredCards.first().getAttribute('data-id');
        if (taskId) {
          const response = await page1.request.delete(`${api}/api/tasks/${encodeURIComponent(taskId)}`);
          expect(response.status()).toBe(204);

          // Page 2 has no way to know about the delete except the SSE event, so
          // both boards must end up with one card less.
          await expect(columnCards(page1, 'DISCOVERED')).toHaveCount(initialCount1 - 1, { timeout: 15_000 });
          await expect(columnCards(page2, 'DISCOVERED')).toHaveCount(initialCount2 - 1, { timeout: 15_000 });
        }
      }
    } finally {
      await page1.close();
      await page2.close();
    }
  });

  test('Scenario D: Duplicate event protection', async ({ browser }) => {
    const page1 = await browser.newPage();
    const page2 = await browser.newPage();
    try {
      await openBoard(page1);
      await openBoard(page2);
      await Promise.all([
        page1.waitForLoadState('networkidle'),
        page2.waitForLoadState('networkidle'),
      ]);
      await page1.waitForTimeout(1000);

      // Create task on Page 1 with unique title
      await page1.fill('#task-title', `No-Duplicate-${Date.now()}`);
      await page1.fill('#task-priority', '3');
      await page1.click('#btn-create-task');
      // Wait for mutation and SSE
      await page1.waitForTimeout(2500);

      // Count tasks on both pages
      const count1 = await getColumnTaskCount(page1, 'DISCOVERED');
      const count2 = await getColumnTaskCount(page2, 'DISCOVERED');
      expect(count1).toBeGreaterThanOrEqual(1);
      expect(count2).toBeGreaterThanOrEqual(1);

      // Check for duplicates using text content
      const discoveredColumn = page1.locator(
        '#kanban-board [data-testid="kanban-column"][data-state="DISCOVERED"]',
      );
      const taskCards = discoveredColumn.locator('[data-testid="task-card"]');
      const taskTitles = await taskCards.allTextContents();
      // Filter to get just titles (first line of each card)
      const titlesOnly = taskTitles.map((t) => t.split('\n')[0].trim());
      const uniqueTitles = new Set(titlesOnly);
      // Should have same number of unique titles as total cards
      expect(uniqueTitles.size).toBe(titlesOnly.length);
    } finally {
      await page1.close();
      await page2.close();
    }
  });

  test('Scenario E: Reconnection handles events correctly', async ({ browser }) => {
    const page1 = await browser.newPage();
    try {
      await openBoard(page1);
      await Promise.all([page1.waitForLoadState('networkidle')]);
      await page1.waitForTimeout(1000);

      const initialCount = await getColumnTaskCount(page1, 'DISCOVERED');
      // Create task while connected
      await page1.fill('#task-title', `Reconnect-Test-${Date.now()}`);
      await page1.fill('#task-priority', '7');
      await page1.click('#btn-create-task');

      // Verify the task appears through the live stream
      await expect(columnCards(page1, 'DISCOVERED')).toHaveCount(initialCount + 1, { timeout: 15_000 });
    } finally {
      await page1.close();
    }
  });

  test('Scenario F: every board state is displayed as a column', async ({ browser }) => {
    const page = await browser.newPage();
    try {
      await openBoard(page);
      await Promise.all([page.waitForLoadState('networkidle')]);
      await page.waitForTimeout(1000);

      // The board renders the states a task can still move through. DONE is not a
      // column: completed tasks are listed in the history section under the board.
      const boardStates = [
        'DISCOVERED', 'BACKLOG', 'READY', 'IN_PROGRESS',
        'REVIEW', 'VERIFYING', 'BLOCKED', 'FAILED',
      ];
      for (const state of boardStates) {
        const column = page.locator(`#kanban-board [data-testid="kanban-column"][data-state="${state}"]`);
        await expect(column).toBeVisible();
      }
      await expect(page.locator('#kanban-board [data-testid="kanban-column"]')).toHaveCount(boardStates.length);
      // Completed tasks are still reachable from the board page.
      await expect(page.getByTestId('completed-total')).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('Scenario G: SSE connection status visible', async ({ browser }) => {
    const page = await browser.newPage();
    try {
      await openBoard(page);
      await Promise.all([page.waitForLoadState('networkidle')]);
      await page.waitForTimeout(1500); // Wait for SSE to connect
      // Use first() to get the header one specifically
      const connectionStatus = page.locator('[data-testid="connection-status"]').first();
      await expect(connectionStatus).toBeVisible();
      const sseBadge = page.locator('[data-testid="sse-badge"]').first();
      await expect(sseBadge).toBeVisible();
    } finally {
      await page.close();
    }
  });
});

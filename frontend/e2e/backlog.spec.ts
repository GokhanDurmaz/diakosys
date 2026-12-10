import { test, expect } from '@playwright/test';

/**
 * Phase 2F Backlog E2E.
 *
 * The board is verified against the fixture backend started by
 * e2e/phase2f-fixture-server.ts (port 3103, database .phase2f-e2e.db). That
 * database holds 41 tasks with one deliberately crowded column (BACKLOG = 18)
 * and seven sparse ones, which is the shape that used to break the layout:
 * the grid row grew to the height of the tallest column (2454 px measured before
 * the fix) and pushed the last status columns ~3000 px below the fold.
 */

const FIXTURE_API = 'http://127.0.0.1:3103';
const STATES = [
  'DISCOVERED',
  'BACKLOG',
  'READY',
  'IN_PROGRESS',
  'REVIEW',
  'VERIFYING',
  'BLOCKED',
  'FAILED',
  'DONE',
];

function fixtureUrl(requestUrl: string): string {
  const url = new URL(requestUrl);
  return `${FIXTURE_API}${url.pathname}${url.search}`;
}

async function useFixtureApi(page: import('@playwright/test').Page): Promise<void> {
  await page.route('http://localhost:5173/api/**', (route) => route.continue({ url: fixtureUrl(route.request().url()) }));
}

async function openBacklog(page: import('@playwright/test').Page): Promise<void> {
  await useFixtureApi(page);
  await page.goto('/backlog');
  await expect(page.getByRole('heading', { name: 'Backlog', level: 1 })).toBeVisible();
  await expect(page.locator('#kanban-board')).toBeVisible();
  // Columns are only measurable once the task list has arrived.
  await expect(page.locator('[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"]').first()).toBeVisible();
}

interface ColumnMeasurement {
  state: string;
  header: string;
  badgeCount: number;
  cards: number;
  top: number;
  bottom: number;
  height: number;
  width: number;
  headerTop: number;
  listScrollHeight: number;
  listClientHeight: number;
  overflows: boolean;
  scrollHint: boolean;
}

function measureBoard(page: import('@playwright/test').Page): Promise<{
  boardTop: number;
  boardBottom: number;
  mainScrollHeight: number;
  mainClientHeight: number;
  viewportHeight: number;
  viewportWidth: number;
  columns: ColumnMeasurement[];
}> {
  return page.evaluate(() => {
    const board = document.getElementById('kanban-board')!;
    const main = document.querySelector('main')!;
    const boardRect = board.getBoundingClientRect();

    const columns = Array.from(board.querySelectorAll('[data-testid="kanban-column"]')).map((column) => {
      const list = column.querySelector('.kanban-column__list')!;
      const header = column.querySelector('h3')!;
      const badge = column.querySelector('[data-testid="kanban-column-count"]')!;
      const rect = column.getBoundingClientRect();

      return {
        state: column.getAttribute('data-state')!,
        header: header.textContent!.trim(),
        badgeCount: Number(badge.textContent),
        cards: column.querySelectorAll('[data-testid="task-card"]').length,
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        height: Math.round(rect.height),
        width: Math.round(rect.width),
        headerTop: Math.round(header.getBoundingClientRect().top),
        listScrollHeight: list.scrollHeight,
        listClientHeight: list.clientHeight,
        overflows: list.scrollHeight > list.clientHeight + 1,
        scrollHint: !!column.querySelector('[data-testid="kanban-column-more"]'),
      };
    });

    return {
      boardTop: Math.round(boardRect.top),
      boardBottom: Math.round(boardRect.bottom),
      mainScrollHeight: main.scrollHeight,
      mainClientHeight: main.clientHeight,
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      columns,
    };
  });
}

/**
 * Bring the last card of a column into view the way a user would (page scroll
 * plus, if needed, the column's own scroll) and return where it ended up.
 */
async function revealLastCard(
  page: import('@playwright/test').Page,
  state: string,
): Promise<{ insideColumn: boolean; insideViewport: boolean }> {
  const card = page
    .locator(`[data-testid="kanban-column"][data-state="${state}"] [data-testid="task-card"]`)
    .last();
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible();

  return card.evaluate((element) => {
    const column = element.closest('[data-testid="kanban-column"]')!;
    const cardRect = element.getBoundingClientRect();
    const columnRect = column.getBoundingClientRect();

    return {
      insideColumn:
        cardRect.bottom <= columnRect.bottom + 1 && cardRect.top >= columnRect.top - 1,
      insideViewport: cardRect.bottom <= window.innerHeight && cardRect.top >= 0,
    };
  });
}

async function apiJson(page: import('@playwright/test').Page, path: string): Promise<unknown> {
  const response = await page.request.get(`${FIXTURE_API}${path}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

test.describe.serial('Phase 2G count consistency with Overview', () => {
  test('the board loads the whole store, not a 100-row page', async ({ page }) => {
    const taskRequests: string[] = [];
    const now = new Date().toISOString();
    // 120 tasks: more than the old default endpoint limit of 100.
    const items = Array.from({ length: 120 }, (_, index) => ({
      id: `consistency_task_${index}`,
      title: `Consistency task ${index}`,
      description: '',
      priority: index % 5,
      state: index < 60 ? 'BACKLOG' : index < 90 ? 'READY' : 'IN_PROGRESS',
      createdAt: now,
      updatedAt: now,
      events: [],
    }));

    await page.route('http://localhost:5173/api/tasks*', (route) => {
      taskRequests.push(route.request().url());
      route.fulfill({
        status: 200,
        json: { items, total: items.length, limit: 1000, offset: 0 },
      });
    });
    await page.route('http://localhost:5173/api/events', (route) =>
      route.continue({ url: `${FIXTURE_API}/api/events` }),
    );

    await page.goto('/backlog');
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(120);

    // The page must explicitly ask for the full list instead of relying on the
    // endpoint's default limit.
    expect(taskRequests.length).toBeGreaterThan(0);
    for (const requestUrl of taskRequests) {
      expect(new URL(requestUrl).searchParams.get('limit')).toBe('1000');
    }

    const board = await measureBoard(page);
    const badgeSum = board.columns.reduce((sum, column) => sum + column.badgeCount, 0);
    expect(badgeSum).toBe(120);
    await expect(page.getByTestId('backlog-truncation')).toHaveCount(0);
  });

  test('a store larger than one page is announced, not silently truncated', async ({ page }) => {
    const now = new Date().toISOString();
    const items = Array.from({ length: 1000 }, (_, index) => ({
      id: `big_store_task_${index}`,
      title: `Big store task ${index}`,
      description: '',
      priority: 0,
      state: 'BACKLOG',
      createdAt: now,
      updatedAt: now,
      events: [],
    }));

    await page.route('http://localhost:5173/api/tasks*', (route) => {
      route.fulfill({ status: 200, json: { items, total: 1500, limit: 1000, offset: 0 } });
    });
    await page.route('http://localhost:5173/api/events', (route) =>
      route.continue({ url: `${FIXTURE_API}/api/events` }),
    );

    await page.goto('/backlog');
    await expect(page.getByTestId('backlog-truncation')).toContainText('first 1000 of 1500');
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(1000);
  });

  test('column badges add up to the authoritative task total', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/backlog');
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(41);

    const analytics = (await apiJson(page, '/api/analytics/tasks')) as {
      totals: { allTasks: number };
    };

    const board = await measureBoard(page);
    const badgeSum = board.columns.reduce((sum, column) => sum + column.badgeCount, 0);
    expect(badgeSum).toBe(analytics.totals.allTasks);
  });

  test('Backlog shows exactly one live-updates indicator', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/backlog');

    // Before Phase 2G the page rendered its own ConnectionStatus in addition to
    // the one in the global header. Only the global one may remain.
    await expect(page.locator('[data-testid="connection-status"]')).toHaveCount(1);
  });

  test('Refresh refetches the task data instead of reloading the page', async ({ page }) => {
    const now = new Date().toISOString();
    let taskFetches = 0;

    await page.route('http://localhost:5173/api/tasks*', async (route) => {
      taskFetches += 1;
      // react-query serves the StrictMode double-mount from one cache entry, so
      // exactly one fetch happens before the Refresh click. Everything after
      // that comes from the Refresh button.
      const state = taskFetches === 1 ? 'BACKLOG' : 'READY';
      await route.fulfill({
        status: 200,
        json: {
          items: [
            {
              id: 'refresh_probe',
              title: 'Refresh probe task',
              description: '',
              priority: 1,
              state,
              createdAt: now,
              updatedAt: now,
              events: [],
            },
          ],
          total: 1,
          limit: 1000,
          offset: 0,
        },
      });
    });
    await page.route('http://localhost:5173/api/events', (route) =>
      route.continue({ url: `${FIXTURE_API}/api/events` }),
    );

    await page.goto('/backlog');
    await expect(
      page.locator('[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"][data-id="refresh_probe"]'),
    ).toBeVisible();

    await page.getByTestId('backlog-refresh').click();

    await expect(
      page.locator('[data-testid="kanban-column"][data-state="READY"] [data-testid="task-card"][data-id="refresh_probe"]'),
    ).toBeVisible({ timeout: 10_000 });
    expect(taskFetches).toBeGreaterThanOrEqual(2);
  });
});

test.describe.serial('Backlog layout with a crowded column', () => {
  test('every status column is present and its badge matches the cards it holds', async ({ page }) => {
    await openBacklog(page);
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(41);

    const board = await measureBoard(page);
    expect(board.columns.length).toBe(STATES.length);

    for (const column of board.columns) {
      expect(column.badgeCount).toBe(column.cards);
    }
  });

  test('no column is taller than the viewport and the last column stays near the top', async ({ page }) => {
    await openBacklog(page);

    const board = await measureBoard(page);
    const viewport = page.viewportSize()!;

    if (viewport.width < 768) {
      // Mobile stacks the columns vertically; the page scroll is the only scroll
      // region, so columns may be taller than the viewport but none of them sits
      // beside another one.
      for (let index = 1; index < board.columns.length; index += 1) {
        expect(board.columns[index].top).toBeGreaterThanOrEqual(board.columns[index - 1].bottom - 1);
      }
      expect(board.columns.every((column) => column.overflows)).toBe(false);
      return;
    }

    for (const column of board.columns) {
      expect(column.height).toBeLessThanOrEqual(board.mainClientHeight);
    }

    // Before the fix the crowded column stretched its grid row to 2454 px, so the
    // last status column started 2959 px (3.3 viewports) below the top of the
    // board. It must now be within two viewports of the board top.
    const lastColumnDelta = board.columns[board.columns.length - 1].top - board.boardTop;
    expect(lastColumnDelta).toBeLessThanOrEqual(2 * viewport.height);
  });

  test('the crowded column scrolls internally and exposes all of its cards', async ({ page }) => {
    await openBacklog(page);

    if ((page.viewportSize()?.width ?? 0) < 768) return;

    const board = await measureBoard(page);
    const backlog = board.columns.find((column) => column.state === 'BACKLOG')!;

    // BACKLOG is the deliberately crowded column (18 seeded tasks; the drag
    // tests running in parallel on the same fixture database may have moved a
    // few of them out).
    expect(backlog.cards).toBeGreaterThanOrEqual(14);
    expect(backlog.overflows).toBe(true);
    // The scroll is discoverable: the header states that cards are below the fold.
    await expect(
      page.locator('[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="kanban-column-more"]'),
    ).toBeVisible();

    const last = await revealLastCard(page, 'BACKLOG');
    expect(last.insideColumn).toBe(true);
    expect(last.insideViewport).toBe(true);
  });

  test('sparse columns do not scroll and do not claim hidden cards', async ({ page }) => {
    await openBacklog(page);

    if ((page.viewportSize()?.width ?? 0) < 768) return;

    const board = await measureBoard(page);
    const verifying = board.columns.find((column) => column.state === 'VERIFYING')!;

    expect(verifying.cards).toBe(1);
    expect(verifying.overflows).toBe(false);
    expect(verifying.scrollHint).toBe(false);

    const last = await revealLastCard(page, 'VERIFYING');
    expect(last.insideColumn).toBe(true);
  });

  test('every card stays reachable on mobile where columns stack', async ({ page }) => {
    await openBacklog(page);

    for (const state of STATES) {
      const header = page.locator(`[data-testid="kanban-column"][data-state="${state}"] h3`);
      await header.scrollIntoViewIfNeeded();
      await expect(header).toBeVisible();
    }

    const last = await revealLastCard(page, 'BACKLOG');
    // Page scroll, not a nested scroll region, is what reaches the crowded
    // column's last card on a phone.
    expect(last.insideColumn).toBe(true);
  });

  test('every card in a 60-card column is reachable', async ({ page }) => {
    await useFixtureApi(page);
    await page.route('http://localhost:5173/api/tasks*', (route) => {
      const items = Array.from({ length: 60 }, (_, index) => ({
        id: `stub_task_${index}`,
        title: `Stub backlog task ${index}`,
        description: '',
        priority: index % 5,
        state: 'BACKLOG',
        createdAt: new Date(Date.now() - index * 60_000).toISOString(),
        updatedAt: new Date(Date.now() - index * 60_000).toISOString(),
        events: [],
      }));
      route.fulfill({ status: 200, json: { items, total: items.length, limit: 1000, offset: 0 } });
    });

    await page.goto('/backlog');
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(60);

    const board = await measureBoard(page);
    const backlog = board.columns.find((column) => column.state === 'BACKLOG')!;
    expect(backlog.cards).toBe(60);

    if ((page.viewportSize()?.width ?? 0) >= 768) {
      expect(backlog.height).toBeLessThanOrEqual(board.mainClientHeight);
      expect(backlog.overflows).toBe(true);

      const last = await revealLastCard(page, 'BACKLOG');
      expect(last.insideColumn).toBe(true);
      expect(last.insideViewport).toBe(true);
    }
  });

  test('empty columns keep their placeholder', async ({ page }) => {
    await useFixtureApi(page);
    await page.route('http://localhost:5173/api/tasks*', (route) => {
      route.fulfill({
        status: 200,
        json: {
          items: [
            {
              id: 'stub_only_1',
              title: 'Only task in the board',
              description: '',
              priority: 1,
              state: 'BACKLOG',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              events: [],
            },
          ],
          total: 1,
          limit: 1000,
          offset: 0,
        },
      });
    });

    await page.goto('/backlog');
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(1);

    for (const state of STATES.filter((s) => s !== 'BACKLOG')) {
      await expect(
        page.locator(`[data-testid="kanban-column"][data-state="${state}"]`).getByText('No tasks'),
      ).toBeVisible();
    }
  });

  test('columns remain reachable at tablet width', async ({ page }) => {
    await openBacklog(page);
    await page.setViewportSize({ width: 834, height: 1100 });
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(41);

    const board = await measureBoard(page);
    for (const column of board.columns) {
      expect(column.height).toBeLessThanOrEqual(board.mainClientHeight);
    }

    const lastColumnDelta = board.columns[board.columns.length - 1].top - board.boardTop;
    // Two-column layout means five rows. Before the fix the crowded column made
    // its row 2454 px tall, so the last column started 3909 px (3.5 viewports)
    // below the board top; bounded rows keep it under 2.4 viewports.
    expect(lastColumnDelta).toBeLessThanOrEqual(2.4 * 1100);
  });
});

test.describe.serial('Backlog drag and drop after the layout change', () => {
  /**
   * HTML5 drag and drop driven through real mouse events. Both the card and the
   * target column are scrolled into view first, which is what a user does when
   * the crowded column is scrolled and the destination column is below the fold.
   */
  async function dragCard(
    page: import('@playwright/test').Page,
    card: import('@playwright/test').Locator,
    targetColumn: import('@playwright/test').Locator,
  ): Promise<void> {
    await card.scrollIntoViewIfNeeded();
    await targetColumn.scrollIntoViewIfNeeded();

    const source = await card.boundingBox();
    const target = await targetColumn.boundingBox();
    if (!source || !target) throw new Error('drag source or target is not rendered');

    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(source.x + source.width / 2 + 30, source.y + source.height / 2 + 30, { steps: 5 });
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 25 });
    await page.mouse.up();
  }

  test('dragging a card out of the crowded column transitions the task', async ({ page }) => {
    if ((page.viewportSize()?.width ?? 0) < 768) return;

    await openBacklog(page);

    const card = page.locator('[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"]').first();
    const taskId = await card.getAttribute('data-id');
    expect(taskId).toBeTruthy();

    await dragCard(page, card, page.locator('[data-testid="kanban-column"][data-state="READY"]'));

    await expect(
      page.locator(`[data-testid="kanban-column"][data-state="READY"] [data-testid="task-card"][data-id="${taskId}"]`),
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      page.locator(`[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"][data-id="${taskId}"]`),
    ).toHaveCount(0);

    const response = await page.request.get(`${FIXTURE_API}/api/tasks/${taskId}`);
    expect(response.ok()).toBeTruthy();
    const task = (await response.json()) as { status: string };
    expect(task.status).toBe('READY');
  });

  test('dragging the last card of a scrolled column still works', async ({ page }) => {
    if ((page.viewportSize()?.width ?? 0) < 768) return;

    await openBacklog(page);

    const card = page.locator('[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"]').last();
    const taskId = await card.getAttribute('data-id');
    expect(taskId).toBeTruthy();

    await dragCard(page, card, page.locator('[data-testid="kanban-column"][data-state="BLOCKED"]'));

    await expect(
      page.locator(`[data-testid="kanban-column"][data-state="BLOCKED"] [data-testid="task-card"][data-id="${taskId}"]`),
    ).toBeVisible({ timeout: 10_000 });

    const response = await page.request.get(`${FIXTURE_API}/api/tasks/${taskId}`);
    expect(response.ok()).toBeTruthy();
    const task = (await response.json()) as { status: string };
    expect(task.status).toBe('BLOCKED');
  });
});

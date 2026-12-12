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
// The board holds only the states a task can still move through; DONE lives in
// the completed history instead.
const STATES = [
  'DISCOVERED',
  'BACKLOG',
  'READY',
  'IN_PROGRESS',
  'REVIEW',
  'VERIFYING',
  'BLOCKED',
  'FAILED',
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
  // Columns are only measurable once the task list has arrived. Parallel fixture
  // runs can make the first fetch slower than the default 5 s, so an explicit
  // budget is used here.
  await expect(
    page.locator('[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"]').first(),
  ).toBeVisible({ timeout: 15_000 });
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
  boardScrollWidth: number;
  boardClientWidth: number;
  boardScrollsSideways: boolean;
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
      boardScrollWidth: board.scrollWidth,
      boardClientWidth: board.clientWidth,
      boardScrollsSideways: board.scrollWidth > board.clientWidth + 1,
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
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(120, { timeout: 15_000 });

    // The board fetch must explicitly ask for the full list instead of relying
    // on the endpoint's default limit. The completed-history list is a separate
    // paginated request (state=DONE) and is asserted in completion.spec.ts.
    const boardRequests = taskRequests.filter((url) => !url.includes('state=DONE'));
    expect(boardRequests.length).toBeGreaterThan(0);
    for (const requestUrl of boardRequests) {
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
    // Rendering a thousand cards takes longer than the default assertion
    // timeout, so the banner check gets an explicit budget.
    await expect(page.getByTestId('backlog-truncation')).toContainText('first 1000 of 1500', { timeout: 15_000 });
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(1000, { timeout: 15_000 });
  });

  test('the board and the completed history add up to the authoritative total', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/backlog');
    // 41 fixture tasks, 6 of them DONE. Completed tasks are not board columns,
    // so the board renders the 35 active ones.
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(35, { timeout: 10_000 });

    const analytics = (await apiJson(page, '/api/analytics/tasks')) as {
      totals: { allTasks: number };
    };
    const completed = (await apiJson(page, '/api/tasks?state=DONE&limit=1000')) as { total: number };

    const board = await measureBoard(page);
    const badgeSum = board.columns.reduce((sum, column) => sum + column.badgeCount, 0);

    // Every task is counted exactly once: on the board or in the history, never
    // in both.
    expect(badgeSum + completed.total).toBe(analytics.totals.allTasks);
    expect(board.columns.find((column) => column.state === 'DONE')).toBeUndefined();

    await expect(page.getByTestId('completed-total')).toContainText(`${completed.total} completed task`);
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
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(35, { timeout: 10_000 });

    const board = await measureBoard(page);
    expect(board.columns.length).toBe(STATES.length);

    for (const column of board.columns) {
      expect(column.badgeCount).toBe(column.cards);
    }
  });

  test('the status columns sit side by side in one board row', async ({ page }) => {
    await openBacklog(page);

    const board = await measureBoard(page);
    const viewport = page.viewportSize()!;

    if (viewport.width < 768) {
      // Mobile stacks the columns vertically and the board must not scroll
      // sideways there: the page scroll is the only scroll region.
      for (let index = 1; index < board.columns.length; index += 1) {
        expect(board.columns[index].top).toBeGreaterThanOrEqual(board.columns[index - 1].bottom - 1);
      }
      expect(board.boardScrollsSideways).toBe(false);
      return;
    }

    for (const column of board.columns) {
      expect(Math.abs(column.top - board.columns[0].top)).toBeLessThanOrEqual(1);
      expect(column.width).toBeGreaterThanOrEqual(260);
    }

    // Nine columns at the defined minimum width cannot fit in a desktop or
    // laptop window, so the board has to scroll sideways.
    expect(board.boardScrollsSideways).toBe(true);
    expect(board.boardScrollWidth).toBeGreaterThanOrEqual(STATES.length * 260);
  });

  test('scrolling the board sideways brings every column into view', async ({ page }) => {
    if ((page.viewportSize()?.width ?? 0) < 768) return;

    await openBacklog(page);

    await expect(page.locator('[data-testid="board-scroll-hint"]')).toBeVisible();

    for (const state of STATES) {
      const column = page.locator(`[data-testid="kanban-column"][data-state="${state}"]`);
      await column.scrollIntoViewIfNeeded({ timeout: 10_000 });

      const inViewport = await column.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return rect.right > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
      });
      expect(inViewport).toBe(true);
    }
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
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(60, { timeout: 10_000 });

    const board = await measureBoard(page);
    const backlog = board.columns.find((column) => column.state === 'BACKLOG')!;
    expect(backlog.cards).toBe(60);

    if ((page.viewportSize()?.width ?? 0) >= 768) {
      // A 60-card column is taller than the window by design. Nothing may hide
      // behind a nested scroll region: the page scroll has to reach the last card.
      expect(backlog.overflows).toBe(false);
      expect(backlog.height).toBeGreaterThan(board.viewportHeight);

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

  test('columns remain side by side at tablet width', async ({ page }) => {
    await openBacklog(page);
    await page.setViewportSize({ width: 834, height: 1100 });
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(35, { timeout: 10_000 });

    const board = await measureBoard(page);

    // At 834 px the nine columns no longer fit in the window. They stay in one
    // row and the board scrolls sideways instead of wrapping into rows, which is
    // what used to push the last columns thousands of pixels below the fold.
    for (const column of board.columns) {
      expect(Math.abs(column.top - board.columns[0].top)).toBeLessThanOrEqual(1);
      expect(column.width).toBeGreaterThanOrEqual(260);
    }

    expect(board.boardScrollsSideways).toBe(true);
  });
});

test.describe.serial('Backlog drag and drop after the layout change', () => {
  /**
   * HTML5 drag and drop driven through real mouse events. The grab has to
   * happen while the card is visible, so the pointer is pressed on the card
   * first and the board is scrolled sideways afterwards to bring the
   * destination column under the pointer.
   *
   * Dragging a card into the 90px band next to a board edge auto-scrolls the
   * board, so the drop point cannot be measured once at the start of the drag:
   * it is re-resolved and hit-tested until the destination column is really the
   * element under the pointer.
   */
  async function dragCard(
    page: import('@playwright/test').Page,
    card: import('@playwright/test').Locator,
    state: string,
  ): Promise<void> {
    await card.scrollIntoViewIfNeeded();

    const source = await card.boundingBox();
    if (!source) throw new Error('drag source is not rendered');
    if (source.x < 0 || source.x + source.width > (page.viewportSize()?.width ?? 0)) {
      throw new Error('drag source is outside the viewport before the drag starts');
    }

    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(source.x + source.width / 2 + 30, source.y + source.height / 2 + 30, { steps: 5 });

    let landedState: string | null = null;
    for (let attempt = 0; attempt < 4 && landedState !== state; attempt += 1) {
      const dropPoint = await page.evaluate((state) => {
        const board = document.getElementById('kanban-board');
        const column = board?.querySelector(`[data-testid="kanban-column"][data-state="${state}"]`);
        if (!board || !column) return null;

        const boardRect = board.getBoundingClientRect();
        let columnRect = column.getBoundingClientRect();
        if (columnRect.right > boardRect.right) board.scrollLeft += columnRect.right - boardRect.right;
        if (columnRect.left < boardRect.left) board.scrollLeft -= boardRect.left - columnRect.left;
        columnRect = column.getBoundingClientRect();

        const nav = document.querySelector('.kanban-nav');
        // The status strip is sticky, so a point measured at the top of the
        // viewport can land on it instead of on a column.
        const topBoundary = Math.max(10, nav ? nav.getBoundingClientRect().bottom + 8 : 10);
        const visibleTop = Math.max(columnRect.top, topBoundary);
        const visibleBottom = Math.min(columnRect.bottom, window.innerHeight - 10);

        // Prefer a point outside the auto-scroll band so the board stops moving
        // while the drop is being made. At the end of the board that band cannot
        // be avoided, and there the board is already at its scroll limit.
        const safeLeft = Math.max(columnRect.left, boardRect.left + 95, 10);
        const safeRight = Math.min(columnRect.right, boardRect.right - 95, window.innerWidth - 10);
        const visibleLeft = safeLeft < safeRight ? safeLeft : Math.max(columnRect.left, 10);
        const visibleRight = safeLeft < safeRight ? safeRight : Math.min(columnRect.right, window.innerWidth - 10);

        if (visibleTop >= visibleBottom || visibleLeft >= visibleRight) return null;

        return {
          x: visibleLeft + (visibleRight - visibleLeft) / 2,
          y: visibleTop + Math.min(80, (visibleBottom - visibleTop) / 2),
        };
      }, state);

      if (!dropPoint) break;

      await page.mouse.move(dropPoint.x, dropPoint.y, { steps: 20 });
      landedState = await page.evaluate(({ x, y }) => {
        const element = document.elementFromPoint(x, y);
        return element?.closest('[data-testid="kanban-column"]')?.getAttribute('data-state') ?? null;
      }, dropPoint);
    }

    if (landedState !== state) {
      throw new Error(`destination column ${state} never ended up under the pointer (last hit: ${landedState})`);
    }

    await page.mouse.up();
  }

  test('dragging a card out of the crowded column transitions the task', async ({ page }) => {
    if ((page.viewportSize()?.width ?? 0) < 768) return;

    await openBacklog(page);

    const card = page.locator('[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"]').first();
    const taskId = await card.getAttribute('data-id');
    expect(taskId).toBeTruthy();

    await dragCard(page, card, 'READY');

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

    await dragCard(page, card, 'BLOCKED');

    await expect(
      page.locator(`[data-testid="kanban-column"][data-state="BLOCKED"] [data-testid="task-card"][data-id="${taskId}"]`),
    ).toBeVisible({ timeout: 10_000 });

    const response = await page.request.get(`${FIXTURE_API}/api/tasks/${taskId}`);
    expect(response.ok()).toBeTruthy();
    const task = (await response.json()) as { status: string };
    expect(task.status).toBe('BLOCKED');
  });

  test('a drop onto a column that only the auto-scroll makes reachable still lands', async ({ page }) => {
    if ((page.viewportSize()?.width ?? 0) < 768) return;

    await openBacklog(page);

    const initial = await boardState(page);
    if (initial.maxScroll <= 0) return;

    const card = page
      .locator('[data-testid="kanban-column"][data-state="IN_PROGRESS"] [data-testid="task-card"]')
      .first();
    const taskId = await card.getAttribute('data-id');
    expect(taskId).toBeTruthy();

    // FAILED is the last column: with a 1136px board viewport it starts off screen,
    // so the drop has to be re-aimed after the board moved.
    await dragCard(page, card, 'FAILED');

    await expect(
      page.locator(
        `[data-testid="kanban-column"][data-state="FAILED"] [data-testid="task-card"][data-id="${taskId}"]`,
      ).first(),
    ).toBeVisible({ timeout: 10_000 });

    const response = await page.request.get(`${FIXTURE_API}/api/tasks/${taskId}`);
    expect(response.ok()).toBeTruthy();
    const task = (await response.json()) as { status: string };
    expect(task.status).toBe('FAILED');
  });
});

/**
 * Phase 2H: the status strip and the drag auto-scroll.
 *
 * The board is wider than the window at desktop and laptop widths, so both
 * features exist to reach columns that are off screen: the strip moves the
 * board's own scroll position, and dragging a card into the edge band scrolls the
 * board while the pointer is there. Every assertion below is measured from the
 * DOM so it cannot pass on a coincidence.
 */
async function boardState(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const board = document.getElementById('kanban-board')!;
    const rect = board.getBoundingClientRect();
    const main = document.querySelector('main');

    return {
      scrollLeft: board.scrollLeft,
      scrollWidth: board.scrollWidth,
      clientWidth: board.clientWidth,
      maxScroll: board.scrollWidth - board.clientWidth,
      autoScroll: board.getAttribute('data-auto-scroll'),
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      overscrollBehaviorX: getComputedStyle(board).overscrollBehaviorX,
      mainScrollLeft: main ? main.scrollLeft : 0,
      pageScrollTop: document.scrollingElement ? document.scrollingElement.scrollTop : 0,
      pageScrollLeft: document.scrollingElement ? document.scrollingElement.scrollLeft : 0,
    };
  });
}

/** The column states that are fully inside the board viewport right now. */
async function fullyVisibleColumns(page: import('@playwright/test').Page): Promise<string[]> {
  return page.evaluate(() => {
    const board = document.getElementById('kanban-board')!;
    const boardRect = board.getBoundingClientRect();

    return Array.from(board.querySelectorAll('[data-testid="kanban-column"]'))
      .filter((column) => {
        const rect = column.getBoundingClientRect();
        return (
          rect.left >= boardRect.left - 1 &&
          rect.right <= boardRect.right + 1 &&
          rect.left < window.innerWidth &&
          rect.right > 0
        );
      })
      .map((column) => column.getAttribute('data-state')!);
  });
}

/** Scroll the board to a known position without relying on the drag machinery. */
async function setBoardScroll(page: import('@playwright/test').Page, scrollLeft: number): Promise<void> {
  await page.evaluate((value) => {
    const board = document.getElementById('kanban-board')!;
    board.scrollLeft = value;
  }, scrollLeft);
  // The strip sync is throttled through requestAnimationFrame.
  await page.waitForTimeout(300);
}

async function activeNavState(page: import('@playwright/test').Page): Promise<string | null> {
  const item = page.locator('[data-testid="kanban-nav-item"][aria-current="true"]');
  if ((await item.count()) === 0) return null;
  return item.getAttribute('data-state');
}

test.describe.serial('Kanban status strip', () => {
  test('the strip lists every status column with the count its column holds', async ({ page }) => {
    await openBacklog(page);

    const items = page.locator('[data-testid="kanban-nav-item"]');
    await expect(items).toHaveCount(STATES.length);

    for (const state of STATES) {
      const navCount = await page
        .locator(`[data-testid="kanban-nav-item"][data-state="${state}"] .kanban-nav__count`)
        .textContent();
      const badge = await page
        .locator(`[data-testid="kanban-column"][data-state="${state}"] [data-testid="kanban-column-count"]`)
        .textContent();
      expect(Number(navCount)).toBe(Number(badge));
    }
  });

  test('the strip reaches a column that is off screen', async ({ page }) => {
    await openBacklog(page);

    const lastState = STATES[STATES.length - 1];
    const before = await boardState(page);
    const target = page.locator(`[data-testid="kanban-column"][data-state="${lastState}"]`);

    await page.locator(`[data-testid="kanban-nav-item"][data-state="${lastState}"]`).click();

    if (before.maxScroll > 0) {
      // The board must have moved by itself; nothing else scrolled it.
      const after = await boardState(page);
      expect(after.scrollLeft).toBeGreaterThan(before.scrollLeft);
    }

    await expect(target).toBeVisible();
    await page.waitForFunction(
      (state) => {
        const column = document.querySelector(`[data-testid="kanban-column"][data-state="${state}"]`);
        if (!column) return false;
        const rect = column.getBoundingClientRect();
        return rect.left < window.innerWidth && rect.right > 0 && rect.top < window.innerHeight && rect.bottom > 0;
      },
      lastState,
      { timeout: 10_000 },
    );

    // The strip marks the column it navigated to.
    await expect(
      page.locator(`[data-testid="kanban-nav-item"][data-state="${lastState}"][aria-current="true"]`),
    ).toBeVisible();
  });

  test('the strip highlight follows the board scroll position', async ({ page }) => {
    await openBacklog(page);

    if ((page.viewportSize()?.width ?? 0) < 768) return;

    const state = await boardState(page);
    if (state.maxScroll <= 0) return;

    // Scroll to the end of the board. The strip must agree with what is visible.
    await setBoardScroll(page, state.maxScroll);
    const atEnd = await activeNavState(page);
    expect(atEnd).not.toBeNull();
    expect(await fullyVisibleColumns(page)).toContain(atEnd!);

    // Back to the start: the highlight moves with the board, and the column that
    // is no longer visible is no longer the active one.
    await setBoardScroll(page, 0);
    const atStart = await activeNavState(page);
    expect(atStart).toBe(STATES[0]);
    expect(atStart).not.toBe(atEnd);
  });

  test('the strip does not turn the board into a second scroll region', async ({ page }) => {
    await openBacklog(page);

    const state = await boardState(page);
    // Chain-scrolling out of the board into the page is what makes a drag scroll
    // the whole window instead of the columns.
    expect(state.overscrollBehaviorX).toBe('none');
  });

  test('the strip stays reachable while the page scrolls past the board scrollbar', async ({ page }) => {
    await openBacklog(page);

    // A crowded column makes the board taller than the window, so its horizontal
    // scrollbar is far below the fold. The strip has to stay in view regardless.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(300);

    const nav = await page.getByTestId('kanban-nav').boundingBox();
    const viewport = page.viewportSize()!;
    expect(nav).not.toBeNull();
    expect(nav!.y).toBeGreaterThanOrEqual(0);
    expect(nav!.y).toBeLessThan(viewport!.height);

    // Still usable from there: clicking a status moves what the user is looking at.
    const before = await boardState(page);
    await page.locator('[data-testid="kanban-nav-item"][data-state="FAILED"]').click();

    if (before.maxScroll > 0) {
      // The board's own scrollbar is below the fold, so the strip is the only way
      // to reach the last column from here.
      const after = await boardState(page);
      expect(after.scrollLeft).toBeGreaterThan(0);
    }

    await expect(
      page.locator('[data-testid="kanban-nav-item"][data-state="FAILED"][aria-current="true"]'),
    ).toBeVisible();
    await page.waitForFunction(
      () => {
        const column = document.querySelector('[data-testid="kanban-column"][data-state="FAILED"]');
        if (!column) return false;
        const rect = column.getBoundingClientRect();
        return rect.top < window.innerHeight && rect.bottom > 0;
      },
      undefined,
      { timeout: 10_000 },
    );
  });
});

test.describe.serial('Kanban drag auto-scroll', () => {
  /**
   * Start a drag on a visible card of the given column and push the pointer into
   * an edge band of the board.
   */
  async function grabAndPushToEdge(
    page: import('@playwright/test').Page,
    columnState: string,
    edge: 'left' | 'right',
  ): Promise<{ before: ReturnType<typeof boardState>; pointer: { x: number; y: number } }> {
    const card = page
      .locator(`[data-testid="kanban-column"][data-state="${columnState}"] [data-testid="task-card"]`)
      .first();
    await card.scrollIntoViewIfNeeded();
    const source = await card.boundingBox();
    if (!source) throw new Error('drag source is not rendered');

    const before = await boardState(page);

    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();

    const board = await boardState(page);
    const pointer = {
      x: edge === 'right' ? board.right - 40 : board.left + 40,
      // Stay inside the visible part of the board, below the card that was grabbed.
      y: Math.min(source.y + 40, board.bottom - 20, (page.viewportSize()?.height ?? 0) - 20),
    };

    // Chromium reports the dragged pointer position through `dragover` with a
    // lag of a few mouse steps, so a single move can stop short of the band.
    // Jiggling keeps the stream running until the board registers the edge.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await page.mouse.move(pointer.x, pointer.y + (attempt % 2 === 0 ? 2 : -2), { steps: 3 });
      const active = await page.evaluate(() => document.getElementById('kanban-board')?.getAttribute('data-auto-scroll'));
      if (active === edge) return { before, pointer };
    }

    return { before, pointer };
  }

  test('dragging a card into the right edge band scrolls the board sideways', async ({ page }) => {
    if ((page.viewportSize()?.width ?? 0) < 768) return;

    await openBacklog(page);
    const initial = await boardState(page);
    if (initial.maxScroll <= 0) return;

    const { before } = await grabAndPushToEdge(page, 'DISCOVERED', 'right');

    // The band is active and the board actually moved.
    await page.waitForFunction(
      (startLeft) => {
        const board = document.getElementById('kanban-board');
        return board?.getAttribute('data-auto-scroll') === 'right' && board.scrollLeft > startLeft + 30;
      },
      before.scrollLeft,
      { timeout: 5000 },
    );

    const scrolled = await boardState(page);
    expect(scrolled.scrollLeft).toBeGreaterThan(before.scrollLeft);
    expect(scrolled.scrollLeft).toBeLessThanOrEqual(scrolled.maxScroll);

    // The page itself must not move: only the board scrolls.
    expect(scrolled.pageScrollLeft).toBe(before.pageScrollLeft);
    expect(scrolled.pageScrollTop).toBe(before.pageScrollTop);
    expect(scrolled.mainScrollLeft).toBe(0);

    // Pull the pointer out of the band: the loop stops and the board stays put.
    await page.mouse.move(scrolled.left + scrolled.clientWidth / 2, scrolled.top + 120, { steps: 10 });
    await page.waitForFunction(
      () => !document.getElementById('kanban-board')?.hasAttribute('data-auto-scroll'),
      undefined,
      { timeout: 5000 },
    );

    const stopped = await boardState(page);
    await page.waitForTimeout(400);
    const settled = await boardState(page);
    expect(settled.scrollLeft).toBe(stopped.scrollLeft);

    await page.mouse.up();

    const afterRelease = await boardState(page);
    expect(afterRelease.autoScroll).toBeNull();
    await page.waitForTimeout(400);
    expect((await boardState(page)).scrollLeft).toBe(afterRelease.scrollLeft);
  });

  test('dragging a card into the left edge band scrolls the board back', async ({ page }) => {
    if ((page.viewportSize()?.width ?? 0) < 768) return;

    await openBacklog(page);
    const initial = await boardState(page);
    if (initial.maxScroll <= 0) return;

    // Start from the far right so there is room to scroll back left.
    await setBoardScroll(page, initial.maxScroll);

    // Pick a column that is on screen at that scroll position.
    const visible = await fullyVisibleColumns(page);
    const columnState = visible[0] ?? 'DISCOVERED';
    const { before } = await grabAndPushToEdge(page, columnState, 'left');

    await page.waitForFunction(
      (startLeft) => {
        const board = document.getElementById('kanban-board');
        return board?.getAttribute('data-auto-scroll') === 'left' && board.scrollLeft < startLeft - 30;
      },
      before.scrollLeft,
      { timeout: 5000 },
    );

    const scrolled = await boardState(page);
    expect(scrolled.scrollLeft).toBeLessThan(before.scrollLeft);
    expect(scrolled.scrollLeft).toBeGreaterThanOrEqual(0);

    await page.mouse.up();
    expect((await boardState(page)).autoScroll).toBeNull();
  });
});

test.describe.serial('Backlog task detail drawer', () => {
  /**
   * Find a seeded, still-active task that actually has lifecycle events, so the
   * drawer's history panel is asserted against persisted rows. Completed tasks
   * are skipped because they are no longer cards on the board.
   */
  async function findTaskWithHistory(
    page: import('@playwright/test').Page,
  ): Promise<{ id: string; title: string; events: number }> {
    const listResponse = await page.request.get(`${FIXTURE_API}/api/tasks?limit=1000`);
    expect(listResponse.ok()).toBeTruthy();
    const list = (await listResponse.json()) as {
      items: { id: string; title: string; state: string }[];
    };

    for (const item of list.items) {
      if (item.state === 'DONE') continue;
      const detailResponse = await page.request.get(`${FIXTURE_API}/api/tasks/${item.id}`);
      expect(detailResponse.ok()).toBeTruthy();
      const detail = (await detailResponse.json()) as { events?: unknown[] };
      if ((detail.events ?? []).length > 0) {
        return { id: item.id, title: item.title, events: detail.events!.length };
      }
    }

    throw new Error('the phase 2f fixture contains no active task with lifecycle events');
  }

  test('clicking a card opens a drawer with the task details and its history', async ({ page }) => {
    await useFixtureApi(page);
    const probe = await findTaskWithHistory(page);

    await page.goto('/backlog');
    await expect(page.locator('#kanban-board')).toBeVisible();

    const card = page.locator(`[data-testid="task-card"][data-id="${probe.id}"]`);
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.click();

    const drawer = page.locator('[data-testid="task-drawer"]');
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    await expect(drawer.locator('h2')).toContainText(probe.title);
    await expect(drawer.getByTestId('task-drawer-state')).not.toBeEmpty();
    await expect(page.url()).toContain(`task=${probe.id}`);

    const historyEvents = await drawer.locator('[data-testid="task-drawer-event"]').count();
    expect(historyEvents).toBe(probe.events);

    await drawer.getByTestId('task-drawer-close').click();
    await expect(drawer).toHaveCount(0);
    await expect(page.url()).not.toContain('task=');
  });

  test('Enter on a focused card opens the drawer', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/backlog');

    const card = page.locator('[data-testid="task-card"]').first();
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.focus();
    await page.keyboard.press('Enter');

    await expect(page.locator('[data-testid="task-drawer"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.url()).toContain('task=');
  });

  test('Escape closes the drawer and removes the deep link', async ({ page }) => {
    await useFixtureApi(page);
    const probe = await findTaskWithHistory(page);

    await page.goto(`/backlog?task=${probe.id}`);
    await expect(page.locator('[data-testid="task-drawer"]')).toBeVisible({ timeout: 10_000 });

    // The listener is attached by a React effect. Under parallel fixture load
    // the first key press can arrive before the effect runs, so the press is
    // repeated while the drawer is still open.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await page.keyboard.press('Escape');
      if ((await page.locator('[data-testid="task-drawer"]').count()) === 0) break;
    }

    await expect(page.locator('[data-testid="task-drawer"]')).toHaveCount(0);
    await expect(page.url()).not.toContain('task=');
  });

  test('the deep link loads the task even when the board is still loading', async ({ page }) => {
    await useFixtureApi(page);
    const probe = await findTaskWithHistory(page);

    await page.goto(`/backlog?task=${probe.id}`);

    const drawer = page.locator('[data-testid="task-drawer"]');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('h2')).toContainText(probe.title);
    await expect(drawer.getByTestId('task-drawer-created')).toBeVisible();
  });

  test('the drawer only covers part of the board on desktop', async ({ page }) => {
    if ((page.viewportSize()?.width ?? 0) < 768) return;

    await useFixtureApi(page);
    const probe = await findTaskWithHistory(page);
    await page.goto(`/backlog?task=${probe.id}`);
    await expect(page.locator('[data-testid="task-drawer"]')).toBeVisible({ timeout: 10_000 });

    const drawerBox = await page.locator('[data-testid="task-drawer"]').boundingBox();
    const viewport = page.viewportSize()!;
    expect(drawerBox.width).toBeLessThanOrEqual(viewport.width * 0.5);

    // The board stays reachable beside the panel.
    await expect(page.locator('#kanban-board')).toBeVisible();
  });
});


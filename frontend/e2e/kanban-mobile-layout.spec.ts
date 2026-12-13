import { test, expect, type Page } from '@playwright/test';

/**
 * Issue #17 regression: the stacked kanban board must never be wider than its
 * container.
 *
 * Below 768px `.kanban-board` stacks its status columns in a single `1fr` grid
 * track. A grid track cannot be narrower than the min-content width of its
 * items, and every task title is `truncate` (`white-space: nowrap`), so a column
 * used to grow to the width of the longest title and the board reported
 * horizontal overflow on a phone.
 *
 * The task list is served by a mock instead of a fixture database: the suite
 * owns its own rows, the seeded title is always long enough to reproduce the
 * min-content constraint, and nothing here can change data another suite reads.
 */

const FIXTURE_API = 'http://127.0.0.1:3103';
const BOARD_STATES = [
  'DISCOVERED',
  'BACKLOG',
  'READY',
  'IN_PROGRESS',
  'REVIEW',
  'VERIFYING',
  'BLOCKED',
  'FAILED',
];

/** 119 characters: its unbroken text is wider than a 320px viewport. */
const LONG_TITLE = 'Verify that a stacked column shrinks to the board width instead of growing to the width of this title';
const PROBE_TASK_ID = 'overflow_probe';

interface MockTask {
  id: string;
  title: string;
  description: string;
  priority: number;
  state: string;
  createdAt: string;
  updatedAt: string;
  events: [];
}

interface MockBoard {
  tasks: MockTask[];
  patches: Array<{ id: string; body: unknown }>;
}

function seedTasks(): MockTask[] {
  const timestamp = '2026-01-01T00:00:00.000Z';
  const tasks = BOARD_STATES.map((state, index) => ({
    id: `column_${state.toLowerCase()}`,
    title: `Short title in ${state}`,
    description: '',
    priority: index,
    state,
    createdAt: timestamp,
    updatedAt: timestamp,
    events: [] as [],
  }));

  tasks.push({
    id: PROBE_TASK_ID,
    title: LONG_TITLE,
    description: '',
    priority: 1,
    state: 'BACKLOG',
    createdAt: timestamp,
    updatedAt: timestamp,
    events: [],
  });

  return tasks;
}

/**
 * Serve the task list from memory and keep the live event stream closed, so the
 * board is exactly the nine rows seeded here regardless of what other suites do.
 */
async function mockBoardTasks(page: Page): Promise<MockBoard> {
  const board: MockBoard = { tasks: seedTasks(), patches: [] };

  await page.route('http://localhost:5173/api/**', (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();

    if (url.pathname.startsWith('/api/tasks')) {
      if (method === 'PATCH') {
        const body = route.request().postDataJSON() as { state?: string };
        const task = board.tasks.find((candidate) => candidate.id === url.pathname.split('/').pop());
        if (!task) {
          return route.fulfill({ status: 404, json: { message: 'task not found' } });
        }
        if (body.state) task.state = body.state;
        task.updatedAt = '2026-01-02T00:00:00.000Z';
        board.patches.push({ id: task.id, body });
        return route.fulfill({ status: 200, json: task });
      }

      const wantedState = url.searchParams.get('state');
      const items = wantedState ? board.tasks.filter((task) => task.state === wantedState) : board.tasks;
      return route.fulfill({
        status: 200,
        json: { items, total: items.length, limit: 1000, offset: 0 },
      });
    }

    if (url.pathname === '/api/events') {
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: '',
      });
    }

    return route.continue({ url: `${FIXTURE_API}${url.pathname}${url.search}` });
  });

  return board;
}

interface BoardMeasurement {
  viewportWidth: number;
  boardClientWidth: number;
  boardScrollWidth: number;
  boardScrollLeft: number;
  boardRight: number;
  columns: Array<{ state: string; width: number; left: number; right: number; top: number; bottom: number }>;
  pageScrollWidth: number;
  pageClientWidth: number;
}

function measureBoard(page: Page): Promise<BoardMeasurement> {
  return page.evaluate(() => {
    const board = document.getElementById('kanban-board')!;
    const boardRect = board.getBoundingClientRect();
    const columns = Array.from(board.querySelectorAll('[data-testid="kanban-column"]')).map((column) => {
      const rect = column.getBoundingClientRect();
      return {
        state: column.getAttribute('data-state')!,
        width: Math.round(rect.width),
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
      };
    });

    return {
      viewportWidth: window.innerWidth,
      boardClientWidth: board.clientWidth,
      boardScrollWidth: board.scrollWidth,
      boardScrollLeft: board.scrollLeft,
      boardRight: Math.round(boardRect.right),
      columns,
      pageScrollWidth: document.documentElement.scrollWidth,
      pageClientWidth: document.documentElement.clientWidth,
    };
  });
}

/** Open the board at a fixed viewport so the layout is measured as the app
 * itself computes it: `measureBoard()` runs when the task list arrives. */
async function openBoardAtWidth(page: Page, width: number): Promise<BoardMeasurement> {
  await page.setViewportSize({ width, height: 720 });
  await page.goto('/backlog');
  await expect(page.locator('#kanban-board')).toBeVisible();
  await expect(page.locator('[data-testid="task-card"]')).toHaveCount(9);
  return measureBoard(page);
}

const MOBILE_WIDTHS = [320, 340, 390];

test.describe('Stacked kanban board does not overflow (issue #17)', () => {
  test('every phone width keeps the board inside its own container', async ({ page }) => {
    await mockBoardTasks(page);

    for (const width of MOBILE_WIDTHS) {
      const board = await openBoardAtWidth(page, width);

      expect(board.viewportWidth).toBe(width);
      // The overflow reported in issue #17 is the board's scrollWidth exceeding
      // its clientWidth. One pixel of sub-pixel rounding is tolerated.
      expect(board.boardScrollWidth, `board overflows at ${width}px`).toBeLessThanOrEqual(board.boardClientWidth + 1);
      expect(board.columns.length).toBe(BOARD_STATES.length);

      for (const column of board.columns) {
        expect(column.width, `column ${column.state} overflows at ${width}px`).toBeLessThanOrEqual(board.boardClientWidth + 1);
        expect(column.right).toBeLessThanOrEqual(board.boardRight + 1);
      }

      // Stacked columns must still stack: each one starts below the previous.
      for (let index = 1; index < board.columns.length; index += 1) {
        expect(board.columns[index].top).toBeGreaterThanOrEqual(board.columns[index - 1].bottom - 1);
      }

      // The document itself must not scroll sideways either.
      expect(board.pageScrollWidth).toBeLessThanOrEqual(board.pageClientWidth + 1);
    }
  });

  test('a long task title is clipped inside its card instead of widening the column', async ({ page }) => {
    await mockBoardTasks(page);
    const board = await openBoardAtWidth(page, 320);

    const title = page.locator(`[data-testid="task-card"][data-id="${PROBE_TASK_ID}"] p.truncate`);
    await expect(title).toBeVisible();

    const details = await title.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        text: element.textContent ?? '',
        whiteSpace: getComputedStyle(element).whiteSpace,
        textOverflow: getComputedStyle(element).textOverflow,
        overflow: getComputedStyle(element).overflow,
        // scrollWidth > clientWidth proves the text is cut, not wrapped.
        clipped: element.scrollWidth > element.clientWidth,
        right: Math.round(rect.right),
        left: Math.round(rect.left),
      };
    });

    expect(details.text).toBe(LONG_TITLE);
    expect(details.whiteSpace).toBe('nowrap');
    expect(details.textOverflow).toBe('ellipsis');
    expect(details.overflow).toBe('hidden');
    expect(details.clipped).toBe(true);
    expect(details.right).toBeLessThanOrEqual(board.boardClientWidth + 1);
  });

  test('the status strip reaches a column below the fold without sideways scrolling', async ({ page }) => {
    await mockBoardTasks(page);
    const board = await openBoardAtWidth(page, 390);

    // A stacked board has no sideways scroll, so the hint that only makes sense
    // for a horizontally scrolling board must not appear.
    await expect(page.getByTestId('board-scroll-hint')).toHaveCount(0);

    const targetState = BOARD_STATES[BOARD_STATES.length - 1];
    const stripItem = page.locator(`[data-testid="kanban-nav-item"][data-state="${targetState}"]`);
    const column = page.locator(`[data-testid="kanban-column"][data-state="${targetState}"]`);

    await stripItem.click();
    await expect(column).toBeInViewport({ timeout: 10_000 });

    const after = await measureBoard(page);
    // focusColumn() must use the page scroll on a stacked board, not try to move
    // a board that cannot scroll sideways.
    expect(after.boardScrollLeft).toBe(board.boardScrollLeft);
    expect(after.boardScrollWidth).toBeLessThanOrEqual(after.boardClientWidth + 1);

    const columnRect = await column.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, width: rect.width };
    });
    expect(columnRect.top).toBeLessThan(720);
    expect(columnRect.bottom).toBeGreaterThan(columnRect.top);
    expect(columnRect.width).toBeLessThanOrEqual(after.boardClientWidth + 1);
  });

  test('drag and drop still moves a card at phone width', async ({ page }) => {
    const mock = await mockBoardTasks(page);
    await page.setViewportSize({ width: 390, height: 720 });
    await page.goto('/backlog');

    const card = page.locator(`[data-testid="task-card"][data-id="${PROBE_TASK_ID}"]`);
    const target = page.locator('[data-testid="kanban-column"][data-state="READY"]');
    await expect(card).toBeVisible();

    // The drag is driven with dispatched DragEvents so the same assertion works
    // in the WebKit mobile project, where a mouse-driven HTML5 drag is not
    // reliable. The handlers exercised are the ones the board uses.
    const started = await page.evaluate((probeId) => {
      const element = document.querySelector(`[data-testid="task-card"][data-id="${probeId}"]`);
      if (!element) return false;
      const dataTransfer = new DataTransfer();
      element.dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true }));
      return true;
    }, PROBE_TASK_ID);
    expect(started).toBe(true);

    // React has to re-render before the drop: handleDrop reads the dragged id
    // from the component state that dragstart just set.
    await expect(card).toHaveClass(/ring-2/);
    await expect(target).toHaveClass(/border-primary\/50/);

    await page.evaluate((probeId) => {
      const column = document.querySelector('[data-testid="kanban-column"][data-state="READY"]');
      const dragged = document.querySelector(`[data-testid="task-card"][data-id="${probeId}"]`);
      const dataTransfer = new DataTransfer();
      column!.dispatchEvent(new DragEvent('dragover', { dataTransfer, bubbles: true }));
      column!.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
      dragged!.dispatchEvent(new DragEvent('dragend', { dataTransfer, bubbles: true }));
    }, PROBE_TASK_ID);

    await expect(
      page.locator(`[data-testid="kanban-column"][data-state="READY"] [data-testid="task-card"][data-id="${PROBE_TASK_ID}"]`),
    ).toBeVisible({ timeout: 10_000 });

    expect(mock.patches).toEqual([{ id: PROBE_TASK_ID, body: { state: 'READY' }}]);

    const board = await measureBoard(page);
    expect(board.boardScrollWidth).toBeLessThanOrEqual(board.boardClientWidth + 1);
  });

  test('the desktop row keeps 260px columns and sideways scrolling', async ({ page }) => {
    await mockBoardTasks(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/backlog');
    await expect(page.locator('#kanban-board')).toBeVisible();
    await expect(page.locator('[data-testid="task-card"]')).toHaveCount(9);

    const board = await measureBoard(page);

    expect(board.columns.length).toBe(BOARD_STATES.length);
    for (const column of board.columns) {
      expect(Math.abs(column.top - board.columns[0].top)).toBeLessThanOrEqual(1);
      expect(column.width).toBeGreaterThanOrEqual(260);
    }

    // Nine 260px columns cannot fit in 1440px, so the board still scrolls sideways.
    expect(board.boardScrollWidth).toBeGreaterThanOrEqual(BOARD_STATES.length * 260);
    expect(board.boardScrollWidth).toBeGreaterThan(board.boardClientWidth);
    await expect(page.getByTestId('board-scroll-hint')).toBeVisible();
  });
});

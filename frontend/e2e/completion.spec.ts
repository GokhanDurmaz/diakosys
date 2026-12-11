import { test, expect, type Page } from '@playwright/test';

/**
 * Phase 2G completion workflow E2E.
 *
 * Closing a task permanently changes a row: the task leaves the active board, a
 * transition event carrying the result note is appended, and the task enters the
 * completed history. Because every test here mutates the store, the whole suite
 * runs serially against one fixture database per Playwright project (see
 * e2e/completion-fixture-server.ts) so a test never observes another test's
 * half-applied change, and so Overview/Backlog keep asserting exact counts
 * against their own untouched fixture.
 *
 * The fixture is the Phase 2F seed, whose DONE rows carry persisted result notes
 * in both `task_events.detail` and `execution_metadata.completionNote`.
 */

const FIXTURE_BY_PROJECT: Record<string, string> = {
  'chromium desktop': 'http://127.0.0.1:3107',
  'chromium laptop': 'http://127.0.0.1:3108',
  mobile: 'http://127.0.0.1:3109',
};

function fixtureApi(): string {
  const projectName = test.info().project?.name;
  const base = FIXTURE_BY_PROJECT[projectName ?? ''];
  if (!base) {
    throw new Error(`no completion fixture is configured for project "${projectName}"`);
  }
  return base;
}

async function useFixtureApi(page: Page): Promise<string> {
  const base = fixtureApi();
  await page.route('http://localhost:5173/api/**', (route) => {
    const url = new URL(route.request().url());
    route.continue({ url: `${base}${url.pathname}${url.search}` });
  });
  return base;
}

async function apiJson(page: Page, base: string, path: string): Promise<unknown> {
  const response = await page.request.get(`${base}${path}`);
  expect(response.ok()).toBeTruthy();
  return response.json();
}

/**
 * Create a task through the API and walk it to a completable state, so each
 * completion test works on a row it owns instead of a seeded fixture row.
 */
async function completableTask(
  page: Page,
  base: string,
  title: string,
): Promise<{ id: string; title: string }> {
  const created = await page.request.post(`${base}/api/tasks`, {
    data: { title, description: 'created by the completion suite', priority: 2 },
  });
  expect(created.ok()).toBeTruthy();
  const task = (await created.json()) as { id: string; title: string };

  for (const state of ['BACKLOG', 'READY', 'IN_PROGRESS']) {
    const transition = await page.request.patch(`${base}/api/tasks/${task.id}`, {
      data: { state },
    });
    expect(transition.ok()).toBeTruthy();
  }

  return task;
}

async function openBacklog(page: Page): Promise<void> {
  await page.goto('/backlog');
  await expect(page.getByRole('heading', { name: 'Backlog', level: 1 })).toBeVisible();
  await expect(page.locator('#kanban-board')).toBeVisible();
  await expect(page.locator('[data-testid="task-card"]').first()).toBeVisible({ timeout: 15_000 });
}

/** Open the drawer for one task and wait until its details are rendered. */
async function openDrawer(page: Page, taskId: string): Promise<ReturnType<typeof page.locator>> {
  await page.goto(`/backlog?task=${taskId}`);
  const drawer = page.locator('[data-testid="task-drawer"]');
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  await expect(drawer.locator('h2')).toBeVisible({ timeout: 10_000 });
  return drawer;
}

/** The drawer is a full-width overlay on mobile, so close it before touching the page. */
async function closeDrawer(page: Page): Promise<void> {
  await page.locator('[data-testid="task-drawer-close"]').click();
  await expect(page.locator('[data-testid="task-drawer"]')).toHaveCount(0);
}

test.describe.serial('Completion workflow and completed history', () => {
  test('the board has no Done column and the history lists the closed tasks', async ({ page }) => {
    const base = await useFixtureApi(page);
    await openBacklog(page);

    await expect(page.locator('[data-testid="kanban-column"][data-state="DONE"]')).toHaveCount(0);

    const completed = (await apiJson(page, base, '/api/tasks?state=DONE&limit=1000')) as {
      total: number;
      items: { id: string; completionNote: string | null }[];
    };

    await expect(page.getByTestId('completed-total')).toContainText(`${completed.total} completed task`, {
      timeout: 10_000,
    });
    await expect(page.locator('[data-testid="completed-task"]')).toHaveCount(completed.items.length, {
      timeout: 10_000,
    });

    // Rows with a persisted note render it; rows without one say so instead of
    // rendering an empty or invented value.
    const notes = await page.locator('[data-testid="completed-note"]').allTextContents();
    const persisted = completed.items.filter((item) => typeof item.completionNote === 'string').length;
    expect(notes.filter((note) => note.startsWith('Result:')).length).toBe(persisted);
    expect(notes.filter((note) => note === 'No result note recorded.').length).toBe(
      completed.items.length - persisted,
    );
  });

  test('board badges plus the completed history equal the authoritative total', async ({ page }) => {
    const base = await useFixtureApi(page);
    await openBacklog(page);

    const analytics = (await apiJson(page, base, '/api/analytics/tasks')) as {
      totals: { allTasks: number };
    };
    const completed = (await apiJson(page, base, '/api/tasks?state=DONE&limit=1000')) as { total: number };

    const badgeSum = await page
      .locator('[data-testid="kanban-column-count"]')
      .allTextContents()
      .then((texts) => texts.reduce((sum, text) => sum + Number(text), 0));

    // A completed task is counted once, in the history, never on the board.
    expect(badgeSum + completed.total).toBe(analytics.totals.allTasks);
  });

  test('the drawer refuses an empty note and the task stays active', async ({ page }) => {
    const base = await useFixtureApi(page);
    const task = await completableTask(page, base, 'Completion guard task');

    const drawer = await openDrawer(page, task.id);

    await drawer.getByTestId('completion-note').fill('   ');
    await drawer.getByTestId('complete-task').click();

    await expect(drawer.getByTestId('completion-error')).toContainText('result note is required');

    const detail = (await (await page.request.get(`${base}/api/tasks/${task.id}`)).json()) as {
      status: string;
    };
    expect(detail.status).toBe('IN_PROGRESS');

    await closeDrawer(page);
    await expect(page.locator(`[data-testid="task-card"][data-id="${task.id}"]`)).toBeVisible();
  });

  test('the API rejects a whitespace-only note with 400', async ({ page }) => {
    const base = await useFixtureApi(page);
    const task = await completableTask(page, base, 'Whitespace note guard');

    const response = await page.request.post(`${base}/api/tasks/${task.id}/complete`, {
      data: { note: '   \n ' },
    });
    expect(response.status()).toBe(400);
    const body = (await response.json()) as { message: string };
    expect(body.message.toLowerCase()).toContain('note');

    const detail = (await (await page.request.get(`${base}/api/tasks/${task.id}`)).json()) as {
      status: string;
    };
    expect(detail.status).toBe('IN_PROGRESS');
  });

  test('a task that never entered the pipeline cannot be completed', async ({ page }) => {
    const base = await useFixtureApi(page);
    const created = await page.request.post(`${base}/api/tasks`, {
      data: { title: 'Never started task', description: '', priority: 1 },
    });
    expect(created.ok()).toBeTruthy();
    const task = (await created.json()) as { id: string };

    const response = await page.request.post(`${base}/api/tasks/${task.id}/complete`, {
      data: { note: 'closed without starting' },
    });
    expect(response.status()).toBe(409);

    const drawer = await openDrawer(page, task.id);
    await expect(drawer.getByTestId('completion-unavailable')).toContainText('cannot be completed yet');
    await expect(drawer.getByTestId('complete-task')).toHaveCount(0);
  });

  test('the note is stored, the card leaves the board and the history shows it', async ({ page }) => {
    const base = await useFixtureApi(page);
    const task = await completableTask(page, base, 'Task closed with a result note');
    const note = 'Result: the guard is covered by both a backend and a browser test';

    const drawer = await openDrawer(page, task.id);

    await drawer.getByTestId('completion-note').fill(note);
    await drawer.getByTestId('complete-task').click();

    await expect(drawer.getByTestId('completion-record')).toBeVisible({ timeout: 10_000 });
    await expect(drawer.getByTestId('completion-note-value')).toContainText(note);

    // The note is persisted in the database, not kept in component state.
    const detail = (await (await page.request.get(`${base}/api/tasks/${task.id}`)).json()) as {
      status: string;
      executionMetadata: { completionNote?: string };
      events: { eventType: string; toState: string | null; detail: string | null }[];
    };
    expect(detail.status).toBe('DONE');
    expect(detail.executionMetadata.completionNote).toBe(note);

    const closing = detail.events.filter(
      (event) => event.eventType === 'transition' && event.toState === 'DONE',
    );
    expect(closing.length).toBe(1);
    expect(closing[0].detail).toBe(note);

    // The card is gone from the active board right after the completion.
    await expect(page.locator(`[data-testid="task-card"][data-id="${task.id}"]`)).toHaveCount(0, {
      timeout: 10_000,
    });

    // And a server-side refetch confirms the board never returns it again.
    await closeDrawer(page);
    await page.getByTestId('backlog-refresh').click();
    await expect(page.locator(`[data-testid="task-card"][data-id="${task.id}"]`)).toHaveCount(0, {
      timeout: 10_000,
    });

    await expect(page.locator(`[data-testid="completed-task"][data-id="${task.id}"]`)).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      page.locator(
        `[data-testid="completed-task"][data-id="${task.id}"] [data-testid="completed-note"]`,
      ),
    ).toContainText(note);
  });

  test('a completed task shows its note and no completion form', async ({ page }) => {
    const base = await useFixtureApi(page);
    const list = (await apiJson(page, base, '/api/tasks?state=DONE&limit=1000')) as {
      items: { id: string; completionNote: string | null }[];
    };
    const task = list.items.find((item) => typeof item.completionNote === 'string');
    expect(task).toBeTruthy();

    const drawer = await openDrawer(page, task!.id);

    await expect(drawer.getByTestId('completion-record')).toBeVisible();
    await expect(drawer.getByTestId('completion-note-value')).toContainText(task!.completionNote!);
    await expect(drawer.getByTestId('completion-note')).toHaveCount(0);
  });

  test('searching the history filters through the endpoint', async ({ page }) => {
    const base = await useFixtureApi(page);
    const task = await completableTask(page, base, 'Distinctive history search task');
    const response = await page.request.post(`${base}/api/tasks/${task.id}/complete`, {
      data: { note: 'Result: distinctive search probe closed' },
    });
    expect(response.ok()).toBeTruthy();

    await page.goto('/backlog');
    await expect(page.getByTestId('completed-total')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('completed-search').fill('Distinctive history');
    await expect(page.locator('[data-testid="completed-task"]')).toHaveCount(1, { timeout: 10_000 });
    await expect(page.locator(`[data-testid="completed-task"][data-id="${task.id}"]`)).toBeVisible();

    await page.getByTestId('completed-search').fill('nothing-matches-this-text');
    await expect(page.getByTestId('completed-empty')).toContainText('No completed tasks match');
  });

  test('the next page of history is fetched from the endpoint, not sliced in the browser', async ({ page }) => {
    const historyRequests: { limit: number; offset: number; q: string }[] = [];
    const now = new Date().toISOString();
    const stubCompleted = Array.from({ length: 25 }, (_, index) => ({
      id: `stub_done_${index}`,
      title: `Stub completed task ${index}`,
      description: '',
      priority: 0,
      status: 'DONE',
      state: 'DONE',
      createdAt: now,
      updatedAt: now,
      completionNote: `Stub result note ${index}`,
      events: [],
    }));

    const base = fixtureApi();
    await page.route('http://localhost:5173/api/tasks*', (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('state') !== 'DONE') {
        route.continue({ url: `${base}${url.pathname}${url.search}` });
        return;
      }

      const limit = Number(url.searchParams.get('limit') ?? 20);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      historyRequests.push({ limit, offset, q });

      const matching =
        q === ''
          ? stubCompleted
          : stubCompleted.filter((item) => item.title.toLowerCase().includes(q));

      route.fulfill({
        status: 200,
        json: {
          items: matching.slice(offset, offset + limit),
          total: matching.length,
          limit,
          offset,
        },
      });
    });
    await page.route('http://localhost:5173/api/events', (route) =>
      route.continue({ url: `${base}/api/events` }),
    );

    await page.goto('/backlog');
    await expect(page.getByTestId('completed-total')).toContainText('25 completed tasks', {
      timeout: 10_000,
    });
    await expect(page.locator('[data-testid="completed-task"]')).toHaveCount(20, { timeout: 10_000 });

    await page.getByTestId('completed-next').click();
    await expect(page.locator('[data-testid="completed-task"]')).toHaveCount(5, { timeout: 10_000 });

    expect(historyRequests.some((request) => request.offset === 20 && request.limit === 20)).toBe(true);
    expect(historyRequests.every((request) => request.limit === 20)).toBe(true);
  });
});

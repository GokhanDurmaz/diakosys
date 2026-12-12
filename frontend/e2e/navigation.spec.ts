import { test, expect, type Page } from '@playwright/test';

/**
 * Phase 2G global navigation E2E.
 *
 * Every Playwright project runs against its own fixture backend (see
 * e2e/navigation-fixture-server.ts), so the notification panel only ever sees
 * events published by that project's own fixture database. Search results come
 * from the Phase 2F seed data, which is identical in every fixture.
 */

const FIXTURE_BY_PROJECT: Record<string, string> = {
  'chromium desktop': 'http://127.0.0.1:3104',
  'chromium laptop': 'http://127.0.0.1:3105',
  mobile: 'http://127.0.0.1:3106',
};

function fixtureApi(): string {
  const projectName = test.info().project?.name;
  const base = FIXTURE_BY_PROJECT[projectName ?? ''];
  if (!base) {
    throw new Error(`no navigation fixture is configured for project "${projectName}"`);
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

/**
 * Vite injects the stylesheet from the JS bundle, so a layout measurement taken
 * straight after `goto` can still see an unstyled header. Waiting for a header
 * control proves React and the CSS are in place before anything is measured.
 */
async function waitForHeader(page: Page): Promise<void> {
  await expect(page.getByTestId('connection-status')).toBeVisible({ timeout: 15_000 });
}

/**
 * The shortcut listener is attached by a React effect, so a key press can land
 * before the effect has run. Retrying the press is a stability measure for the
 * parallel fixture runs, not a change to the behaviour being tested: the panel
 * must still open through the Cmd/Ctrl+K shortcut.
 */
async function openSearch(page: Page) {
  await waitForHeader(page);

  const input = page.getByLabel('Search tasks');
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await page.keyboard.press('Control+k');
    if (await input.isVisible({ timeout: 3_000 })) return input;
  }

  await expect(input).toBeVisible({ timeout: 10_000 });
  return input;
}

test.describe.serial('Global navigation search', () => {
  test('the keyboard shortcut opens search and typing returns real task results', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('Phase 2F task 12');

    const results = page.getByTestId('search-results');
    await expect(results).toBeVisible({ timeout: 10_000 });
    await expect(results.getByTestId('search-result').first()).toContainText('Phase 2F task 12');

    // The search really hit the task endpoint instead of filtering a local list.
    await expect(results.getByTestId('search-result').first()).toContainText('BACKLOG');
  });

  test('search results link to the task in the backlog', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('Phase 2F task 5');
    await expect(page.getByTestId('search-results')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('search-result').first().click();
    await expect(page.url()).toContain('/backlog?task=p2f_task_5');
    await expect(page.getByTestId('task-drawer')).toBeVisible();
    await expect(page.getByTestId('task-drawer').locator('h2')).toContainText('Phase 2F task 5');
  });

  test('no match renders an empty state, not a silent panel', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('totally-not-a-task-xyz');

    await expect(page.getByTestId('search-empty')).toContainText('No tasks match');
  });

  test('a failing search request is reported as an error', async ({ page }) => {
    const base = await useFixtureApi(page);
    await page.route('http://localhost:5173/api/tasks*', (route) => {
      if (route.request().url().includes('q=')) {
        route.fulfill({
          status: 500,
          json: { statusCode: 500, error: 'Internal Server Error', message: 'Search backend unavailable' },
        });
        return;
      }
      const url = new URL(route.request().url());
      route.continue({ url: `${base}${url.pathname}${url.search}` });
    });
    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('Phase 2F');

    await expect(page.getByTestId('search-error')).toContainText('Search backend unavailable');
  });

  test('every returned record contains every word of the query', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');

    const input = await openSearch(page);
    // Repeated whitespace has to behave like a single space.
    await input.fill('Phase   2F   task   12');

    const results = page.getByTestId('search-results');
    await expect(results).toBeVisible({ timeout: 10_000 });
    await expect(results.getByTestId('search-loading')).toHaveCount(0);

    const titles = await results.getByTestId('search-result').allTextContents();
    expect(titles.length).toBeGreaterThan(0);

    for (const title of titles) {
      const haystack = title.toLowerCase();
      for (const word of ['phase', '2f', 'task', '12']) {
        expect(haystack, `unrelated record returned for "Phase 2F task 12": ${title}`).toContain(word);
      }
    }
  });

  test('a search reports a loading state before its results arrive', async ({ page }) => {
    const base = await useFixtureApi(page);

    // Delay the search response so the loading state is observable instead of
    // being replaced by the results before it can be read.
    await page.route('http://localhost:5173/api/tasks*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has('q')) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      route.continue({ url: `${base}${url.pathname}${url.search}` });
    });
    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('Phase 2F task 12');

    await expect(page.getByTestId('search-loading')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId('search-result').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('search-loading')).toHaveCount(0);
  });

  test('a query with more than ten matches is limited to ten after filtering', async ({ page }) => {
    const base = await useFixtureApi(page);
    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('Phase 2F task');

    const results = page.getByTestId('search-results');
    await expect(results).toBeVisible({ timeout: 10_000 });
    await expect(results.getByTestId('search-result')).toHaveCount(10);

    // The panel shows one page; the server reports how many records matched.
    const response = await page.request.get(`${base}/api/tasks?q=Phase%202F%20task&limit=10`);
    const body = (await response.json()) as { items: unknown[]; total: number };
    expect(body.total).toBeGreaterThan(10);
    expect(body.items.length).toBe(10);
  });

  test('an empty or whitespace-only query never lists unrelated tasks', async ({ page }) => {
    const base = await useFixtureApi(page);
    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('Phase 2F task 12');
    await expect(page.getByTestId('search-result').first()).toBeVisible({ timeout: 10_000 });

    await input.fill('   ');
    await expect(page.getByTestId('search-results')).toHaveCount(0);

    // The same contract is enforced by the API: a blank query is not "return
    // every task".
    const response = await page.request.get(`${base}/api/tasks?q=%20%20&limit=10`);
    const body = (await response.json()) as { items: unknown[]; total: number };
    expect(body.total).toBe(0);
    expect(body.items).toEqual([]);
  });

  test('a slower response for an older query cannot overwrite a newer one', async ({ page }) => {
    const base = await useFixtureApi(page);
    let delayFirstQuery = true;

    await page.route('http://localhost:5173/api/tasks*', async (route) => {
      const url = new URL(route.request().url());
      if (delayFirstQuery && url.searchParams.get('q') === 'Phase 2F') {
        delayFirstQuery = false;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      route.continue({ url: `${base}${url.pathname}${url.search}` });
    });

    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('Phase 2F');
    // Give the first request time to reach the fixture before the query changes.
    await page.waitForTimeout(400);
    await input.fill('Phase 2F task 12');

    const results = page.getByTestId('search-results');
    await expect(results).toBeVisible({ timeout: 10_000 });

    // The stale "Phase 2F" page (40+ tasks) arrives after the refined query. It
    // must not replace the single matching record.
    await expect(results.getByTestId('search-result')).toHaveCount(1, { timeout: 15_000 });
    await page.waitForTimeout(1500);
    await expect(results.getByTestId('search-result')).toHaveCount(1);
    await expect(results.getByTestId('search-result').first()).toContainText('Phase 2F task 12');
  });

  test('Escape closes the search panel', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');

    await openSearch(page);
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Search tasks')).toHaveCount(0);
  });

  test('the header keeps search and notifications inside the viewport', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');
    await waitForHeader(page);
    const viewportWidth = await page.evaluate(() => window.innerWidth);

    const headerOverflows = await page.evaluate(() => {
      const header = document.querySelector('header');
      if (!header) return true;
      return header.scrollWidth > header.clientWidth;
    });
    expect(headerOverflows).toBe(false);

    const input = await openSearch(page);
    await input.fill('Phase 2F task 12');
    await expect(page.getByTestId('search-results')).toBeVisible({ timeout: 10_000 });

    const searchBox = await input.boundingBox();
    expect(searchBox).not.toBeNull();
    expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(viewportWidth);

    const panel = await page.getByTestId('search-results').boundingBox();
    expect(panel.x + panel.width).toBeLessThanOrEqual(viewportWidth);

    await page.keyboard.press('Escape');
    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notifications-panel')).toBeVisible();
    const notificationsPanel = await page.getByTestId('notifications-panel').boundingBox();
    expect(notificationsPanel.x + notificationsPanel.width).toBeLessThanOrEqual(viewportWidth);
  });
});

test.describe.serial('Global notifications', () => {
  test('live events reach the notification panel and the unread badge', async ({ page }) => {
    const base = await useFixtureApi(page);
    await page.goto('/overview');

    // The header must be connected before events can arrive. The badge text is
    // shortened on phones, so the connection state is asserted through the
    // data-status attribute instead of the message string.
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'connected', { timeout: 20_000 });

    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notifications-panel')).toBeVisible();

    // A real task created through the fixture API publishes a task.created event.
    const response = await page.request.post(`${base}/api/tasks`, {
      data: { title: 'Notification probe task' },
    });
    expect(response.ok()).toBeTruthy();

    await expect(page.getByTestId('notification-item').first()).toContainText('Task created: Notification probe task', { timeout: 15_000 });
    await expect(page.getByTestId('notifications-count')).toBeVisible();

    await page.getByTestId('notifications-mark-read').click();
    await expect(page.getByTestId('notifications-count')).toHaveCount(0);
  });
});

/**
 * Phase 2H: consistent dismissal of the header popovers.
 *
 * Search, notifications and theme all share one dismissal rule: a click
 * anywhere outside the open panel closes it, Escape closes it, and opening one
 * panel closes the other so two overlays never compete for the same space.
 */
test.describe.serial('Header popover dismissal', () => {
  async function openNotifications(page: Page) {
    await waitForHeader(page);
    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notifications-panel')).toBeVisible();
  }

  /**
   * A header element that is not part of any panel: clicking it is an outside
   * click for the open popover but does not navigate or trigger anything else.
   */
  async function clickOutside(page: Page): Promise<void> {
    await page.getByTestId('connection-status').click();
  }

  test('a click outside the notifications panel closes it', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');
    await openNotifications(page);

    await clickOutside(page);
    await expect(page.getByTestId('notifications-panel')).toHaveCount(0);
  });

  test('Escape closes the notifications panel', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');
    await openNotifications(page);

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('notifications-panel')).toHaveCount(0);
  });

  test('the notifications trigger closes the panel when clicked again', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');
    await openNotifications(page);

    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notifications-panel')).toHaveCount(0);
  });

  test('a click outside the theme panel and Escape both close it', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');
    await waitForHeader(page);

    await page.getByTestId('theme-trigger').click();
    await expect(page.getByTestId('theme-panel')).toBeVisible();

    await clickOutside(page);
    await expect(page.getByTestId('theme-panel')).toHaveCount(0);

    await page.getByTestId('theme-trigger').click();
    await expect(page.getByTestId('theme-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('theme-panel')).toHaveCount(0);
  });

  test('opening one header panel closes the other', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');

    const searchInput = await openSearch(page);
    await page.getByTestId('theme-trigger').click();
    await expect(page.getByTestId('theme-panel')).toBeVisible();
    await expect(searchInput).toHaveCount(0);

    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notifications-panel')).toBeVisible();
    await expect(page.getByTestId('theme-panel')).toHaveCount(0);
  });

  test('Escape closes the search panel from the keyboard', async ({ page }) => {
    await useFixtureApi(page);
    await page.goto('/overview');

    const input = await openSearch(page);
    await input.fill('Phase 2F task 12');
    await expect(page.getByTestId('search-results')).toBeVisible({ timeout: 10_000 });

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('search-results')).toHaveCount(0);
    await expect(input).toHaveCount(0);
  });
});

/**
 * Phase 2H: notification read state is a column on the persisted event rows, so
 * "mark all read" survives a reload and an SSE reconnect, and only events
 * published afterwards come back as unread.
 */
test.describe.serial('Notification read state persistence', () => {
  test('mark all read is stored server side and a reload keeps the badge clear', async ({ page }) => {
    const base = await useFixtureApi(page);

    const notificationRequests: string[] = [];
    await page.route('http://localhost:5173/api/notifications*', (route) => {
      const url = new URL(route.request().url());
      notificationRequests.push(`${url.pathname}${url.search}`);
      route.continue({ url: `${base}${url.pathname}${url.search}` });
    });

    await page.goto('/overview');
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'connected', { timeout: 20_000 });

    const created = await page.request.post(`${base}/api/tasks`, { data: { title: 'Read state persistence probe' } });
    expect(created.ok()).toBeTruthy();

    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notification-item').first()).toContainText('Read state persistence probe', { timeout: 15_000 });
    await expect(page.getByTestId('notifications-count')).toBeVisible();

    await page.getByTestId('notifications-mark-read').click();
    await expect(page.getByTestId('notifications-count')).toHaveCount(0);

    // The read state lives in the store, not in the browser.
    const persisted = (await (await page.request.get(`${base}/api/notifications?limit=50`)).json()) as {
      unread: number;
      items: { readAt: number | null }[];
    };
    expect(persisted.unread).toBe(0);
    expect(persisted.items.length).toBeGreaterThan(0);
    expect(persisted.items.every((item) => item.readAt !== null)).toBe(true);

    await page.reload();
    await waitForHeader(page);
    await expect(page.getByTestId('notifications-count')).toHaveCount(0);

    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notifications-panel')).toBeVisible();
    await expect(page.getByTestId('notifications-mark-read')).toHaveCount(0);
    expect(await page.locator('[data-testid="notification-item"][data-unread="true"]').count()).toBe(0);

    // The panel is rebuilt from the persisted list on every page load.
    expect(notificationRequests.some((path) => path.startsWith('/api/notifications'))).toBe(true);
  });

  test('an event published after the mark-all-read transaction is unread again', async ({ page }) => {
    const base = await useFixtureApi(page);

    const marked = await page.request.post(`${base}/api/notifications/mark-read`, { data: {} });
    expect(marked.ok()).toBeTruthy();
    const markResult = (await marked.json()) as { unread: number };
    expect(markResult.unread).toBe(0);

    await page.goto('/overview');
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'connected', { timeout: 20_000 });
    await expect(page.getByTestId('notifications-count')).toHaveCount(0);

    const created = await page.request.post(`${base}/api/tasks`, { data: { title: 'Published after read probe' } });
    expect(created.ok()).toBeTruthy();

    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notification-item').first()).toContainText('Published after read probe', { timeout: 15_000 });
    await expect(page.getByTestId('notifications-count')).toBeVisible();
    await expect(page.locator('[data-testid="notification-item"][data-unread="true"]').first()).toBeVisible();

    // Nothing that was read before turns unread again.
    const readRows = await page.locator('[data-testid="notification-item"][data-unread="false"]').count();
    expect(readRows).toBeGreaterThan(0);
  });

  test('the live stream skips the historical replay so read events are not re-added', async ({ page }) => {
    const base = await useFixtureApi(page);

    const streamRequests: string[] = [];
    await page.route('http://localhost:5173/api/events*', (route) => {
      streamRequests.push(route.request().url());
      const url = new URL(route.request().url());
      route.continue({ url: `${base}${url.pathname}${url.search}` });
    });

    await page.goto('/overview');
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'connected', { timeout: 20_000 });

    expect(streamRequests.length).toBeGreaterThan(0);
    for (const url of streamRequests) {
      expect(new URL(url).searchParams.get('live')).toBe('1');
    }
  });
});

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

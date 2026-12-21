import { test, expect, type Page } from '@playwright/test';

/**
 * Header breadcrumb regression suite.
 *
 * The fixture API is used for all `/api` requests so the suite does not depend
 * on the developer's live database. The execution-detail fixture response is
 * local to the test; the breadcrumb assertions are rendered by React Router and
 * do not require backend records.
 */

const FIXTURE_BY_PROJECT: Record<string, string> = {
  'chromium desktop': 'http://127.0.0.1:3104',
  'chromium laptop': 'http://127.0.0.1:3105',
  mobile: 'http://127.0.0.1:3106',
};

const EXECUTION_FIXTURE = {
  id: 'e2e-execution',
  startedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_120_000,
  status: 'completed',
  areasTotal: 2,
  areasCompleted: 2,
  rawProposals: 3,
  accepted: 1,
  rejected: 2,
  error: null,
  model: 'e2e-model',
};

function fixtureBase(): string {
  const base = FIXTURE_BY_PROJECT[test.info().project?.name ?? ''];
  if (!base) {
    throw new Error(`no breadcrumb fixture is configured for project "${test.info().project?.name}"`);
  }
  return base;
}

async function useFixtureApi(page: Page): Promise<void> {
  const base = fixtureBase();

  // Route by pathname rather than a fixed origin so the suite stays
  // deterministic at any baseURL (isolated verification servers run on
  // ports other than the default dev server).
  await page.route((requestUrl) => requestUrl.pathname.startsWith('/api/'), (route) => {
    const url = new URL(route.request().url());

    if (url.pathname === '/api/executions/e2e-execution') {
      route.fulfill({ status: 200, json: EXECUTION_FIXTURE });
      return;
    }

    if (url.pathname.startsWith('/api/executions/')) {
      route.fulfill({
        status: 404,
        json: {
          statusCode: 404,
          error: 'Not Found',
          message: `Discovery run ${url.pathname.split('/').pop()} not found`,
        },
      });
      return;
    }

    route.continue({ url: `${base}${url.pathname}${url.search}` });
  });
}

async function waitForHeader(page: Page): Promise<void> {
  await expect(page.getByTestId('connection-status')).toBeVisible({ timeout: 15_000 });
}

function isMobileProject(): boolean {
  return test.info().project?.name === 'mobile';
}

async function assertBreadcrumb(page: Page, expectedLabels: string[], currentLabel: string): Promise<void> {
  const breadcrumbRoot = page.getByTestId('breadcrumbs');
  const breadcrumb = page.getByTestId('breadcrumb');

  await expect(breadcrumbRoot).toBeVisible();
  await expect(breadcrumbRoot.getByText('Diakosys')).toBeVisible();

  if (isMobileProject()) {
    await expect(breadcrumb).toBeHidden();
    return;
  }

  await expect(breadcrumb).toBeVisible();

  for (const label of expectedLabels) {
    await expect(breadcrumb.getByRole('link', { name: label, exact: true })).toBeVisible();
  }

  const current = breadcrumb.getByTestId('breadcrumb-current');
  await expect(current).toHaveText(currentLabel);
  await expect(current).toHaveAttribute('aria-current', 'page');
  await expect(current.locator('a')).toHaveCount(0);
}

async function setTheme(page: Page, theme: 'dark' | 'light'): Promise<void> {
  await page.evaluate((value) => localStorage.setItem('diakosys-theme', value), theme);
  await page.reload();
  await waitForHeader(page);
  await expect(page.locator('html')).toHaveClass(new RegExp(theme));
}

const primaryRoutes: Array<{ path: string; title: string }> = [
  { path: '/overview', title: 'Overview' },
  { path: '/backlog', title: 'Backlog' },
  { path: '/workflow', title: 'Workflow' },
  { path: '/executions', title: 'Executions' },
  { path: '/agents', title: 'Agents' },
  { path: '/analytics', title: 'Analytics' },
  { path: '/events', title: 'Events' },
  // The Settings index redirects to its first section, so the primary-route
  // probe visits that section and reads its breadcrumb.
  { path: '/settings/projects', title: 'Projects' },
];

test.describe('Dynamic header breadcrumbs', () => {
  test.beforeEach(async ({ page }) => {
    await useFixtureApi(page);
  });

  test('the root redirect shows the dashboard breadcrumb', async ({ page }) => {
    await page.goto('/');
    await page.waitForURL('/overview');
    await waitForHeader(page);

    await assertBreadcrumb(page, ['Dashboard'], 'Overview');
    if (!isMobileProject()) {
      await expect(page.getByTestId('breadcrumb').getByRole('link', { name: 'Dashboard', exact: true }))
        .toHaveAttribute('href', '/overview');
    }
  });

  test('each primary navigation page labels the current segment correctly', async ({ page }) => {
    for (const route of primaryRoutes) {
      await page.goto(route.path);
      await waitForHeader(page);
      await assertBreadcrumb(page, ['Dashboard'], route.title);
    }
  });

  test('a direct nested URL produces the nested breadcrumb trail', async ({ page }) => {
    await page.goto('/executions/e2e-execution');
    await waitForHeader(page);

    await expect(page.getByTestId('execution-detail-page').locator('h1')).toContainText('e2e-execution');
    await assertBreadcrumb(page, ['Dashboard', 'Executions'], 'Execution e2e-execution');
  });

  test('nested parent breadcrumb links navigate to the parent route', async ({ page }) => {
    await page.goto('/executions/e2e-execution');
    await waitForHeader(page);

    if (isMobileProject()) {
      test.skip();
    }

    await page.getByTestId('breadcrumb').getByRole('link', { name: 'Executions', exact: true }).click();
    await expect(page.url()).toContain('/executions');
    await waitForHeader(page);
    await assertBreadcrumb(page, ['Dashboard'], 'Executions');
  });

  test('unknown routes display a non-misleading breadcrumb', async ({ page }) => {
    await page.goto('/not-a-real-page');
    await waitForHeader(page);

    await expect(page.getByTestId('not-found-page').locator('h1')).toContainText('Page not found');
    await assertBreadcrumb(page, [], 'Not found');

    if (!isMobileProject()) {
      const breadcrumb = page.getByTestId('breadcrumb');
      await expect(breadcrumb.getByRole('link', { name: 'Overview', exact: true })).toHaveCount(0);
    }
  });

  test('browser back and forward update the breadcrumb', async ({ page }) => {
    if (isMobileProject()) {
      test.skip();
    }

    await page.goto('/overview');
    await waitForHeader(page);
    // /settings redirects to the Projects section.
    await page.goto('/settings');
    await waitForHeader(page);

    await page.goBack();
    await expect(page.url()).toContain('/overview');
    await waitForHeader(page);
    await assertBreadcrumb(page, ['Dashboard'], 'Overview');

    await page.goForward();
    await expect(page.url()).toContain('/settings');
    await waitForHeader(page);
    await assertBreadcrumb(page, ['Dashboard'], 'Projects');
  });

  test('parent breadcrumb links preserve correct current labels after navigation', async ({ page }) => {
    if (isMobileProject()) {
      test.skip();
    }

    await page.goto('/executions');
    await waitForHeader(page);
    await page.getByTestId('breadcrumb').getByRole('link', { name: 'Dashboard', exact: true }).click();
    await expect(page.url()).toContain('/overview');
    await waitForHeader(page);
    await assertBreadcrumb(page, ['Dashboard'], 'Overview');
  });

  test('dynamic route parameters are rendered as readable labels', async ({ page }) => {
    if (isMobileProject()) {
      test.skip();
    }

    await page.goto('/executions/%20agent%2042');
    await waitForHeader(page);

    await assertBreadcrumb(page, ['Dashboard', 'Executions'], 'Execution agent 42');
  });

  test('breadcrumb labels remain correct in dark and light themes', async ({ page }) => {
    if (isMobileProject()) {
      test.skip();
    }

    await page.goto('/overview');
    await waitForHeader(page);

    await setTheme(page, 'dark');
    await assertBreadcrumb(page, ['Dashboard'], 'Overview');

    await setTheme(page, 'light');
    await assertBreadcrumb(page, ['Dashboard'], 'Overview');
  });
});

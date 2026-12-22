import { test, expect, type Page } from '@playwright/test';

/**
 * Console-cleanliness regression.
 *
 * Two console problems were reported on the development server:
 *
 * 1. `GET /api/settings/config` answered 404 twice while the settings area was
 *    open. The caller was the abandoned multi-section settings implementation
 *    that only exists as uncommitted local work (`ExecutionSection.load()`
 *    calls `api.settings.config.get()` from a mount effect, and React
 *    StrictMode double-invokes that effect, so the identical request fired
 *    twice), served against an API process that had been started before the
 *    untracked route file existed and therefore never registered it.
 *
 *    The committed baseline contains no settings-config caller and no
 *    settings-config route, so this suite pins that contract: no page may
 *    request any settings-config endpoint, and no `/api/**` response may 404.
 *
 * 2. React Router logged two future-flag warnings (`v7_startTransition`,
 *    `v7_relativeSplatPath`) because `<BrowserRouter>` was mounted without
 *    the `future` opt-ins. react-router 6.30.6 only logs them in development
 *    builds (`process.env.NODE_ENV !== "production"`), so the warning
 *    assertion is meaningful against `vite dev`; against `vite preview` the
 *    warnings are stripped at build time and the network/console assertions
 *    still guard the rest of the surface.
 *
 * Every `/api/**` request is redirected to the per-project navigation fixture
 * backend (ports 3104-3106, same fixtures as navigation.spec.ts), so the suite
 * is deterministic and independent of any developer-local API instance.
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

interface CapturedRequest {
  method: string;
  url: string;
  status: number | null;
}

interface CapturedSurface {
  apiRequests: CapturedRequest[];
  consoleMessages: { type: string; text: string }[];
  pageErrors: string[];
}

/**
 * Attach console/network capture before any navigation, then redirect every
 * `/api/**` request to the fixture backend. The route predicate is
 * baseURL-agnostic so the suite runs unchanged against `vite dev`, `vite
 * preview`, or any isolated port.
 */
async function captureSurface(page: Page): Promise<CapturedSurface> {
  const apiRequests: CapturedRequest[] = [];
  const consoleMessages: { type: string; text: string }[] = [];
  const pageErrors: string[] = [];

  page.on('console', (msg) => {
    consoleMessages.push({ type: msg.type(), text: msg.text() });
  });
  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) {
      apiRequests.push({ method: req.method(), url: req.url(), status: null });
    }
  });
  page.on('response', (res) => {
    const url = new URL(res.url());
    if (!url.pathname.startsWith('/api/')) return;
    // Attach the status to the most recent captured request with the same URL.
    for (let i = apiRequests.length - 1; i >= 0; i -= 1) {
      if (apiRequests[i].url === res.url() && apiRequests[i].status === null) {
        apiRequests[i].status = res.status();
        break;
      }
    }
  });

  const base = fixtureApi();
  await page.route((url) => url.pathname.startsWith('/api/'), (route) => {
    const url = new URL(route.request().url());
    route.continue({ url: `${base}${url.pathname}${url.search}` });
  });

  return { apiRequests, consoleMessages, pageErrors };
}

/** Every assertion from the reported console state, in one place. */
function expectConsoleClean(surface: CapturedSurface, label: string): void {
  const configRequests = surface.apiRequests.filter((r) =>
    new URL(r.url).pathname.includes('/config'),
  );
  expect(configRequests, `${label}: no page may request a settings-config endpoint`).toHaveLength(0);

  const notFound = surface.apiRequests.filter((r) => r.status === 404);
  expect(notFound, `${label}: no /api request may answer 404`).toHaveLength(0);

  const serverErrors = surface.apiRequests.filter((r) => r.status !== null && r.status >= 500);
  expect(serverErrors, `${label}: no /api request may answer 5xx`).toHaveLength(0);

  const consoleErrors = surface.consoleMessages.filter((m) => m.type === 'error');
  expect(consoleErrors, `${label}: the console must stay error-free`).toHaveLength(0);

  expect(surface.pageErrors, `${label}: no uncaught page errors`).toHaveLength(0);

  const futureFlagWarnings = surface.consoleMessages.filter((m) =>
    m.text.includes('Future Flag Warning'),
  );
  expect(
    futureFlagWarnings,
    `${label}: React Router future flags must be opted in (no deprecation warnings)`,
  ).toHaveLength(0);
}

test.describe('Console cleanliness', () => {
  test('the settings page loads without config requests, 404s, or router warnings', async ({
    page,
  }) => {
    const surface = await captureSurface(page);
    await page.goto('/settings');

    await expect(page.getByTestId('settings-page')).toBeVisible({ timeout: 15_000 });
    expectConsoleClean(surface, '/settings');
  });

  test('navigating through the sidebar keeps the console clean', async ({ page }) => {
    const surface = await captureSurface(page);
    await page.goto('/overview');

    await expect(page.getByTestId('connection-status')).toBeVisible({ timeout: 15_000 });

    // Exercise Link-based navigation (the v7_startTransition path) into settings.
    await page.locator('a[href="/settings"]').first().click();
    await expect(page.getByTestId('settings-page')).toBeVisible({ timeout: 15_000 });
    expectConsoleClean(surface, 'sidebar navigation to /settings');
  });

  test('an unknown route still resolves through the splat and recovers cleanly', async ({
    page,
  }) => {
    const surface = await captureSurface(page);
    await page.goto('/definitely-not-a-real-page');

    // The splat route must still match with v7_relativeSplatPath opted in.
    await expect(page.getByTestId('not-found-page')).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Return to dashboard' }).click();
    await expect(page).toHaveURL(/\/overview$/);
    await expect(page.getByTestId('connection-status')).toBeVisible({ timeout: 15_000 });
    expectConsoleClean(surface, 'splat route recovery');
  });
});
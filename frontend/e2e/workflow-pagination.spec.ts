import { test, expect, type Page, type TestInfo } from '@playwright/test';

/**
 * Workflow Designer — pagination, search, creation date, and responsive layout.
 *
 * Deterministic by construction: every /api request is intercepted with an
 * in-memory store that mimics the real contract (paged envelope with
 * { items, total, page, limit, totalPages }, bare-array fallback, server-side
 * search, updated_at DESC ordering). No fixture database, no production records,
 * no real adapter, no arbitrary delays — the store is seeded per test and the
 * page reads it through the same endpoints the UI uses.
 *
 * Execution run/cancel/monitor lifecycle is exercised by the dedicated
 * workflow-model-integration, executions, and workflow-sync-scenarios specs;
 * here execution endpoints are stubbed only to verify the listing reflects a
 * status without a real agent.
 */

interface StubWorkflow {
  id: string;
  name: string;
  description: string;
  projectDirectory?: string;
  createdAt: number;
  updatedAt: number;
  stages: { id: string; name: string; description?: string; instructions?: string; agentAssignments: string[]; order: number }[];
}

interface StubExecution {
  id: string;
  workflowId: string;
  status: string;
  currentStage: number;
  totalStages: number;
  error: string | null;
  startedAt: number;
  completedAt: number | null;
  stages: { stageIndex: number; status: string; output: string | null; error: string | null }[];
}

const PAGE_SIZE = 10;

function desktopOnly(testInfo: TestInfo): void {
  test.skip(testInfo.project.name !== 'chromium desktop', 'desktop-only listing test');
}

async function stubApi(page: Page, count = 12): Promise<{ store: StubWorkflow[]; executions: Map<string, StubExecution> }> {
  const baseCreatedAt = Date.UTC(2026, 0, 15, 12, 0, 0);
  const store: StubWorkflow[] = [];
  for (let i = 0; i < count; i += 1) {
    store.push({
      id: `wf_stub_${i}`,
      name: `Workflow ${i}`,
      description: `Description ${i}`,
      createdAt: baseCreatedAt + i * 60_000,
      updatedAt: baseCreatedAt + i * 60_000,
      stages: [{ id: `st_${i}`, name: 'Stage 1', agentAssignments: [], order: 0 }],
    });
  }
  const executions = new Map<string, StubExecution>();

  // Predicate (not a glob) so only /api/* data requests are intercepted — a
  // `**/api/**` glob also matches the app's /src/api/* module requests in dev.
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const path = url.pathname;
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (method === 'GET' && path === '/api/workflows') {
      const search = url.searchParams.get('search') ?? '';
      let items = [...store].sort((a, b) => b.updatedAt - a.updatedAt);
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        items = items.filter(
          (w) => w.id.toLowerCase().includes(q) || w.name.toLowerCase().includes(q) || w.description.toLowerCase().includes(q),
        );
      }
      const total = items.length;
      if (!url.searchParams.has('page') && !url.searchParams.has('limit')) {
        return json(200, items);
      }
      const limitParam = Number(url.searchParams.get('limit'));
      const pageParam = Number(url.searchParams.get('page'));
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : PAGE_SIZE;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const page = Math.min(Math.max(1, Number.isFinite(pageParam) ? pageParam : 1), totalPages);
      return json(200, { items: items.slice((page - 1) * limit, page * limit), total, page, limit, totalPages });
    }

    const wfMatch = path.match(/^\/api\/workflows\/([^/]+)$/);
    if (method === 'GET' && wfMatch) {
      const wf = store.find((w) => w.id === wfMatch[1]);
      return wf ? json(200, wf) : json(404, { message: 'not found' });
    }
    if (method === 'POST' && path === '/api/workflows') {
      const body = route.request().postDataJSON() as Partial<StubWorkflow>;
      const created: StubWorkflow = {
        id: String(body.id ?? `wf_created_${Date.now()}`),
        name: String(body.name ?? ''),
        description: String(body.description ?? ''),
        projectDirectory: body.projectDirectory,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        stages: (body.stages ?? []) as StubWorkflow['stages'],
      };
      store.push(created);
      return json(201, created);
    }
    if (method === 'PUT' && wfMatch) {
      const idx = store.findIndex((w) => w.id === wfMatch[1]);
      const body = route.request().postDataJSON() as Partial<StubWorkflow>;
      store[idx] = { ...store[idx], ...body, updatedAt: Date.now() };
      return json(200, store[idx]);
    }
    if (method === 'DELETE' && wfMatch) {
      const idx = store.findIndex((w) => w.id === wfMatch[1]);
      if (idx >= 0) store.splice(idx, 1);
      return route.fulfill({ status: 204 });
    }

    const execListMatch = path.match(/^\/api\/workflows\/([^/]+)\/executions$/);
    if (method === 'GET' && execListMatch) {
      return json(200, [...executions.values()].filter((e) => e.workflowId === execListMatch[1]));
    }
    const executeMatch = path.match(/^\/api\/workflows\/([^/]+)\/execute$/);
    if (method === 'POST' && executeMatch) {
      const ex: StubExecution = {
        id: `exec_stub_${executeMatch[1]}`,
        workflowId: executeMatch[1],
        status: 'running',
        currentStage: 0,
        totalStages: 1,
        error: null,
        startedAt: Date.now(),
        completedAt: null,
        stages: [{ stageIndex: 0, status: 'running', output: null, error: null }],
      };
      executions.set(ex.id, ex);
      return json(201, ex);
    }
    const execDetailMatch = path.match(/^\/api\/workflows\/([^/]+)\/executions\/([^/]+)$/);
    if (method === 'GET' && execDetailMatch) {
      const ex = executions.get(execDetailMatch[2]);
      return ex ? json(200, ex) : json(404, { message: 'not found' });
    }
    const cancelMatch = path.match(/^\/api\/workflows\/([^/]+)\/executions\/([^/]+)\/cancel$/);
    if (method === 'POST' && cancelMatch) {
      const ex = executions.get(cancelMatch[2]);
      if (ex) {
        ex.status = 'cancelled';
        ex.completedAt = Date.now();
      }
      return ex ? json(200, ex) : json(404, { message: 'not found' });
    }

    if (method === 'GET' && path === '/api/agents') {
      return json(200, [
        { id: 'build', name: 'Build', description: 'Build agent', mode: 'all', hidden: false },
        { id: 'plan', name: 'Plan', description: 'Plan agent', mode: 'all', hidden: false },
        { id: 'explore', name: 'Explore', description: 'Explore agent', mode: 'all', hidden: false },
      ]);
    }
    if (method === 'GET' && path === '/api/projects') return json(200, []);
    // The page reads the registry assignments from /agents/assignments
    // (envelope { assignments: [] }) on mount and before opening the editor.
    if (method === 'GET' && path === '/api/agents/assignments') return json(200, { assignments: [] });
    // The layout header loads the notification panel on every page.
    if (method === 'GET' && path === '/api/notifications') {
      return json(200, { items: [], total: 0, unread: 0, limit: 20, offset: 0 });
    }
    if (method === 'GET' && path === '/api/health') return json(200, { healthy: true, databaseConnected: true });
    // The app opens a shared SSE connection (live-events). Answer it with an
    // empty event stream so the connection is clean and unrelated to paging.
    if (method === 'GET' && path === '/api/events') {
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: '',
      });
    }
    return json(404, { message: `no stub for ${method} ${path}` });
  });

  return { store, executions };
}

const rows = (page: Page) => page.locator('[data-testid="workflow-list"] [data-workflow-id]');

test('page 1 shows exactly 10 workflows and page 2 the remainder, with boundary-disabled controls', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await stubApi(page, 12);
  await page.goto('/workflow');

  // 12 workflows over pages of 10 -> page 1 has exactly 10, page 2 has 2.
  await expect(rows(page)).toHaveCount(10);
  await expect(page.getByTestId('workflow-total')).toContainText('12 workflows');
  await expect(page.getByTestId('workflow-total')).toContainText('page 1 of 2');
  // updated_at DESC: the newest workflow tops page 1.
  await expect(page.locator('[data-testid="workflow-name"]').first()).toHaveText('Workflow 11');

  // First page: Previous disabled, Next enabled.
  await expect(page.getByTestId('workflow-prev')).toBeDisabled();
  await expect(page.getByTestId('workflow-next')).toBeEnabled();

  await page.getByTestId('workflow-next').click();
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByTestId('workflow-total')).toContainText('page 2 of 2');
  // Last page: Next disabled, Previous enabled.
  await expect(page.getByTestId('workflow-next')).toBeDisabled();
  await expect(page.getByTestId('workflow-prev')).toBeEnabled();
});

test('navigates backward and forward repeatedly via page numbers and prev/next', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await stubApi(page, 12);
  await page.goto('/workflow');
  await expect(rows(page)).toHaveCount(10);

  await page.getByTestId('workflow-page-2').click();
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByTestId('workflow-page-2')).toHaveAttribute('aria-current', 'page');

  await page.getByTestId('workflow-prev').click();
  await expect(rows(page)).toHaveCount(10);
  await expect(page.getByTestId('workflow-page-1')).toHaveAttribute('aria-current', 'page');

  await page.getByTestId('workflow-next').click();
  await expect(rows(page)).toHaveCount(2);
  await page.getByTestId('workflow-page-1').click();
  await expect(rows(page)).toHaveCount(10);
});

test('preserves the selected page and workflow data after a browser refresh', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await stubApi(page, 12);
  await page.goto('/workflow');
  await page.getByTestId('workflow-next').click();
  await expect(rows(page)).toHaveCount(2);

  // The page lives in the URL, so a refresh lands on the same page with the data.
  await page.reload();
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByTestId('workflow-total')).toContainText('page 2 of 2');
  await expect(page.getByTestId('workflow-prev')).toBeEnabled();
  await expect(page.getByTestId('workflow-next')).toBeDisabled();
});

test('search filters across the collection and resets to the first page', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await stubApi(page, 12);
  await page.goto('/workflow');
  await page.getByTestId('workflow-next').click();
  await expect(rows(page)).toHaveCount(2);

  // "Workflow 1" matches Workflow 1, 10, 11 -> 3 results on a single page.
  await page.getByTestId('workflow-search').fill('Workflow 1');
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByTestId('workflow-total')).toContainText('3 workflows');
  // A single result page hides the pagination control.
  await expect(page.getByTestId('workflow-pagination')).toHaveCount(0);

  // Clearing the search restores the full paginated listing on page 1.
  await page.getByTestId('workflow-search').fill('');
  await expect(page.getByTestId('workflow-total')).toContainText('12 workflows');
  await expect(rows(page)).toHaveCount(10);
});

test('every row shows its persisted creation timestamp, never a fabricated one', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  const { store } = await stubApi(page, 12);
  await page.goto('/workflow');
  await expect(rows(page)).toHaveCount(10);
  const count = await rows(page).count();
  expect(count).toBe(10);
  for (let i = 0; i < count; i += 1) {
    const created = rows(page).nth(i).locator('[data-testid="workflow-created"]');
    const attr = await created.getAttribute('data-created-at');
    expect(attr).toBeTruthy();
    const ts = Number(attr);
    expect(store.some((w) => w.createdAt === ts)).toBe(true);
    const text = await created.innerText();
    expect(text).toContain('Created');
    expect(text).not.toContain('Invalid');
    expect(text).not.toBe('Created —');
  }
});

test('a created workflow appears on the first page and increments the total', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await stubApi(page, 12);
  await page.goto('/workflow');
  await expect(page.getByTestId('workflow-total')).toContainText('12 workflows');

  await page.getByRole('button', { name: 'Create Workflow' }).first().click();
  await page.locator('#workflow-name').fill('Brand New Workflow');
  await page.locator('div.fixed.inset-0').getByRole('button', { name: 'Create Workflow' }).click();

  // The new workflow has the newest updatedAt, so it tops page 1; total is 13.
  await expect(page.getByTestId('workflow-total')).toContainText('13 workflows');
  await expect(page.locator('[data-testid="workflow-name"]').first()).toHaveText('Brand New Workflow');
  await expect(rows(page)).toHaveCount(10);
});

test('deleting a workflow updates the total and corrects an invalid page', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  // 11 workflows -> page 1 has 10, page 2 has the single oldest (Workflow 0).
  await stubApi(page, 11);
  await page.goto('/workflow');
  await expect(page.getByTestId('workflow-total')).toContainText('11 workflows');

  await page.getByTestId('workflow-next').click();
  await expect(rows(page)).toHaveCount(1);

  await page.getByTestId('workflow-list').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete Workflow' }).click();

  // Total drops to 10; the now-invalid page 2 corrects to page 1. With a single
  // page the page indicator and the pagination control are both hidden.
  await expect(page.getByTestId('workflow-total')).toContainText('10 workflows');
  await expect(page.getByTestId('workflow-total')).not.toContainText('page 2');
  await expect(rows(page)).toHaveCount(10);
  await expect(page.getByTestId('workflow-pagination')).toHaveCount(0);
});

test('the listing reflects a running execution and its cancellation without a real agent', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  const { store } = await stubApi(page, 1);
  // Give the single workflow an assigned agent so Run passes client validation.
  store[0].stages[0].agentAssignments = ['build'];
  await page.goto('/workflow');
  await page.getByTestId('workflow-search').fill('wf_stub_0');

  await page.getByRole('button', { name: 'Run Workflow' }).click();
  await expect(page.getByTestId('workflow-exec-status')).toHaveText('running');
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();

  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('workflow-exec-status')).toHaveText('cancelled');
});

test('responsive layout: no horizontal overflow at desktop, tablet, and mobile widths', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  await stubApi(page, 12);
  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'tablet', width: 820, height: 1180 },
    { name: 'mobile', width: 390, height: 844 },
  ];
  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto('/workflow');
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement;
      return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth };
    });
    expect(overflow.scrollWidth, `horizontal overflow at ${vp.name}`).toBeLessThanOrEqual(overflow.clientWidth + 1);
    // Actions remain reachable at every width.
    await expect(page.getByRole('button', { name: 'Monitor' }).first()).toBeVisible();
  }
});

test('the listing renders with a clean console and network surface', async ({ page }, testInfo) => {
  desktopOnly(testInfo);
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  page.on('response', (r) => {
    if (r.status() >= 400) failedRequests.push(`${r.status()} ${r.url()}`);
  });

  await stubApi(page, 12);
  await page.goto('/workflow');
  await expect(rows(page)).toHaveCount(10);
  await page.getByTestId('workflow-next').click();
  await expect(rows(page)).toHaveCount(2);
  await page.getByTestId('workflow-search').fill('Workflow');
  await expect(rows(page).first()).toBeVisible();

  expect(failedRequests, `failed requests: ${failedRequests.join(' | ')}`).toHaveLength(0);
  expect(consoleErrors, `console errors: ${consoleErrors.join(' | ')}`).toHaveLength(0);
});

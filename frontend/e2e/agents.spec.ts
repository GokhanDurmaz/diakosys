import { spawnSync } from 'node:child_process';
import { test, expect } from '@playwright/test';

/**
 * Phase 2E Agents E2E.
 *
 * The page is verified against the real backend instance started by
 * e2e/executions-fixture-server.ts (port 3101, database .executions-e2e.db): the
 * agent catalog comes from the live OpenCode adapter and the usage and
 * performance numbers come from the seeded workflow executions. Tests that need
 * a specific catalog (error, empty and filter cases) override `/api/agents`.
 *
 * Fixtures relevant to agents:
 *   - workflows: "E2E Orchestration Workflow" (Plan -> plan, Build -> build)
 *     and "Cancel Fixture Workflow" (Deploy -> build)
 *   - execution stages in the analysis window: plan 7 (6 success, 1 running),
 *     build 6 (3 success, 2 failed, 1 running)
 */

const FIXTURE_API = 'http://127.0.0.1:3101';

/**
 * The serial suite reads the real catalog from the fixture backend, which
 * hydrates it by spawning `opencode serve`. A CI runner has no OpenCode binary,
 * so those tests are skipped there rather than failing for an environmental
 * reason. Everything else in this file stubs `/api/agents` and runs everywhere.
 */
const openCodeRuntimeAvailable = spawnSync('opencode', ['--version'], { stdio: 'ignore' }).status === 0;
const liveCatalogSkipReason = 'the live agent catalog needs the OpenCode runtime, which is not installed on CI runners';

const CATALOG = [
  { id: 'build', name: 'Build', description: 'Executes tools based on configured permissions.', mode: 'primary', hidden: false },
  { id: 'plan', name: 'Plan', description: 'Read-only agent for exploring the codebase.', mode: 'primary', hidden: false },
  { id: 'explore', name: 'Explore', description: 'Fast agent specialized for exploring codebases.', mode: 'subagent', hidden: false },
];

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

async function useFixtureApi(page: import('@playwright/test').Page): Promise<void> {
  await page.route('**/api/agents', (route) =>
    route.continue({ url: `${FIXTURE_API}/api/agents` }),
  );
  await page.route('**/api/workflows', (route) =>
    route.continue({ url: `${FIXTURE_API}/api/workflows` }),
  );
  await page.route('**/api/workflows/**', (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
  await page.route('**/api/analytics/**', (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
  await page.route('**/api/health', (route) =>
    route.continue({ url: `${FIXTURE_API}/api/health` }),
  );
}

/**
 * `/api/agents` hydrates the live OpenCode catalog on every request, and a cold
 * or contended runtime answers 503 transiently. The page's own Retry control is
 * the recovery path, so the suite uses it instead of stubbing the catalog.
 */
async function openAgents(page: import('@playwright/test').Page): Promise<Array<{ id: string; name: string; mode: string }>> {
  await useFixtureApi(page);

  // Capture the exact catalog the page receives so the assertions compare the
  // UI with the same payload instead of a second, possibly different fetch.
  const responsePromise = page.waitForResponse(
    (response) => response.url().startsWith(`${FIXTURE_API}/api/agents`) && response.ok(),
    { timeout: 30_000 },
  );

  await page.goto('/agents');

  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await page.getByTestId('agent-card').first().isVisible()) break;
    const retry = page.getByRole('button', { name: 'Retry' });
    if (await retry.isVisible()) await retry.click();
    await page.waitForTimeout(1000);
  }

  await expect(page.getByTestId('agent-card').first()).toBeVisible({ timeout: 30_000 });
  const response = await responsePromise;
  return response.json() as Promise<Array<{ id: string; name: string; mode: string }>>;
}

// The live-catalog tests are serialised so they do not fight over the OpenCode
// runtime; the mocked tests are deterministic and stay parallel.
test.describe.serial('live agent catalog integration', () => {
  // The live OpenCode catalog is hydrated per request and can exceed the
  // default 30s when several fixture servers warm up at the same time.
  test.setTimeout(60_000);

  test('the catalog from the live backend is rendered as one card per agent', async ({ page }) => {
    test.skip(!openCodeRuntimeAvailable, liveCatalogSkipReason);
    const catalog = await openAgents(page);
    expect(catalog.length).toBeGreaterThan(0);

    await expect(page.getByTestId('agent-card')).toHaveCount(catalog.length);

    for (const agent of catalog) {
      const card = page.locator(`[data-agent-id="${agent.id}"]`);
      await expect(card.getByTestId('agent-id')).toContainText(`id: ${agent.id}`);
    }

    const summary = page.getByTestId('agents-summary');
    await expect(summary.getByTestId('agents-stat-total-agents')).toContainText(String(catalog.length));
    await expect(summary.getByTestId('agents-stat-assignable')).toContainText(
      String(catalog.filter((agent) => agent.mode !== 'subagent').length),
    );
    await expect(summary.getByTestId('agents-stat-subagents')).toContainText(
      String(catalog.filter((agent) => agent.mode === 'subagent').length),
    );
  });

  test('subagent-mode agents are marked as unusable for workflow stages', async ({ page }) => {
    test.skip(!openCodeRuntimeAvailable, liveCatalogSkipReason);
    await openAgents(page);

    const buildCard = page.locator('[data-agent-id="build"]');
    await expect(buildCard.getByTestId('agent-mode')).toContainText('primary');
    await expect(buildCard).toContainText('Assignable to workflow stages.');

    const exploreCard = page.locator('[data-agent-id="explore"]');
    await expect(exploreCard.getByTestId('agent-mode')).toContainText('subagent');
    await expect(exploreCard).toContainText('Subagent mode: cannot be dispatched by a workflow stage.');
  });

  test('workflow usage is derived from persisted stage assignments', async ({ page }) => {
    test.skip(!openCodeRuntimeAvailable, liveCatalogSkipReason);
    await openAgents(page);

    const planCard = page.locator('[data-agent-id="plan"]');
    await expect(planCard.getByTestId('agent-usage')).toContainText('Used by 1 stage(s)');
    await expect(planCard.getByTestId('agent-usage')).toContainText('E2E Orchestration Workflow → Plan');

    const buildCard = page.locator('[data-agent-id="build"]');
    await expect(buildCard.getByTestId('agent-usage')).toContainText('Used by 2 stage(s)');
    await expect(buildCard.getByTestId('agent-usage')).toContainText('Cancel Fixture Workflow → Deploy');
  });

  test('performance metrics come from persisted execution stages', async ({ page }) => {
    test.skip(!openCodeRuntimeAvailable, liveCatalogSkipReason);
    await openAgents(page);

    const planCard = page.locator('[data-agent-id="plan"]');
    await expect(planCard.getByTestId('agent-status')).toContainText('7 stage run(s) in the last 30 days');
    await expect(planCard.getByTestId('agent-performance')).toContainText('Success rate: 100%');
    await expect(planCard.getByTestId('agent-performance')).toContainText('Failures: 0');
    await expect(planCard.getByTestId('agent-performance')).toContainText('Pending: 1');

    const buildCard = page.locator('[data-agent-id="build"]');
    await expect(buildCard.getByTestId('agent-status')).toContainText('6 stage run(s) in the last 30 days');
    await expect(buildCard.getByTestId('agent-performance')).toContainText('Success rate: 60%');
    await expect(buildCard.getByTestId('agent-performance')).toContainText('Failures: 2');
    await expect(buildCard.getByTestId('agent-performance')).toContainText(
      'Top error: stage prompt failed: no VERDICT line (1)',
    );

    // An agent in the catalog with no recorded stages is shown explicitly rather
    // than with an invented score.
    const generalCard = page.locator('[data-agent-id="general"]');
    await expect(generalCard.getByTestId('agent-status')).toContainText('No recorded runs in the last 30 days');
    await expect(generalCard.getByTestId('agent-performance')).toContainText(
      'No execution stages for this agent in the analysis window.',
    );
  });

  test('filters narrow the catalog and an empty result is reported', async ({ page }) => {
    test.skip(!openCodeRuntimeAvailable, liveCatalogSkipReason);
    const catalog = await openAgents(page);

    await page.selectOption('select[aria-label="Filter agents by mode"]', 'assignable');
    await expect(page.getByTestId('agent-card')).toHaveCount(catalog.filter((agent) => agent.mode !== 'subagent').length);

    await page.selectOption('select[aria-label="Filter agents by mode"]', 'subagent');
    await expect(page.getByTestId('agent-card')).toHaveCount(catalog.filter((agent) => agent.mode === 'subagent').length);

    await page.selectOption('select[aria-label="Filter agents by mode"]', 'all');
    await page.fill('input[aria-label="Search agents by name, id or description"]', 'migration');
    await expect(page.getByTestId('agent-card')).toHaveCount(1);

    await page.fill('input[aria-label="Search agents by name, id or description"]', 'not-an-agent');
    await expect(page.getByTestId('agents-filter-empty')).toBeVisible();
    await expect(page.getByTestId('agent-card')).toHaveCount(0);
  });

});

test('refresh reloads the catalog and the summary counts', async ({ page }) => {
  await useFixtureApi(page);
  await page.route('**/api/agents', (route) => route.fulfill({ status: 200, json: CATALOG }));
  await page.goto('/agents');

  await expect(page.getByTestId('agent-card')).toHaveCount(CATALOG.length);
  await page.getByRole('button', { name: 'Refresh agent catalog' }).click();
  await expect(page.getByTestId('agent-card')).toHaveCount(CATALOG.length);
  await expect(page.getByTestId('agents-stat-total-agents')).toContainText('3');
});

test('a catalog failure shows a retryable error state', async ({ page }) => {
  await useFixtureApi(page);

  let attempts = 0;
  await page.route('**/api/agents', async (route) => {
    attempts += 1;
    if (attempts === 1) {
      await route.fulfill({
        status: 503,
        json: { statusCode: 503, error: 'Service Unavailable', message: 'OpenCode agent catalog is unreachable' },
      });
      return;
    }
    await route.fulfill({ status: 200, json: CATALOG });
  });

  await page.goto('/agents');
  await expect(page.getByTestId('agents-error')).toBeVisible();
  await expect(page.getByTestId('agents-error')).toContainText('OpenCode agent catalog is unreachable');
  await expect(page.getByTestId('agent-card')).toHaveCount(0);

  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('agent-card')).toHaveCount(CATALOG.length);
});

test('an empty catalog renders an empty state instead of blank cards', async ({ page }) => {
  await useFixtureApi(page);
  await page.route('**/api/agents', (route) => route.fulfill({ status: 200, json: [] }));

  await page.goto('/agents');
  await expect(page.getByTestId('agents-empty')).toBeVisible();
  await expect(page.getByTestId('agents-empty')).toContainText('No agents available');
  await expect(page.getByTestId('agent-card')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Go to Workflows' })).toHaveAttribute('href', '/workflow');
});

test('derived usage and performance failures are reported without hiding the catalog', async ({ page }) => {
  await useFixtureApi(page);
  await page.route('**/api/agents', (route) => route.fulfill({ status: 200, json: CATALOG }));
  await page.route('**/api/analytics/**', (route) =>
    route.fulfill({
      status: 500,
      json: { statusCode: 500, error: 'Internal Server Error', message: 'Analytics unavailable' },
    }),
  );

  await page.goto('/agents');
  await expect(page.getByTestId('agents-partial')).toContainText('Analytics unavailable');
  await expect(page.getByTestId('agent-card')).toHaveCount(CATALOG.length);
  await expect(page.locator('[data-agent-id="build"]').getByTestId('agent-performance')).toContainText(
    'No execution stages for this agent in the analysis window.',
  );
});

test('the loading state is shown before the catalog renders', async ({ page }) => {
  await useFixtureApi(page);
  await page.route('**/api/agents', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await route.fulfill({ status: 200, json: CATALOG });
  });

  await page.goto('/agents');
  await expect(page.getByTestId('agents-loading')).toBeVisible();
  await expect(page.getByTestId('agent-card')).toHaveCount(CATALOG.length);
});

test('cards stay inside the viewport on narrow screens', async ({ page }) => {
  await useFixtureApi(page);
  await page.route('**/api/agents', (route) => route.fulfill({ status: 200, json: CATALOG }));
  await page.goto('/agents');

  const viewportWidth = await page.evaluate(() => window.innerWidth);
  const card = page.locator('[data-agent-id="plan"]');
  await expect(card).toBeVisible();
  const box = await card.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewportWidth + 1);
});

import { test, expect, type Page, type TestInfo } from '@playwright/test';

/**
 * Workflow × Model Management integration suite (issue #57).
 *
 * Proves the end-to-end contract through the real UI: the Workflow Designer
 * shows the selected agent's saved Model Management assignment read-only
 * (no second model selector), and an execution driven from the designer
 * reaches the deterministic fake provider over real HTTP with exactly the
 * assigned model id, recorded truthfully in the execution history. A disabled
 * assignment fails the execution explicitly with zero provider requests —
 * no silent fallback to another model.
 *
 * Runs against a dedicated fixture instance (scripts/model-management-e2e-server.ts
 * on port 3119, fake OpenAI-compatible provider on 3120, see
 * e2e/workflow-model-fixture-server.ts) with its own SQLite file, so the
 * stateful mutations of this suite can never race the model-management suite.
 *
 * Mutating scenarios run once in `chromium desktop` (the fixture database is
 * shared and stateful); the other viewport projects get a read-only smoke test.
 */

const FIXTURE_API = 'http://127.0.0.1:3119';
const PROVIDER_API = 'http://127.0.0.1:3120';
const WORKFLOW_ID = 'wf_model_mgmt';
const STAGE_ID = 'stage-1';

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

/** Point every API request the app makes at the fixture backend. */
async function routeToFixture(page: Page): Promise<void> {
  await page.route((url) => url.pathname.startsWith('/api/'), (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
}

async function providerRequests(page: Page): Promise<{ model: string }[]> {
  const response = await page.request.get(`${PROVIDER_API}/__requests`);
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { requests: { model: string }[] };
  return body.requests;
}

async function resetProviderRequests(page: Page): Promise<void> {
  const response = await page.request.post(`${PROVIDER_API}/__reset`);
  expect(response.ok()).toBe(true);
}

interface ModelSnapshot {
  providerName: string;
  providerModelId: string;
}

interface ExecutionView {
  id: string;
  status: string;
  error: string | null;
  stages: { modelSnapshot: ModelSnapshot | null }[];
}

/** Newest execution of the seeded workflow, or null when none exists yet. */
async function latestExecution(page: Page): Promise<ExecutionView | null> {
  const response = await page.request.get(`${FIXTURE_API}/api/workflows/${WORKFLOW_ID}/executions`);
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as ExecutionView[];
  return body[0] ?? null;
}

/**
 * Wait for an execution newer than `markerId` to reach `expectedStatus`.
 * Executions are listed newest-first, so the first row is the new one.
 */
async function waitForNewExecution(
  page: Page,
  markerId: string | null,
  expectedStatus: string,
): Promise<ExecutionView> {
  let seen: ExecutionView | null = null;
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`${FIXTURE_API}/api/workflows/${WORKFLOW_ID}/executions`);
        if (!response.ok()) return 'not-ready';
        const body = (await response.json()) as ExecutionView[];
        const newest = body[0];
        if (newest === undefined || newest.id === markerId) return 'waiting';
        seen = newest;
        return newest.status;
      },
      { timeout: 30_000 },
    )
    .toBe(expectedStatus);
  if (seen === null) throw new Error(`execution did not appear for status ${expectedStatus}`);
  return seen;
}

/** Stateful scenarios mutate the shared fixture database: desktop project only. */
function desktopOnly(testInfo: TestInfo): void {
  test.skip(testInfo.project.name !== 'chromium desktop', 'desktop-only stateful fixture');
}

test.describe('workflow model integration', () => {
  test('workflow page renders the seeded workflow card', async ({ page }) => {
    await routeToFixture(page);
    await page.goto('/workflow');
    await expect(page.getByText('Model Routing E2E')).toBeVisible();
  });

  test.describe.serial('designer assignment and execution flow', () => {
    test('fixture: discovery registers models and assigns the build agent', async ({ page }, testInfo) => {
      desktopOnly(testInfo);

      const providersResponse = await page.request.get(`${FIXTURE_API}/api/model-providers`);
      expect(providersResponse.ok()).toBe(true);
      const providersBody = (await providersResponse.json()) as { providers: { id: string; name: string }[] };
      const okProvider = providersBody.providers.find((candidate) => candidate.name === 'e2e-ok');
      expect(okProvider, 'fixture provider e2e-ok missing').toBeTruthy();

      const discover = await page.request.post(`${FIXTURE_API}/api/model-providers/${okProvider!.id}/discover`);
      expect(discover.ok()).toBe(true);

      const modelsResponse = await page.request.get(`${FIXTURE_API}/api/models`);
      expect(modelsResponse.ok()).toBe(true);
      const modelsBody = (await modelsResponse.json()) as { models: { id: string; providerModelId: string }[] };
      const model = modelsBody.models.find((candidate) => candidate.providerModelId === 'e2e-model');
      expect(model, 'registry model e2e-model missing after discovery').toBeTruthy();

      const assign = await page.request.put(`${FIXTURE_API}/api/agents/build/assignment`, {
        data: { providerId: okProvider!.id, modelId: model!.id },
      });
      expect(assign.ok()).toBe(true);
      const assignBody = (await assign.json()) as { assignment: { providerName: string; providerModelId: string } };
      expect(assignBody.assignment.providerName).toBe('e2e-ok');
      expect(assignBody.assignment.providerModelId).toBe('e2e-model');
    });

    test('the designer shows the saved assignment and execution uses it end-to-end', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await routeToFixture(page);
      await page.goto('/workflow');
      await expect(page.getByText('Model Routing E2E')).toBeVisible();

      // Open the stage editor and assign the build agent to the stage.
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      const agentSelect = page.getByTestId(`stage-agent-select-${STAGE_ID}`);
      await expect(agentSelect).toBeVisible();
      await agentSelect.selectOption('build');

      // The read-only block mirrors the registry assignment: agent name,
      // provider/model wire ids, source, and availability status.
      const info = page.getByTestId(`stage-model-info-${STAGE_ID}`);
      await expect(info).toBeVisible();
      await expect(info).toContainText('build');
      await expect(info).toContainText('e2e-ok');
      await expect(page.getByTestId(`stage-model-id-${STAGE_ID}`)).toHaveText('e2e-model');
      await expect(info).toContainText('Agent model assignment');
      await expect(page.getByTestId(`stage-model-status-${STAGE_ID}`)).toHaveText('model unknown');

      // No second model selector: the agent select is the only select on the
      // page and it offers no model options (the registry stays the single
      // source of truth for provider/model assignment).
      await expect(page.locator('select')).toHaveCount(1);
      await expect(agentSelect.locator('option', { hasText: 'e2e-model' })).toHaveCount(0);

      // Save the assignment, then run the workflow from the card.
      await page.getByRole('button', { name: 'Save Changes' }).click();
      await expect(agentSelect).toHaveCount(0);

      const markerId = (await latestExecution(page))?.id ?? null;
      await resetProviderRequests(page);
      await page.getByRole('button', { name: 'Run Workflow' }).click();
      const execution = await waitForNewExecution(page, markerId, 'completed');

      // The recorded provider request carries exactly the assigned model id.
      const requests = await providerRequests(page);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((request) => request.model === 'e2e-model')).toBe(true);

      // The persisted stage snapshot records the actual provider/model.
      expect(execution.stages[0]?.modelSnapshot).toMatchObject({
        providerName: 'e2e-ok',
        providerModelId: 'e2e-model',
      });

      // The execution history renders the truthful snapshot.
      await page.goto('/executions');
      const item = page.locator(`[data-testid="execution-item"][data-execution-id="${execution.id}"]`);
      await expect(item.getByTestId('execution-status')).toHaveText('completed', { timeout: 15_000 });
      await item.getByRole('button', { name: /stages/i }).click();
      await expect(item.getByTestId('execution-stage-model')).toHaveText('Model: e2e-ok/e2e-model');
    });

    test('a disabled assignment fails the execution explicitly with zero provider requests', async ({ page }, testInfo) => {
      desktopOnly(testInfo);

      // Disable the assigned model through the registry API.
      const modelsResponse = await page.request.get(`${FIXTURE_API}/api/models`);
      expect(modelsResponse.ok()).toBe(true);
      const modelsBody = (await modelsResponse.json()) as { models: { id: string; providerModelId: string }[] };
      const model = modelsBody.models.find((candidate) => candidate.providerModelId === 'e2e-model');
      expect(model, 'registry model e2e-model missing').toBeTruthy();

      const patch = await page.request.patch(`${FIXTURE_API}/api/models/${model!.id}`, { data: { enabled: false } });
      expect(patch.ok()).toBe(true);
      const patched = (await patch.json()) as { model: { enabled: boolean; status: string } };
      expect(patched.model.enabled).toBe(false);
      expect(patched.model.status).toBe('disabled');

      // The designer reflects the unavailable assignment before running.
      await routeToFixture(page);
      await page.goto('/workflow');
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      await expect(page.getByTestId(`stage-model-status-${STAGE_ID}`)).toHaveText('model disabled');
      await page.getByRole('button', { name: 'Cancel' }).click();

      const markerId = (await latestExecution(page))?.id ?? null;
      await resetProviderRequests(page);
      await page.getByRole('button', { name: 'Run Workflow' }).click();
      const execution = await waitForNewExecution(page, markerId, 'failed');

      // A disabled assignment sends no provider request and never falls back.
      expect(await providerRequests(page)).toHaveLength(0);
      expect(execution.error).toContain('no automatic fallback');

      await page.goto('/executions');
      const item = page.locator(`[data-testid="execution-item"][data-execution-id="${execution.id}"]`);
      await expect(item.getByTestId('execution-status')).toHaveText('failed', { timeout: 15_000 });
      await item.getByRole('button', { name: /stages/i }).click();
      await expect(item.getByTestId('execution-detail')).toContainText('no automatic fallback');
    });
  });
});
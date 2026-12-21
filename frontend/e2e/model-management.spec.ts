import { test, expect, type Locator, type Page, type TestInfo } from '@playwright/test';

/**
 * Model management suite (issue #53).
 *
 * Runs the real frontend against a dedicated fixture backend (port 3115, see
 * scripts/model-management-e2e-server.ts) whose execution adapters call a
 * deterministic local OpenAI-compatible provider over real HTTP (port 3116,
 * plus a 401 endpoint on 3117 and a dead port on 3118). Assertions cover the
 * acceptance list: provider CRUD, connectivity vs inference checks, health
 * states and recovery, discovery, assignment persistence, real executions
 * reaching the fake provider with the exact model id, explicit no-fallback
 * failures, SSRF refusal and credential redaction.
 *
 * Mutating scenarios run once in `chromium desktop` (the fixture database is
 * shared and stateful); the other viewport projects get read-only smoke tests.
 */

const FIXTURE_API = 'http://127.0.0.1:3115';
const PROVIDER_API = 'http://127.0.0.1:3116';
const UI_SECRET = 'sk-ui-secret-0123456789';
const SEEDED_SECRET = 'sk-e2e-fixture-secret-0123456789';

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

async function providerId(page: Page, name: string): Promise<string> {
  const response = await page.request.get(`${FIXTURE_API}/api/model-providers`);
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { providers: { id: string; name: string }[] };
  const provider = body.providers.find((candidate) => candidate.name === name);
  expect(provider, `fixture provider ${name} missing`).toBeTruthy();
  return provider!.id;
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

async function setProviderMode(page: Page, mode: 'ok' | 'down'): Promise<void> {
  const response = await page.request.post(`${PROVIDER_API}/__behavior`, { data: { mode } });
  expect(response.ok()).toBe(true);
}

async function openProvidersPage(page: Page): Promise<void> {
  await routeToFixture(page);
  await page.goto('/settings/providers');
  await expect(page.getByTestId('model-registry-card')).toBeVisible();
}

/** Resolve a registry model id from its provider wire id. */
async function modelIdForWireId(page: Page, wireId: string): Promise<string> {
  const response = await page.request.get(`${FIXTURE_API}/api/models`);
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { models: { id: string; providerModelId: string }[] };
  const model = body.models.find((candidate) => candidate.providerModelId === wireId);
  expect(model, `registry model ${wireId} missing`).toBeTruthy();
  return model!.id;
}

function modelRow(page: Page, modelId: string): Locator {
  return page.locator(`[data-testid="model-row"][data-model-id="${modelId}"]`);
}

async function waitForExecutionStatus(page: Page, executionId: string, status: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`${FIXTURE_API}/api/workflows/wf_model_mgmt/executions/${executionId}`);
        if (!response.ok()) return 'pending';
        const body = (await response.json()) as { status: string };
        return body.status;
      },
      { timeout: 30_000 },
    )
    .toBe(status);
}

/** Stateful scenarios mutate the shared fixture database: desktop project only. */
function desktopOnly(testInfo: TestInfo): void {
  test.skip(testInfo.project.name !== 'chromium desktop', 'desktop-only stateful fixture');
}

test.describe('model management', () => {
  test('renders the assignments card and the provider registry', async ({ page }) => {
    await routeToFixture(page);
    await page.goto('/settings/providers');
    await expect(page.getByTestId('model-assignments-card')).toBeVisible();
    await expect(page.getByTestId('model-registry-card')).toBeVisible();
    // Seeded providers are listed with honest key state.
    await expect(page.getByTestId('provider-key-' + (await providerId(page, 'e2e-auth')))).toHaveText('key stored');
  });

  test.describe.serial('registry, health, assignment and execution flow', () => {
    test('connectivity, auth-degraded and offline checks produce distinct deterministic states', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);

      await page.getByTestId(`provider-check-${await providerId(page, 'e2e-ok')}`).click();
      await expect(page.getByTestId(`provider-status-${await providerId(page, 'e2e-ok')}`)).toHaveText('healthy', { timeout: 15_000 });

      await page.getByTestId(`provider-check-${await providerId(page, 'e2e-auth')}`).click();
      await expect(page.getByTestId(`provider-status-${await providerId(page, 'e2e-auth')}`)).toHaveText('degraded', { timeout: 15_000 });
      await expect(page.getByTestId(`provider-error-${await providerId(page, 'e2e-auth')}`)).toContainText('401');

      await page.getByTestId(`provider-check-${await providerId(page, 'e2e-dead')}`).click();
      await expect(page.getByTestId(`provider-status-${await providerId(page, 'e2e-dead')}`)).toHaveText('offline', { timeout: 15_000 });
      await expect(page.getByTestId(`provider-error-${await providerId(page, 'e2e-dead')}`)).not.toBeEmpty();

      // Never expose the stored credential in the rendered error or DOM.
      const content = await page.content();
      expect(content).not.toContain(SEEDED_SECRET);
    });

    test('recovery: a failing endpoint recovers to healthy once reachable again', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      const okId = await providerId(page, 'e2e-ok');

      await setProviderMode(page, 'down');
      await page.getByTestId(`provider-check-${okId}`).click();
      await expect(page.getByTestId(`provider-status-${okId}`)).toHaveText('offline', { timeout: 15_000 });

      await setProviderMode(page, 'ok');
      await page.getByTestId(`provider-check-${okId}`).click();
      await expect(page.getByTestId(`provider-status-${okId}`)).toHaveText('healthy', { timeout: 15_000 });
    });

    test('discovery populates the model registry with stable rows', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      const okId = await providerId(page, 'e2e-ok');

      await page.getByTestId(`provider-discover-${okId}`).click();
      await expect(page.getByTestId('model-notice')).toContainText('Discovered 2 model(s)', { timeout: 15_000 });
      await expect(modelRow(page, await modelIdForWireId(page, 'e2e-model'))).toBeVisible();
      await expect(modelRow(page, await modelIdForWireId(page, 'e2e-model-2'))).toBeVisible();
    });

    test('inference check proves generation and records measured latency', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      await page.reload();
      await expect(page.getByTestId('model-registry-card')).toBeVisible();

      const row = modelRow(page, await modelIdForWireId(page, 'e2e-model'));
      await expect(row).toBeVisible();
      await row.getByTestId(/^model-check/).click();
      await expect(row.getByTestId(/^model-status/)).toHaveText('healthy', { timeout: 15_000 });
      await expect(row.getByTestId(/^model-latency/)).not.toHaveText('—');
    });

    test('add provider via the UI stores credentials write-only', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      await page.getByTestId('add-provider-btn').click();
      await page.getByTestId('provider-name-input').fill('e2e-ui');
      await page.getByTestId('provider-displayname-input').fill('Added from UI');
      await page.getByTestId('provider-baseurl-input').fill(`http://127.0.0.1:3116/v1`);
      await page.getByTestId('provider-apikey-input').fill(UI_SECRET);
      await page.getByTestId('provider-save-btn').click();

      const id = await providerId(page, 'e2e-ui');
      await expect(page.locator(`[data-provider-id="${id}"]`)).toBeVisible();
      await expect(page.getByTestId(`provider-key-${id}`)).toHaveText('key stored');

      // Neither the rendered DOM nor the API may leak the secret.
      const content = await page.content();
      expect(content).not.toContain(UI_SECRET);
      const apiBody = await (await page.request.get(`${FIXTURE_API}/api/model-providers`)).text();
      expect(apiBody).not.toContain(UI_SECRET);
    });

    test('edit provider: rename, replace then remove the stored key', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      const id = await providerId(page, 'e2e-ui');

      await page.getByTestId(`provider-edit-${id}`).click();
      await page.getByTestId('provider-displayname-input').fill('Renamed via UI');
      await page.getByTestId('provider-save-btn').click();
      await expect(page.locator(`[data-provider-id="${id}"]`)).toContainText('Renamed via UI');

      await page.getByTestId(`provider-edit-${id}`).click();
      await page.getByTestId('provider-remove-key').check();
      await page.getByTestId('provider-save-btn').click();
      await expect(page.getByTestId(`provider-key-${id}`)).toHaveText('no key');
    });

    test('SSRF guard refuses cloud-metadata endpoints in the UI form', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      await page.getByTestId('add-provider-btn').click();
      await page.getByTestId('provider-name-input').fill('evil');
      await page.getByTestId('provider-baseurl-input').fill('http://169.254.169.254/latest/meta-data');
      await page.getByTestId('provider-save-btn').click();
      await expect(page.getByTestId('provider-form-error')).toContainText('blocked');
      await page.getByTestId('provider-dialog').getByRole('button', { name: 'Cancel' }).click();
      await expect(page.getByTestId('provider-card').filter({ hasText: 'evil' })).toHaveCount(0);
    });

    test('disable and re-enable a model, then an agent model assignment persists across reload', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      const okId = await providerId(page, 'e2e-ok');
      const row = modelRow(page, await modelIdForWireId(page, 'e2e-model'));

      await row.getByTestId(/^model-toggle/).click();
      await expect(row.getByTestId(/^model-status/)).toHaveText('disabled', { timeout: 15_000 });
      await row.getByTestId(/^model-toggle/).click();
      await expect(row.getByTestId(/^model-status/)).not.toHaveText('disabled', { timeout: 15_000 });

      // Assign build -> e2e-ok/e2e-model.
      await page.getByTestId('assignment-provider-build').selectOption(okId);
      await page.getByTestId('assignment-model-select-build').selectOption(await modelIdForWireId(page, 'e2e-model'));
      await page.getByTestId('assign-btn-build').click();
      await expect(page.getByTestId('assignment-model-build')).toContainText('e2e-ok/e2e-model', { timeout: 15_000 });

      await page.reload();
      await expect(page.getByTestId('model-assignments-card')).toBeVisible();
      await expect(page.getByTestId('assignment-model-build')).toContainText('e2e-ok/e2e-model');
    });

    test('real execution reaches the fake provider with the exact assigned model id', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      await resetProviderRequests(page);

      const execute = await page.request.post(`${FIXTURE_API}/api/workflows/wf_model_mgmt/execute`);
      expect(execute.ok()).toBe(true);
      const executionId = ((await execute.json()) as { id: string }).id;
      await waitForExecutionStatus(page, executionId, 'completed');

      const requests = await providerRequests(page);
      expect(requests.map((request) => request.model)).toContain('e2e-model');

      await routeToFixture(page);
      await page.goto('/executions');
      const item = page.locator(`[data-testid="execution-item"][data-execution-id="${executionId}"]`);
      await expect(item.getByTestId('execution-status')).toHaveText('completed', { timeout: 15_000 });
      await item.getByRole('button', { name: /stages/i }).click();
      await expect(item.getByTestId('execution-stage-model')).toHaveText('Model: e2e-ok/e2e-model');
    });

    test('disabled assignment fails the execution explicitly — no silent fallback', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      const row = modelRow(page, await modelIdForWireId(page, 'e2e-model'));
      await row.getByTestId(/^model-toggle/).click();
      await expect(row.getByTestId(/^model-status/)).toHaveText('disabled', { timeout: 15_000 });

      await resetProviderRequests(page);
      const execute = await page.request.post(`${FIXTURE_API}/api/workflows/wf_model_mgmt/execute`);
      expect(execute.ok()).toBe(true);
      const executionId = ((await execute.json()) as { id: string }).id;
      await waitForExecutionStatus(page, executionId, 'failed');

      expect(await providerRequests(page)).toHaveLength(0);

      await routeToFixture(page);
      await page.goto('/executions');
      const item = page.locator(`[data-testid="execution-item"][data-execution-id="${executionId}"]`);
      await expect(item.getByTestId('execution-status')).toHaveText('failed', { timeout: 15_000 });
      await item.getByRole('button', { name: /stages/i }).click();
      await expect(item.getByTestId('execution-detail')).toContainText('no automatic fallback');

      // Re-enable for later scenarios.
      await openProvidersPage(page);
      const reenabledRow = modelRow(page, await modelIdForWireId(page, 'e2e-model'));
      await reenabledRow.getByTestId(/^model-toggle/).click();
      await expect(reenabledRow.getByTestId(/^model-status/)).not.toHaveText('disabled', { timeout: 15_000 });
    });

    test('deleting a referenced provider is refused; clearing the assignment allows deletion', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      const okId = await providerId(page, 'e2e-ok');

      // Deletion confirms inline (no native dialog); a provider referenced by
      // assignments is refused with the server's own message.
      await page.getByTestId(`provider-delete-${okId}`).click();
      await expect(page.getByTestId('provider-delete-confirm')).toBeVisible();
      await page.getByTestId('provider-delete-confirm-btn').click();
      await expect(page.getByTestId('model-notice')).toContainText('referenced by active agent assignments', { timeout: 15_000 });
      await expect(page.locator(`[data-provider-id="${okId}"]`)).toBeVisible();
      await expect(page.getByTestId('provider-delete-confirm')).toHaveCount(0);

      await page.getByTestId('clear-btn-build').click();
      await expect(page.getByTestId('assignment-model-build')).toHaveText('Default (global config)', { timeout: 15_000 });

      // Cancelling the inline confirmation deletes nothing.
      const uiId = await providerId(page, 'e2e-ui');
      await page.getByTestId(`provider-delete-${uiId}`).click();
      await expect(page.getByTestId('provider-delete-confirm')).toBeVisible();
      await page.getByTestId('provider-delete-cancel-btn').click();
      await expect(page.getByTestId('provider-delete-confirm')).toHaveCount(0);
      await expect(page.locator(`[data-provider-id="${uiId}"]`)).toBeVisible();

      // Deleting the UI-created provider (no assignments) succeeds.
      await page.getByTestId(`provider-delete-${uiId}`).click();
      await page.getByTestId('provider-delete-confirm-btn').click();
      await expect(page.locator(`[data-provider-id="${uiId}"]`)).toHaveCount(0, { timeout: 15_000 });
    });

    test('assignment back to a registered model works after clearing', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await openProvidersPage(page);
      const okId = await providerId(page, 'e2e-ok');
      await page.getByTestId('assignment-provider-build').selectOption(okId);
      await page.getByTestId('assignment-model-select-build').selectOption(await modelIdForWireId(page, 'e2e-model-2'));
      await page.getByTestId('assign-btn-build').click();
      await expect(page.getByTestId('assignment-model-build')).toContainText('e2e-ok/e2e-model-2', { timeout: 15_000 });
    });

    test('credentials never appear in serialized registry views', async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      const body = await (await page.request.get(`${FIXTURE_API}/api/model-providers`)).text();
      const models = await (await page.request.get(`${FIXTURE_API}/api/models`)).text();
      const assignments = await (await page.request.get(`${FIXTURE_API}/api/agents/assignments`)).text();
      for (const payload of [body, models, assignments]) {
        expect(payload).not.toContain(SEEDED_SECRET);
        expect(payload).not.toContain(UI_SECRET);
        expect(payload).not.toMatch(/"api[_-]?key"/i);
      }
    });
  });
});

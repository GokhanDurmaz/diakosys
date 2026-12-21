import { test, expect, type Page } from '@playwright/test';

/**
 * Settings management center — the product-specific configuration IA.
 *
 * Verifies the acceptance points of the settings rework:
 *  1. `/settings` redirects to Projects; the five sections (Projects,
 *     Agent & Model Providers, Execution & Runtime, Security, Application)
 *     each render a real capability at their own URL, and legacy paths
 *     redirect to their replacements.
 *  2. Projects CRUD works against the real API contract: native folder
 *     picker, server validation surfaced in the form, inline delete
 *     confirmation, 409 reference conflict, and "Set default".
 *  3. Execution & Runtime validates, tracks unsaved changes, discards safely,
 *     persists through the configuration API, shows documented defaults with
 *     the correct env > file > default precedence, and imports behind a
 *     confirmation; discovery limits live in a collapsed Advanced section.
 *  4. Agent & Model Providers embeds the registry with masked keys and real
 *     assignments, and reports catalog failures with a working retry.
 *  5. Security is explicitly read-only posture + honest boundaries; Application
 *     shows read-only instance facts and immediate persisted theme choices.
 *
 * Every endpoint the sections read is stubbed in each test, so the figures are
 * deterministic regardless of the backend instance.
 */

const PICKED_DIR = '/Users/test/Desktop/demo-project';
const SECOND_DIR = '/Users/test/Desktop/other-project';

interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

interface ProjectRequest {
  method: string;
  pathname: string;
  body: unknown;
}

interface ProjectApiState {
  projects: ProjectRecord[];
  requests: ProjectRequest[];
  pickerCalls: number;
}

function projectRecord(id: string, name: string, path: string, isDefault = false): ProjectRecord {
  return { id, name, path, isDefault, createdAt: 1, updatedAt: 1 };
}

function provider(id: string, status: string, hasApiKey = true) {
  return {
    id,
    name: id,
    displayName: id,
    baseUrl: 'http://127.0.0.1:9',
    hasApiKey,
    enabled: true,
    status,
    lastCheckedAt: null,
    lastSuccessAt: null,
    lastFailureAt: status === 'healthy' ? 1_700_000_000_000 : null,
    lastError: status === 'offline' ? 'connection refused' : null,
    lastErrorCategory: status === 'offline' ? 'unreachable' : null,
    latencyMs: null,
    createdAt: 0,
    updatedAt: 0,
    modelCount: 0,
    assignmentCount: 0,
  };
}

function model(id: string) {
  return {
    id,
    providerId: 'local-q8',
    providerName: 'local-q8',
    providerModelId: id,
    displayName: id,
    enabled: true,
    status: 'healthy',
    discoveredAt: 0,
    lastSeenAt: null,
    disappearedAt: null,
    contextWindow: null,
    capabilities: null,
    metadata: null,
    latencyMs: null,
    ttftMs: null,
    tokensPerSec: null,
    lastCheckedAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null,
    lastErrorCategory: null,
  };
}

function assignment(agentId: string) {
  return {
    agentId,
    providerId: 'local-q8',
    modelId: 'm1',
    updatedAt: 0,
    providerName: 'local-q8',
    providerStatus: 'healthy',
    providerBaseUrl: 'http://127.0.0.1:9',
    providerModelId: 'm1',
    modelDisplayName: 'm1',
    modelStatus: 'healthy',
    modelEnabled: true,
    modelDisappearedAt: null,
  };
}

/** Two assignable primary agents plus one subagent the assignment table must skip. */
const AGENTS = [
  { id: 'build', name: 'Build', description: 'Default agent', mode: 'primary', hidden: false },
  { id: 'plan', name: 'Plan', description: 'Read-only planner', mode: 'primary', hidden: false },
  { id: 'explore', name: 'Explore', description: 'Explorer', mode: 'subagent', hidden: false },
];

const PROVIDERS = { providers: [provider('local-q8', 'healthy'), provider('remote-mimo', 'offline', false)] };
const MODELS = { models: [model('m1'), model('m2'), model('m3')] };
const ASSIGNMENTS = { assignments: [assignment('build')] };

/** The documented fallbacks the configuration API reports for unsaved fields. */
const CONFIG_DEFAULTS = {
  endpoint: 'http://127.0.0.1:4096/v1',
  provider: 'Qwen-Mimo',
  modelId: 'Admin/model.gguf',
  modelName: null,
  agent: null,
  startupTimeoutMs: 20_000,
  taskLeaseTtlMs: 1_200_000,
  retry: { maxAttempts: 3, baseMs: 60_000, maxMs: 1_800_000 },
  recoverOnStart: true,
  recoveryCheckIntervalMs: 30_000,
  discoveryMaxProposals: 3,
  discoveryMaxAreas: 8,
};

function settingsConfig(saved: Record<string, unknown> = {}, exists = true) {
  return {
    configFile: '/tester/.config/diakosys/config.json',
    exists,
    config: {
      endpoint: null,
      provider: null,
      modelId: null,
      modelName: null,
      agent: null,
      startupTimeoutMs: null,
      taskLeaseTtlMs: null,
      retry: null,
      recoverOnStart: null,
      recoveryCheckIntervalMs: null,
      discoveryMaxProposals: null,
      discoveryMaxAreas: null,
      ...saved,
    },
    defaults: CONFIG_DEFAULTS,
  };
}

/** Stubs the registry, catalog, project list and configuration endpoints the sections read. */
async function stubSharedApis(page: Page): Promise<void> {
  await page.route('**/api/model-providers', (route) => route.fulfill({ status: 200, json: PROVIDERS }));
  await page.route('**/api/models', (route) => route.fulfill({ status: 200, json: MODELS }));
  await page.route('**/api/agents/assignments', (route) => route.fulfill({ status: 200, json: ASSIGNMENTS }));
  await page.route('**/api/agents', (route) => route.fulfill({ status: 200, json: AGENTS }));
  await page.route('**/api/projects', (route) => route.fulfill({ status: 200, json: [] }));
  await page.route('**/api/settings/config', (route) => route.fulfill({ status: 200, json: settingsConfig() }));
}

/**
 * Stateful mock of the project endpoints matching the server contract:
 * the folder picker validates nothing on the client, POST/PUT validate and
 * reject duplicate paths, PUT /:id/default makes exactly one project default,
 * and DELETE refuses directories flagged as referenced by workflows.
 * Registered after stubSharedApis so its routes take precedence.
 */
async function installProjectsApi(
  page: Page,
  initial: ProjectRecord[] = [],
  options: { pickerPaths?: string[]; conflictIds?: string[] } = {},
): Promise<ProjectApiState> {
  const state: ProjectApiState = {
    projects: initial.map((project) => ({ ...project })),
    requests: [],
    pickerCalls: 0,
  };
  const pickerPaths = [...(options.pickerPaths ?? [PICKED_DIR])];
  let nextId = initial.length + 1;

  await page.route(
    (url) => url.pathname === '/api/projects' || url.pathname.startsWith('/api/projects/'),
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      let body: unknown;
      if (method === 'POST' || method === 'PUT') {
        try {
          body = request.postDataJSON();
        } catch {
          body = undefined;
        }
      }
      state.requests.push({ method, pathname: url.pathname, body });

      if (url.pathname === '/api/projects' && method === 'GET') {
        const ordered = [...state.projects].sort(
          (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name),
        );
        await route.fulfill({ status: 200, json: ordered });
        return;
      }

      if (url.pathname === '/api/projects/select-directory' && method === 'POST') {
        state.pickerCalls += 1;
        const next = pickerPaths.shift();
        await route.fulfill({
          status: 200,
          json: next === undefined ? { cancelled: true } : { cancelled: false, path: next },
        });
        return;
      }

      if (url.pathname === '/api/projects' && method === 'POST') {
        const input = (body ?? {}) as { name?: string; projectDirPath?: string };
        if (!input.name || !input.projectDirPath) {
          await route.fulfill({
            status: 400,
            json: { statusCode: 400, error: 'Bad Request', message: 'Project name and path are required' },
          });
          return;
        }
        if (state.projects.some((project) => project.path === input.projectDirPath)) {
          await route.fulfill({
            status: 409,
            json: {
              statusCode: 409,
              error: 'Conflict',
              message: `Project with path "${input.projectDirPath}" already exists`,
            },
          });
          return;
        }
        const now = 1_700_000_000_000;
        const created: ProjectRecord = {
          id: `proj_${nextId++}`,
          name: input.name,
          path: input.projectDirPath,
          isDefault: false,
          createdAt: now,
          updatedAt: now,
        };
        state.projects.push(created);
        await route.fulfill({ status: 201, json: created });
        return;
      }

      const match = url.pathname.match(/^\/api\/projects\/([^/]+)(\/default)?$/);
      if (!match) {
        await route.fulfill({ status: 404, json: { message: 'Unmocked project request' } });
        return;
      }
      const id = decodeURIComponent(match[1]);
      const index = state.projects.findIndex((project) => project.id === id);
      if (index === -1) {
        await route.fulfill({
          status: 404,
          json: { statusCode: 404, error: 'Not Found', message: `Project ${id} not found` },
        });
        return;
      }

      if (method === 'PUT' && match[2] === '/default') {
        state.projects = state.projects.map((project) => ({
          ...project,
          isDefault: project.id === id,
        }));
        await route.fulfill({ status: 200, json: state.projects[index] });
        return;
      }

      if (method === 'PUT') {
        const input = (body ?? {}) as { name?: string; projectDirPath?: string };
        if (
          input.projectDirPath !== undefined &&
          state.projects.some((project) => project.id !== id && project.path === input.projectDirPath)
        ) {
          await route.fulfill({
            status: 409,
            json: {
              statusCode: 409,
              error: 'Conflict',
              message: `Project with path "${input.projectDirPath}" already exists`,
            },
          });
          return;
        }
        const current = state.projects[index];
        state.projects[index] = {
          ...current,
          name: input.name ?? current.name,
          path: input.projectDirPath ?? current.path,
        };
        await route.fulfill({ status: 200, json: state.projects[index] });
        return;
      }

      if (method === 'DELETE') {
        if (options.conflictIds?.includes(id)) {
          await route.fulfill({
            status: 409,
            json: {
              statusCode: 409,
              error: 'Conflict',
              message: `Cannot delete project "${state.projects[index].name}" - it is referenced by existing workflows`,
            },
          });
          return;
        }
        state.projects.splice(index, 1);
        await route.fulfill({ status: 204 });
        return;
      }

      await route.fulfill({ status: 405, json: { message: 'Method not allowed' } });
    },
  );

  return state;
}

test.describe('Settings management center', () => {
  test('the index redirects to Projects and the five section links work', async ({ page }) => {
    await stubSharedApis(page);
    await page.goto('/settings');
    await expect(page).toHaveURL(/\/settings\/projects$/);
    await expect(page.getByTestId('settings-projects')).toBeVisible();
    await expect(page.getByTestId('settings-nav-projects')).toHaveAttribute('aria-current', 'page');

    const nav = page.getByTestId('settings-section-nav');
    await expect(nav.getByRole('link')).toHaveCount(5);

    await page.getByTestId('settings-nav-agent-model-providers').click();
    await expect(page).toHaveURL(/\/settings\/providers$/);
    await expect(page.getByTestId('settings-providers')).toBeVisible();
    await expect(page.getByTestId('model-registry-card')).toBeVisible();

    await page.getByTestId('settings-nav-execution-runtime').click();
    await expect(page).toHaveURL(/\/settings\/execution$/);
    await expect(page.getByTestId('settings-execution')).toBeVisible();
    await expect(page.getByTestId('settings-config-path')).toHaveText('/tester/.config/diakosys/config.json');

    await page.getByTestId('settings-nav-security').click();
    await expect(page).toHaveURL(/\/settings\/security$/);
    await expect(page.getByTestId('settings-security')).toBeVisible();

    await page.getByTestId('settings-nav-application').click();
    await expect(page).toHaveURL(/\/settings\/application$/);
    await expect(page.getByTestId('settings-application')).toBeVisible();

    // The active section is marked for assistive technology.
    await expect(page.getByTestId('settings-nav-application')).toHaveAttribute('aria-current', 'page');
  });

  test('legacy settings paths redirect to their replacement sections', async ({ page }) => {
    await stubSharedApis(page);

    await page.goto('/settings/general');
    await expect(page).toHaveURL(/\/settings\/application$/);
    await expect(page.getByTestId('settings-application')).toBeVisible();

    await page.goto('/settings/models');
    await expect(page).toHaveURL(/\/settings\/providers$/);
    await expect(page.getByTestId('settings-providers')).toBeVisible();

    await page.goto('/settings/not-a-section');
    await expect(page).toHaveURL(/\/settings\/projects$/);
    await expect(page.getByTestId('settings-projects')).toBeVisible();
  });

  test('Projects registers a picked directory, surfaces server rejections, and edits a project', async ({ page }) => {
    await stubSharedApis(page);
    const state = await installProjectsApi(page, [], {
      pickerPaths: [PICKED_DIR, PICKED_DIR, SECOND_DIR],
    });
    await page.goto('/settings/projects');

    await expect(page.getByTestId('projects-loading')).toBeHidden();
    await expect(page.getByTestId('projects-empty')).toBeVisible();
    await expect(page.getByTestId('settings-projects-scope')).toContainText('no per-project overrides');

    await page.getByTestId('project-add-btn').click();
    await expect(page.getByTestId('project-form')).toBeVisible();

    // Client-side validation stops an empty form before any request.
    await page.getByTestId('project-save-btn').click();
    await expect(page.getByTestId('project-form-error')).toContainText('Project name and directory are required.');
    await page.getByTestId('project-name-input').fill('Demo');
    await page.getByTestId('project-save-btn').click();
    await expect(page.getByTestId('project-form-error')).toContainText(
      'Choose a project directory with the folder picker.',
    );

    // Unsaved form input is reported to the layout and cleared by Cancel.
    await expect(page.getByTestId('settings-unsaved-indicator')).toBeVisible();
    await page.getByTestId('project-cancel-btn').click();
    await expect(page.getByTestId('project-form')).toBeHidden();
    await expect(page.getByTestId('settings-unsaved-indicator')).toBeHidden();

    // Register via the folder picker; the path input is filled from the reply.
    await page.getByTestId('project-add-btn').click();
    await page.getByTestId('project-name-input').fill('Demo');
    await page.getByTestId('project-browse-btn').click();
    await expect(page.getByTestId('project-path-input')).toHaveValue(PICKED_DIR);
    await page.getByTestId('project-save-btn').click();

    await expect(page.getByTestId('project-form')).toBeHidden();
    await expect(page.getByTestId('projects-notice')).toContainText('was registered');
    await expect(page.getByTestId('project-row')).toHaveCount(1);
    await expect(page.getByTestId('project-row')).toContainText('Demo');
    await expect(page.getByTestId('project-row')).toContainText(PICKED_DIR);
    expect(state.pickerCalls).toBe(1);

    // A duplicate path is rejected by the server: the form stays open with the message.
    await page.getByTestId('project-add-btn').click();
    await page.getByTestId('project-name-input').fill('Duplicate');
    await page.getByTestId('project-browse-btn').click();
    await expect(page.getByTestId('project-path-input')).toHaveValue(PICKED_DIR);
    await page.getByTestId('project-save-btn').click();
    await expect(page.getByTestId('project-form-error')).toContainText('already exists');
    await expect(page.getByTestId('project-form')).toBeVisible();
    await page.getByTestId('project-cancel-btn').click();
    await expect(page.getByTestId('project-form')).toBeHidden();

    // Edit the name and pick a new directory.
    await page
      .getByTestId('project-row')
      .filter({ hasText: 'Demo' })
      .getByTestId('project-edit-btn')
      .click();
    await expect(page.getByTestId('project-name-input')).toHaveValue('Demo');
    await page.getByTestId('project-name-input').fill('Demo Renamed');
    await page.getByTestId('project-browse-btn').click();
    await expect(page.getByTestId('project-path-input')).toHaveValue(SECOND_DIR);
    await page.getByTestId('project-save-btn').click();

    await expect(page.getByTestId('projects-notice')).toContainText('was updated');
    await expect(page.getByTestId('project-row')).toHaveCount(1);
    await expect(page.getByTestId('project-row')).toContainText('Demo Renamed');
    await expect(page.getByTestId('project-row')).toContainText(SECOND_DIR);
    expect(state.pickerCalls).toBe(3);

    const createdBody = state.requests.find((r) => r.method === 'POST' && r.pathname === '/api/projects')?.body as
      | { name?: string; projectDirPath?: string }
      | undefined;
    expect(createdBody).toEqual({ name: 'Demo', projectDirPath: PICKED_DIR });
  });

  test('Projects sets the default project and surfaces reference conflicts on delete', async ({ page }) => {
    await stubSharedApis(page);
    const state = await installProjectsApi(
      page,
      [
        projectRecord('proj_alpha', 'Alpha', '/Users/test/Desktop/alpha', true),
        projectRecord('proj_beta', 'Beta', '/Users/test/Desktop/beta'),
      ],
      { conflictIds: ['proj_beta'] },
    );
    await page.goto('/settings/projects');

    await expect(page.getByTestId('project-row')).toHaveCount(2);
    const alphaRow = page.getByTestId('project-row').filter({ hasText: 'Alpha' });
    const betaRow = page.getByTestId('project-row').filter({ hasText: 'Beta' });
    await expect(alphaRow.getByTestId('project-default-badge')).toBeVisible();
    await expect(betaRow.getByTestId('project-default-badge')).toHaveCount(0);
    await expect(alphaRow.getByTestId('project-set-default-btn')).toHaveCount(0);
    await expect(betaRow.getByTestId('project-set-default-btn')).toBeVisible();

    await betaRow.getByTestId('project-set-default-btn').click();
    await expect(page.getByTestId('projects-notice')).toContainText('now the default project');
    await expect(betaRow.getByTestId('project-default-badge')).toBeVisible();
    await expect(alphaRow.getByTestId('project-default-badge')).toHaveCount(0);
    await expect(alphaRow.getByTestId('project-set-default-btn')).toBeVisible();
    expect(
      state.requests.some((r) => r.method === 'PUT' && r.pathname === '/api/projects/proj_beta/default'),
    ).toBe(true);

    // Deletion is guarded by an inline confirmation step.
    await betaRow.getByTestId('project-delete-btn').click();
    await expect(betaRow.getByTestId('project-delete-confirm')).toBeVisible();
    await betaRow.getByTestId('project-delete-cancel-btn').click();
    await expect(betaRow.getByTestId('project-delete-confirm')).toHaveCount(0);
    await expect(page.getByTestId('project-row')).toHaveCount(2);

    // A referenced directory returns 409; the server message is surfaced.
    await betaRow.getByTestId('project-delete-btn').click();
    await betaRow.getByTestId('project-delete-confirm-btn').click();
    await expect(page.getByTestId('projects-action-error')).toContainText('referenced by existing workflows');
    await expect(page.getByTestId('projects-action-error')).toContainText(
      'Remove or update the referencing workflows first',
    );
    await expect(page.getByTestId('project-row')).toHaveCount(2);

    // An unreferenced project deletes cleanly.
    await alphaRow.getByTestId('project-delete-btn').click();
    await alphaRow.getByTestId('project-delete-confirm-btn').click();
    await expect(page.getByTestId('projects-notice')).toContainText('was deleted');
    await expect(page.getByTestId('project-row')).toHaveCount(1);
    await expect(page.getByTestId('project-row')).toContainText('Beta');
  });

  test('Projects reports a registry load failure with retry', async ({ page }) => {
    await stubSharedApis(page);
    let fail = true;
    await page.route('**/api/projects', (route) =>
      route.fulfill(
        fail
          ? {
              status: 500,
              json: { statusCode: 500, error: 'Internal Server Error', message: 'project store unavailable' },
            }
          : { status: 200, json: [projectRecord('proj_1', 'Alpha', '/Users/test/Desktop/alpha', true)] },
      ),
    );
    await page.goto('/settings/projects');

    await expect(page.getByTestId('projects-list-error')).toBeVisible();
    await expect(page.getByTestId('projects-list-error')).toContainText('project store unavailable');
    await expect(page.getByTestId('projects-empty')).toHaveCount(0);

    fail = false;
    await page.getByTestId('projects-list-error').getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('projects-list-error')).toBeHidden();
    await expect(page.getByTestId('project-row')).toHaveCount(1);
  });

  test('Application shows real, read-only identity facts', async ({ page }) => {
    await stubSharedApis(page);
    await page.goto('/settings/application');

    await expect(page.getByTestId('settings-application')).toBeVisible();
    await expect(page.getByTestId('settings-instance-readonly')).toHaveText('Read-only');
    await expect(page.getByTestId('settings-version')).toHaveText('0.1.0');
    await expect(page.getByTestId('settings-license')).toHaveText('Apache-2.0');
    await expect(page.getByTestId('settings-api-base')).toHaveText('/api');
  });

  test('theme choices apply immediately, persist, and resolve system correctly', async ({ page }) => {
    await stubSharedApis(page);
    await page.goto('/settings/application');

    // Default theme with no stored preference is Dark Slate.
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await expect(page.getByTestId('settings-theme-current')).toContainText('Dark theme');

    // Light applies immediately and is remembered.
    await page.getByTestId('settings-theme-light').click();
    await expect(page.locator('html')).toHaveClass(/\blight\b/);
    expect(await page.evaluate(() => localStorage.getItem('diakosys-theme'))).toBe('light');
    await expect(page.getByTestId('settings-theme-light')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('settings-theme-dark')).toHaveAttribute('aria-pressed', 'false');

    // Dark applies immediately and is remembered.
    await page.getByTestId('settings-theme-dark').click();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    expect(await page.evaluate(() => localStorage.getItem('diakosys-theme'))).toBe('dark');

    // System follows the OS preference and does not overwrite the stored choice.
    await page.emulateMedia({ colorScheme: 'light' });
    await page.getByTestId('settings-theme-system').click();
    await expect(page.locator('html')).toHaveClass(/\blight\b/);
    expect(await page.evaluate(() => localStorage.getItem('diakosys-theme'))).toBe('dark');
    await expect(page.getByTestId('settings-theme-current')).toContainText('System theme');
    await expect(page.getByTestId('settings-theme-current')).toContainText('light');
  });

  test('theme buttons are keyboard operable', async ({ page }) => {
    await stubSharedApis(page);
    await page.goto('/settings/application');

    const light = page.getByTestId('settings-theme-light');
    await light.focus();
    await expect(light).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveClass(/\blight\b/);
  });

  test('Agent & Model Providers embeds the registry with masked keys and real assignments', async ({ page }) => {
    await stubSharedApis(page);
    await page.goto('/settings/providers');

    await expect(page.getByTestId('settings-providers')).toBeVisible();
    await expect(page.getByTestId('settings-providers-scope')).toContainText('API keys are write-only');
    await expect(page.getByTestId('settings-providers-scope')).toContainText(
      'There is no GitHub or other integration configuration',
    );

    // Provider cards with live connection states.
    await expect(page.getByTestId('provider-card')).toHaveCount(2);
    await expect(page.getByTestId('provider-status-local-q8')).toHaveText('healthy');
    await expect(page.getByTestId('provider-status-remote-mimo')).toHaveText('offline');
    await expect(page.getByTestId('provider-key-local-q8')).toHaveText('key stored');
    await expect(page.getByTestId('provider-key-remote-mimo')).toHaveText('no key');
    await expect(page.getByTestId('provider-error-remote-mimo')).toHaveText('connection refused');

    // The assignment table covers assignable agents only (the subagent is skipped).
    await expect(page.getByTestId('assignment-row')).toHaveCount(2);
    await expect(page.locator('[data-assignment-agent-id="explore"]')).toHaveCount(0);

    // The credential input is a password field and never carries the stored
    // key: even when editing a provider that HAS a key, the input starts empty
    // and the only way to remove the key is an explicit checkbox.
    await page.getByTestId('provider-edit-local-q8').click();
    await expect(page.getByTestId('provider-dialog')).toBeVisible();
    const keyInput = page.getByTestId('provider-apikey-input');
    await expect(keyInput).toBeVisible();
    await expect(keyInput).toHaveAttribute('type', 'password');
    await expect(keyInput).toHaveValue('');
    await expect(page.getByTestId('provider-remove-key')).toBeVisible();
  });

  test('Agent & Model Providers reports a catalog failure with a working retry', async ({ page }) => {
    await stubSharedApis(page);
    let catalogFail = true;
    await page.route('**/api/agents', (route) =>
      route.fulfill(
        catalogFail
          ? {
              status: 503,
              json: { statusCode: 503, error: 'Service Unavailable', message: 'agent catalog unavailable' },
            }
          : { status: 200, json: AGENTS },
      ),
    );

    await page.goto('/settings/providers');
    await expect(page.getByTestId('settings-providers-error')).toBeVisible();
    await expect(page.getByTestId('settings-providers-error')).toContainText('agent catalog unavailable');
    await expect(page.getByTestId('model-registry-card')).toHaveCount(0);

    catalogFail = false;
    await page.getByTestId('settings-providers-error').getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('settings-providers-error')).toBeHidden();
    await expect(page.getByTestId('model-registry-card')).toBeVisible();
  });

  test('Execution loads the saved configuration and shows documented defaults for unsaved fields', async ({ page }) => {
    await stubSharedApis(page);
    await page.route('**/api/settings/config', (route) =>
      route.fulfill({
        status: 200,
        json: settingsConfig({ endpoint: 'http://127.0.0.1:9090/v1', taskLeaseTtlMs: 600_000 }),
      }),
    );
    await page.goto('/settings/execution');

    await expect(page.getByTestId('settings-execution-loading')).toBeHidden();
    await expect(page.getByTestId('settings-config-exists')).toHaveText('Saved');
    await expect(page.getByTestId('settings-endpoint-input')).toHaveValue('http://127.0.0.1:9090/v1');
    await expect(page.getByTestId('settings-lease-input')).toHaveValue('600000');
    await expect(page.getByTestId('settings-execution')).toContainText('Model defaults');
    await expect(page.getByTestId('settings-execution')).toContainText('Runtime policy');
    await expect(page.getByTestId('settings-execution')).toContainText('Retry policy');

    // Precedence is env > saved file > default: a saved value is what the file
    // holds, while an unsaved field shows its documented fallback.
    const endpointLabel = page.locator('label').filter({ has: page.getByTestId('settings-endpoint-input') });
    await expect(endpointLabel).toContainText('Saved in the file — an environment variable overrides it');
    const providerLabel = page.locator('label').filter({ has: page.getByTestId('settings-provider-input') });
    await expect(page.getByTestId('settings-provider-input')).toHaveValue('');
    await expect(providerLabel).toContainText('Not saved — environment or default: Qwen-Mimo');
    const retryLabel = page.locator('label').filter({ has: page.getByTestId('settings-retry-base-input') });
    await expect(retryLabel).toContainText('Not saved — environment or default: 60000');

    // Discovery limits live in a collapsed Advanced disclosure.
    await expect(page.getByTestId('settings-advanced')).toHaveJSProperty('open', false);
    await expect(page.getByTestId('settings-discovery-proposals-input')).toBeHidden();
    await page.getByTestId('settings-advanced').locator('summary').click();
    await expect(page.getByTestId('settings-advanced')).toHaveJSProperty('open', true);
    await expect(page.getByTestId('settings-discovery-proposals-input')).toBeVisible();
  });

  test('Execution tracks unsaved changes and discards them safely', async ({ page }) => {
    await stubSharedApis(page);
    await page.route('**/api/settings/config', (route) =>
      route.fulfill({ status: 200, json: settingsConfig({ taskLeaseTtlMs: 600_000 }) }),
    );
    await page.goto('/settings/execution');

    await expect(page.getByTestId('settings-unsaved-indicator')).toBeHidden();
    await expect(page.getByTestId('settings-save-btn')).toBeDisabled();
    await expect(page.getByTestId('settings-discard-btn')).toBeDisabled();

    await page.getByTestId('settings-lease-input').fill('900000');
    await expect(page.getByTestId('settings-unsaved-indicator')).toBeVisible();
    await expect(page.getByTestId('settings-save-btn')).toBeEnabled();
    await expect(page.getByTestId('settings-discard-btn')).toBeEnabled();

    // Discard restores the saved value and clears the dirty state.
    await page.getByTestId('settings-discard-btn').click();
    await expect(page.getByTestId('settings-lease-input')).toHaveValue('600000');
    await expect(page.getByTestId('settings-unsaved-indicator')).toBeHidden();
    await expect(page.getByTestId('settings-save-btn')).toBeDisabled();
    await expect(page.getByTestId('settings-notice')).toContainText('Changes discarded');

    // Navigating away while dirty asks for confirmation; declining keeps edits.
    await page.getByTestId('settings-lease-input').fill('123456');
    page.once('dialog', (dialog) => void dialog.dismiss());
    await page.getByTestId('settings-nav-projects').click();
    await expect(page).toHaveURL(/\/settings\/execution$/);
    await expect(page.getByTestId('settings-lease-input')).toHaveValue('123456');

    // Confirming discards and navigates.
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByTestId('settings-nav-projects').click();
    await expect(page).toHaveURL(/\/settings\/projects$/);
  });

  test('Execution saves through the configuration API and clears empty fields', async ({ page }) => {
    const puts: Array<Record<string, unknown>> = [];
    await stubSharedApis(page);
    await page.route('**/api/settings/config', async (route) => {
      if (route.request().method() === 'PUT') {
        puts.push(route.request().postDataJSON() as Record<string, unknown>);
        await route.fulfill({ status: 200, json: settingsConfig({ taskLeaseTtlMs: 900_000 }) });
        return;
      }
      await route.fulfill({ status: 200, json: settingsConfig({ taskLeaseTtlMs: 600_000 }) });
    });
    await page.goto('/settings/execution');

    await page.getByTestId('settings-lease-input').fill('900000');
    await page.getByTestId('settings-save-btn').click();

    await expect(page.getByTestId('settings-notice')).toContainText('Configuration saved');
    await expect(page.getByTestId('settings-unsaved-indicator')).toBeHidden();
    await expect(page.getByTestId('settings-lease-input')).toHaveValue('900000');

    // Every known field is sent so omitted keys keep their stored values.
    expect(puts).toHaveLength(1);
    expect(puts[0].taskLeaseTtlMs).toBe(900_000);
    expect(puts[0].endpoint).toBeNull();
    expect(puts[0].retry).toBeNull();

    // Saving an empty numeric field clears it (null), falling back to defaults.
    await page.getByTestId('settings-lease-input').fill('');
    await page.getByTestId('settings-save-btn').click();
    await expect(page.getByTestId('settings-notice')).toContainText('Configuration saved');
    expect(puts).toHaveLength(2);
    expect(puts[1].taskLeaseTtlMs).toBeNull();
  });

  test('Execution validates before saving and surfaces server rejections', async ({ page }) => {
    let rejectNext = false;
    await stubSharedApis(page);
    await page.route('**/api/settings/config', async (route) => {
      if (route.request().method() === 'PUT') {
        if (rejectNext) {
          await route.fulfill({
            status: 400,
            json: {
              statusCode: 400,
              error: 'Bad Request',
              message: 'server rejected: endpoint host is not allowed',
              field: 'endpoint',
            },
          });
          return;
        }
        await route.fulfill({ status: 200, json: settingsConfig() });
        return;
      }
      await route.fulfill({ status: 200, json: settingsConfig() });
    });
    await page.goto('/settings/execution');

    // Client-side validation stops the save before any request.
    await page.getByTestId('settings-startup-input').fill('0');
    await page.getByTestId('settings-save-btn').click();
    await expect(page.getByTestId('settings-startup-input-error')).toContainText('between 1 and');
    await expect(page.getByTestId('settings-save-error')).toBeVisible();

    await page.getByTestId('settings-startup-input').fill('');
    await expect(page.getByTestId('settings-save-error')).toBeHidden();

    // Retry invariant: maximum below base is refused client-side.
    await page.getByTestId('settings-retry-attempts-input').fill('3');
    await page.getByTestId('settings-retry-base-input').fill('60000');
    await page.getByTestId('settings-retry-max-input').fill('1000');
    await page.getByTestId('settings-save-btn').click();
    await expect(page.getByTestId('settings-retry-error')).toContainText('greater than or equal');

    // A value the client accepts but the server refuses: the server's own
    // message is surfaced verbatim, not a generic failure.
    rejectNext = true;
    await page.getByTestId('settings-retry-attempts-input').fill('');
    await page.getByTestId('settings-retry-base-input').fill('');
    await page.getByTestId('settings-retry-max-input').fill('');
    await page.getByTestId('settings-endpoint-input').fill('http://127.0.0.1:9090/v1');
    await page.getByTestId('settings-save-btn').click();
    await expect(page.getByTestId('settings-save-error')).toContainText('server rejected');
  });

  test('Execution reports a configuration load failure with retry', async ({ page }) => {
    let fail = true;
    await stubSharedApis(page);
    await page.route('**/api/settings/config', (route) =>
      route.fulfill(
        fail
          ? {
              status: 500,
              json: { statusCode: 500, error: 'Internal Server Error', message: 'configuration store unavailable' },
            }
          : { status: 200, json: settingsConfig() },
      ),
    );
    await page.goto('/settings/execution');

    await expect(page.getByTestId('settings-execution-load-error')).toBeVisible();
    await expect(page.getByTestId('settings-execution-load-error')).toContainText('configuration store unavailable');
    await expect(page.getByTestId('settings-save-btn')).toHaveCount(0);

    fail = false;
    await page.getByTestId('settings-execution-load-error').getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('settings-execution-load-error')).toBeHidden();
    await expect(page.getByTestId('settings-endpoint-input')).toBeVisible();
  });

  test('Execution import confirms, then replaces the known settings', async ({ page }) => {
    let puts = 0;
    await stubSharedApis(page);
    await page.route('**/api/settings/config', async (route) => {
      if (route.request().method() === 'PUT') {
        puts += 1;
        const body = route.request().postDataJSON() as Record<string, unknown>;
        expect(body.endpoint).toBe('http://127.0.0.1:9090/v1');
        expect(body.startupTimeoutMs).toBe(15000);
        await route.fulfill({
          status: 200,
          json: settingsConfig({ endpoint: 'http://127.0.0.1:9090/v1', startupTimeoutMs: 15000 }),
        });
        return;
      }
      await route.fulfill({ status: 200, json: settingsConfig() });
    });
    await page.goto('/settings/execution');

    // Register the dialog listener BEFORE the file event, then import asks
    // for confirmation before writing.
    const dialogPromise = page.waitForEvent('dialog');
    await page.getByTestId('settings-import-input').setInputFiles({
      name: 'import.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ endpoint: 'http://127.0.0.1:9090/v1', startupTimeoutMs: 15000 })),
    });
    const confirm = await dialogPromise;
    expect(confirm.message()).toContain('Importing replaces');
    await confirm.accept();

    await expect(page.getByTestId('settings-notice')).toContainText('Configuration imported');
    expect(puts).toBe(1);

    // A declining confirmation writes nothing.
    page.once('dialog', (d) => void d.dismiss());
    puts = 0;
    await page.getByTestId('settings-import-input').setInputFiles({
      name: 'import2.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ endpoint: 'http://127.0.0.1:8080/v1' })),
    });
    await page.waitForTimeout(300);
    expect(puts).toBe(0);

    // Invalid JSON is rejected before any request.
    await page.getByTestId('settings-import-input').setInputFiles({
      name: 'broken.json',
      mimeType: 'application/json',
      buffer: Buffer.from('not json'),
    });
    await expect(page.getByTestId('settings-import-error')).toBeVisible();
  });

  test('Security states the read-only enforced posture and honest boundaries', async ({ page }) => {
    await stubSharedApis(page);
    await page.goto('/settings/security');

    await expect(page.getByTestId('settings-security')).toBeVisible();
    await expect(page.getByTestId('security-readonly-badge')).toHaveText('Read-only');
    await expect(page.getByTestId('security-posture-binding')).toContainText('127.0.0.1');
    await expect(page.getByTestId('security-posture-origin')).toContainText('local origin');
    await expect(page.getByTestId('security-posture-credentials')).toContainText('AES-256-GCM');
    await expect(page.getByTestId('security-posture-ssrf')).toBeVisible();
    await expect(page.getByTestId('security-posture-redaction')).toBeVisible();

    const boundaries = page.getByTestId('settings-security-boundaries');
    await expect(boundaries).toContainText('no user accounts or authentication');
    await expect(boundaries).toContainText('no GitHub');
    await expect(boundaries).toContainText('not protection against an attacker');
  });

  test('settings sections are reachable by keyboard', async ({ page }) => {
    await stubSharedApis(page);
    await page.goto('/settings');

    // Tab through to the section navigation and activate with Enter.
    const providersLink = page.getByTestId('settings-nav-agent-model-providers');
    await providersLink.focus();
    await expect(providersLink).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/settings\/providers$/);
    await expect(page.getByTestId('model-registry-card')).toBeVisible();

    // The execution form fields are focusable and editable by keyboard.
    await page.getByTestId('settings-nav-execution-runtime').click();
    const endpoint = page.getByTestId('settings-endpoint-input');
    await endpoint.focus();
    await expect(endpoint).toBeFocused();
    await endpoint.fill('http://127.0.0.1:9090/v1');
    await expect(endpoint).toHaveValue('http://127.0.0.1:9090/v1');
  });
});

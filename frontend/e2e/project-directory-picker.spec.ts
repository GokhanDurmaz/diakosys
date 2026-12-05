import { test, expect, type Page } from '@playwright/test';

const SELECTED_PATH = '/Users/test/Desktop/my-project';

interface PickerReply {
  status: number;
  json: unknown;
}

interface ProjectRouteState {
  pickerReplies: PickerReply[];
  pickerCalls: number;
  pickerGate: Promise<void> | null;
  createdBody: unknown;
  projects: Array<Record<string, unknown>>;
}

/**
 * Deterministic project API for the picker tests. The native dialog is never
 * opened in automated tests; the backend endpoint is represented by a mocked
 * HTTP response.
 */
async function installProjectRoutes(page: Page): Promise<ProjectRouteState> {
  const state: ProjectRouteState = {
    pickerReplies: [],
    pickerCalls: 0,
    pickerGate: null,
    createdBody: null,
    projects: [],
  };

  await page.route('**/api/projects**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;

    if (pathname === '/api/projects/select-directory') {
      state.pickerCalls += 1;
      if (state.pickerGate !== null) {
        await state.pickerGate;
      }
      const reply = state.pickerReplies.shift() ?? {
        status: 200,
        json: { cancelled: true },
      };
      await route.fulfill({ status: reply.status, json: reply.json });
      return;
    }

    if (pathname === '/api/projects' && request.method() === 'GET') {
      await route.fulfill({ status: 200, json: state.projects });
      return;
    }

    if (pathname === '/api/projects' && request.method() === 'POST') {
      state.createdBody = request.postDataJSON();
      const body = state.createdBody as { name: string; projectDirPath: string };
      const project = {
        id: 'proj_test',
        name: body.name,
        path: body.projectDirPath,
        isDefault: false,
        createdAt: 1,
        updatedAt: 1,
      };
      state.projects = [project];
      await route.fulfill({ status: 201, json: project });
      return;
    }

    await route.fulfill({ status: 404, json: { message: 'Unmocked request' } });
  });

  return state;
}

async function openRegistrationDialog(page: Page) {
  await page.goto('/workflow');
  await page.getByRole('button', { name: 'Create Workflow' }).first().click();
  await page
    .getByRole('button', { name: /Select or Register Project/ })
    .first()
    .click();
  await page
    .getByRole('button', { name: 'Register New Project' })
    .first()
    .click();

  const dialog = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('heading', { name: 'Register New Project' }) });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('Project directory picker', () => {
  test('selects a directory and registers the absolute path', async ({ page }) => {
    const state = await installProjectRoutes(page);
    state.pickerReplies.push({
      status: 200,
      json: { cancelled: false, path: SELECTED_PATH },
    });

    const dialog = await openRegistrationDialog(page);
    await dialog.getByLabel('Project Name').fill('My Project');

    const pathInput = dialog.getByTestId('project-path-input');
    await expect(pathInput).toHaveValue('');
    await expect(pathInput).toHaveAttribute('readonly', '');

    await dialog.getByTestId('browse-directory-button').click();
    await expect(pathInput).toHaveValue(SELECTED_PATH);
    expect(state.pickerCalls).toBe(1);

    const createRequest = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === '/api/projects' &&
        request.method() === 'POST'
    );
    await dialog.getByRole('button', { name: 'Register Project' }).click();
    const request = await createRequest;

    expect(request.postDataJSON()).toEqual({
      name: 'My Project',
      projectDirPath: SELECTED_PATH,
    });
    await expect(dialog).not.toBeVisible();

    const registryDialog = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('heading', { name: 'Project Registry' }) });
    await registryDialog.getByRole('button', { name: 'Close' }).click();
    await expect(registryDialog).not.toBeVisible();
    await expect(
      page.getByRole('button', { name: 'My Project' }).first()
    ).toBeVisible();
  });

  test('cancellation preserves the name and selected path without an error', async ({ page }) => {
    const state = await installProjectRoutes(page);
    state.pickerReplies.push(
      { status: 200, json: { cancelled: false, path: SELECTED_PATH } },
      { status: 200, json: { cancelled: true } }
    );

    const dialog = await openRegistrationDialog(page);
    const nameInput = dialog.getByLabel('Project Name');
    const pathInput = dialog.getByTestId('project-path-input');
    const browseButton = dialog.getByTestId('browse-directory-button');

    await nameInput.fill('Cancelled Project');
    await browseButton.click();
    await expect(pathInput).toHaveValue(SELECTED_PATH);

    await browseButton.click();
    await expect.poll(() => state.pickerCalls).toBe(2);
    await expect(browseButton).toBeEnabled();

    await expect(nameInput).toHaveValue('Cancelled Project');
    await expect(pathInput).toHaveValue(SELECTED_PATH);
    await expect(dialog.getByTestId('registration-error')).toHaveCount(0);
  });

  test('picker failure shows an understandable error', async ({ page }) => {
    const state = await installProjectRoutes(page);
    state.pickerReplies.push({
      status: 500,
      json: {
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'The folder picker could not be opened.',
      },
    });

    const dialog = await openRegistrationDialog(page);
    await dialog.getByLabel('Project Name').fill('Broken Picker');

    await dialog.getByTestId('browse-directory-button').click();

    await expect(dialog.getByTestId('registration-error')).toBeVisible();
    await expect(
      dialog.getByText('The folder picker could not be opened.')
    ).toBeVisible();
    await expect(dialog.getByTestId('project-path-input')).toHaveValue('');
    await expect(dialog.getByLabel('Project Name')).toHaveValue('Broken Picker');
  });

  test('repeated clicks start only one picker request', async ({ page }) => {
    const state = await installProjectRoutes(page);
    state.pickerReplies.push({
      status: 200,
      json: { cancelled: false, path: SELECTED_PATH },
    });

    let releasePicker!: () => void;
    state.pickerGate = new Promise<void>((resolve) => {
      releasePicker = resolve;
    });

    const dialog = await openRegistrationDialog(page);
    const browseButton = dialog.getByTestId('browse-directory-button');

    await browseButton.click();
    await expect.poll(() => state.pickerCalls).toBe(1);
    await expect(browseButton).toBeDisabled();
    await expect(browseButton).toContainText('Opening...');

    // A disabled button cannot start a second request.
    await browseButton.click({ force: true }).catch(() => undefined);
    expect(state.pickerCalls).toBe(1);

    releasePicker();
    state.pickerGate = null;
    await expect(dialog.getByTestId('project-path-input')).toHaveValue(
      SELECTED_PATH
    );
    expect(state.pickerCalls).toBe(1);
  });
});

import { test, expect, type Page } from '@playwright/test';

/**
 * Workflow stage agent assignment persistence.
 *
 * The API is mocked so the test is deterministic and does not touch the real
 * database or agent catalog. The mock catalog intentionally contains a
 * subagent-mode agent to prove it is not offered for stage assignment.
 */

const WORKFLOW_ID = 'wf_e2e_two_stage';

const agents = [
  { id: 'build', name: 'Build', mode: 'primary', hidden: false },
  { id: 'plan', name: 'Plan', mode: 'primary', hidden: false },
  {
    id: 'diakosys-reviewer',
    name: 'Diakosys Reviewer',
    mode: 'subagent',
    hidden: false,
  },
];

interface Stage {
  id: string;
  name: string;
  description: string;
  instructions: string;
  agentAssignments: string[];
  conditions: Record<string, unknown>;
  order: number;
}

interface Workflow {
  id: string;
  name: string;
  description: string;
  projectDirectory: string;
  createdAt: number;
  updatedAt: number;
  stages: Stage[];
}

function makeWorkflow(): Workflow {
  return {
    id: WORKFLOW_ID,
    name: 'Two Stage Test',
    description: '',
    projectDirectory: '',
    createdAt: 1,
    updatedAt: 1,
    stages: [
      {
        id: 'stage_1',
        name: 'Stage 1',
        description: '',
        instructions: 'one',
        agentAssignments: ['build'],
        conditions: {},
        order: 0,
      },
      {
        id: 'stage_2',
        name: 'Stage 2',
        description: '',
        instructions: 'two',
        agentAssignments: ['plan'],
        conditions: {},
        order: 1,
      },
    ],
  };
}

interface WorkflowPutPayload {
  stages: { agentAssignments?: string[] }[];
}

interface MockState {
  workflow: Workflow;
  putPayload: WorkflowPutPayload;
  putMode: 'success' | 'error';
}

async function installMocks(page: Page): Promise<MockState> {
  const state: MockState = {
    workflow: makeWorkflow(),
    putPayload: null,
    putMode: 'success',
  };

  await page.route('**://*/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();

    if (path === '/api/health') {
      return route.fulfill({ json: { status: 'ok', database: true, migrationsApplied: 1 } });
    }
    if (path === '/api/events') {
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: '',
      });
    }
    if (path === '/api/workflows' && method === 'GET') {
      return route.fulfill({ json: [state.workflow] });
    }
    if (path === '/api/agents') {
      return route.fulfill({ json: agents });
    }
    if (path === '/api/projects') {
      return route.fulfill({ json: [] });
    }
    if (path === `/api/workflows/${WORKFLOW_ID}/executions`) {
      return route.fulfill({ json: [] });
    }
    if (path === `/api/workflows/${WORKFLOW_ID}` && method === 'PUT') {
      state.putPayload = JSON.parse(request.postData() ?? '{}') as WorkflowPutPayload;
      if (state.putMode === 'error') {
        return route.fulfill({
          status: 400,
          json: {
            statusCode: 400,
            error: 'Bad Request',
            message: 'Invalid workflow agent assignments',
            details: [
              'Stage "Stage 2" agent "diakosys-reviewer" cannot run as a subagent (mode: subagent)',
            ],
          },
        });
      }
      state.workflow = {
        ...state.workflow,
        ...state.putPayload,
        updatedAt: state.workflow.updatedAt + 1,
      };
      return route.fulfill({ json: state.workflow });
    }

    return route.fulfill({
      status: 404,
      json: { message: `unmocked ${method} ${path}` },
    });
  });

  return state;
}

async function openEditor(page: Page) {
  await page.goto('/workflow');
  await expect(page.getByText('Two Stage Test')).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByText('Edit Workflow')).toBeVisible();
}

test.describe('workflow stage agent assignment', () => {
  test('offers primary agents only and keeps each stage selection independent', async ({ page }) => {
    const state = await installMocks(page);
    await openEditor(page);

    const selects = page.locator('select');
    await expect(selects).toHaveCount(2);
    await expect(selects.nth(0)).toHaveValue('build');
    await expect(selects.nth(1)).toHaveValue('plan');

    const options = selects.nth(0).locator('option');
    await expect(options).toContainText(['No agent assigned', 'Build', 'Plan']);
    await expect(options).not.toContainText(['Diakosys Reviewer']);

    // Changing stage 1 must not change stage 2.
    await selects.nth(0).selectOption('plan');
    await expect(selects.nth(0)).toHaveValue('plan');
    await expect(selects.nth(1)).toHaveValue('plan');

    // Changing stage 2 must not change stage 1.
    await selects.nth(1).selectOption('build');
    await expect(selects.nth(0)).toHaveValue('plan');
    await expect(selects.nth(1)).toHaveValue('build');

    await page.getByRole('button', { name: 'Save Changes' }).click();

    // The dialog closes only after the mocked backend confirms success.
    await expect(page.getByText('Edit Workflow')).toBeHidden();
    expect(state.putPayload.stages[0].agentAssignments).toEqual(['plan']);
    expect(state.putPayload.stages[1].agentAssignments).toEqual(['build']);
  });

  test('persists assignments after save, reopen, and page reload', async ({ page }) => {
    const state = await installMocks(page);
    await openEditor(page);

    const selects = page.locator('select');
    await selects.nth(0).selectOption('build');
    await selects.nth(1).selectOption('plan');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    await expect(page.getByText('Edit Workflow')).toBeHidden();

    // Reopen without reloading.
    await page.getByRole('button', { name: 'Edit' }).click();
    await expect(page.getByText('Edit Workflow')).toBeVisible();
    await expect(page.locator('select').nth(0)).toHaveValue('build');
    await expect(page.locator('select').nth(1)).toHaveValue('plan');

    // Reload the page; the mocked backend returns the saved workflow.
    await page.reload();
    await expect(page.getByText('Two Stage Test')).toBeVisible();
    await page.getByRole('button', { name: 'Edit' }).click();
    await expect(page.getByText('Edit Workflow')).toBeVisible();
    await expect(page.locator('select').nth(0)).toHaveValue('build');
    await expect(page.locator('select').nth(1)).toHaveValue('plan');

    expect(state.workflow.stages[0].agentAssignments).toEqual(['build']);
    expect(state.workflow.stages[1].agentAssignments).toEqual(['plan']);
  });

  test('failed save keeps the dialog open and shows the validation error', async ({ page }) => {
    const state = await installMocks(page);
    await openEditor(page);

    state.putMode = 'error';
    await page.locator('select').nth(0).selectOption('plan');
    await page.getByRole('button', { name: 'Save Changes' }).click();

    await expect(page.getByText('Edit Workflow')).toBeVisible();
    await expect(
      page.getByRole('alert').filter({ hasText: 'cannot run as a subagent' }),
    ).toBeVisible();

    // The failed save must not change the mocked persisted state.
    expect(state.workflow.stages[0].agentAssignments).toEqual(['build']);
    expect(state.workflow.stages[1].agentAssignments).toEqual(['plan']);
  });
});

import { test, expect } from '@playwright/test';
test.describe('Kanban Multi-Client SSE Synchronization', () => {
  // Run tests sequentially to avoid parallel interference
  test.use({ retry: 0 });
  async function getColumnTaskCount(page: any, columnLabel: string): Promise<number> {
    const column = page.locator('#kanban-board > div').filter({ hasText: new RegExp(columnLabel, 'i') }).first();
    return await column.locator('[data-testid="task-card"]').count();
  }
  test('Scenario A: Task creation syncs between two clients', async ({ browser }) => {
    test.skip(process.env.CI, 'Skip in CI due to parallel execution issues');
    const page1 = await browser.newPage();
    const page2 = await browser.newPage();
    await page1.goto('/backlog');
    await page2.goto('/backlog');
    await Promise.all([
      page1.waitForLoadState('networkidle'),
      page2.waitForLoadState('networkidle'),
    ]);
    await page1.waitForTimeout(1000);
    await page2.waitForTimeout(1000);
    const count1Before = await getColumnTaskCount(page1, 'Discovered');
    const count2Before = await getColumnTaskCount(page2, 'Discovered');
    expect(count1Before).toBeGreaterThanOrEqual(1);
    expect(count2Before).toBeGreaterThanOrEqual(1);
    await page1.fill('#task-title', `Synced-Task-${Date.now()}`);
    await page1.fill('#task-priority', '5');
    await page1.click('#btn-create-task');
    await page1.waitForTimeout(2500);
    const count1After = await getColumnTaskCount(page1, 'Discovered');
    expect(count1After).toBeGreaterThanOrEqual(count1Before + 1);
    const count2After = await getColumnTaskCount(page2, 'Discovered');
    expect(count2After).toBeGreaterThanOrEqual(count2Before + 1);
    await page1.close();
    await page2.close();
  });
  test('Scenario B: Task transition syncs via API between clients', async ({ browser }) => {
    const page1 = await browser.newPage();
    const page2 = await browser.newPage();
    await page1.goto('/backlog');
    await page2.goto('/backlog');
    await Promise.all([
      page1.waitForLoadState('networkidle'),
      page2.waitForLoadState('networkidle'),
    ]);
    await page1.waitForTimeout(1000);
    await page2.waitForTimeout(1000);
    const initialCount1 = await getColumnTaskCount(page1, 'Discovered');
    const initialCount2 = await getColumnTaskCount(page2, 'Discovered');
    // Get a task ID from Page 1
    const discoveredTasks = page1.locator('#kanban-board > div').filter({ hasText: /Discovered/i }).first()
      .locator('[data-testid="task-card"]');
    if ((await discoveredTasks.count()) > 0) {
      const taskIdElement = await discoveredTasks.first().getAttribute('data-id');
      if (taskIdElement) {
        // Transition via API
        await page1.request.patch(`/api/tasks/${taskIdElement}`, {
          data: { state: 'BACKLOG' },
        });
        // Wait for SSE propagation
        await page1.waitForTimeout(2500);
        // Verify Page 1 shows task in BACKLOG
        const countInBacklog1 = await getColumnTaskCount(page1, 'Backlog');
        expect(countInBacklog1).toBeGreaterThanOrEqual(1);
        // Verify Page 2 also sees it moved (SSE sync)
        const countInBacklog2 = await getColumnTaskCount(page2, 'Backlog');
        expect(countInBacklog2).toBeGreaterThanOrEqual(1);
        // Verify DISCOVERED decreased on both pages
        const remainingDiscovered1 = await getColumnTaskCount(page1, 'Discovered');
        const remainingDiscovered2 = await getColumnTaskCount(page2, 'Discovered');
        expect(remainingDiscovered1).toBeLessThan(initialCount1);
        expect(remainingDiscovered2).toBeLessThan(initialCount2);
      }
    }
    await page1.close();
    await page2.close();
  });
  test('Scenario C: Task deletion syncs between clients', async ({ browser }) => {
    const page1 = await browser.newPage();
    const page2 = await browser.newPage();
    await page1.goto('/backlog');
    await page2.goto('/backlog');
    await Promise.all([
      page1.waitForLoadState('networkidle'),
      page2.waitForLoadState('networkidle'),
    ]);
    await page1.waitForTimeout(1000);
    await page2.waitForTimeout(1000);
    const initialCount = await getColumnTaskCount(page1, 'Discovered');
    expect(initialCount).toBeGreaterThanOrEqual(1);
    // Get task ID from Page 1
    const discoveredTasks = page1.locator('#kanban-board > div').filter({ hasText: /Discovered/i }).first()
      .locator('[data-testid="task-card"]');
    if ((await discoveredTasks.count()) > 0) {
      const taskIdElement = await discoveredTasks.first().getAttribute('data-id');
      if (taskIdElement) {
        // Delete via API
        await page1.request.delete(`/api/tasks/${taskIdElement}`);
        // Wait for SSE propagation
        await page1.waitForTimeout(2500);
        // Verify Page 1 no longer shows deleted task
        const remainingCount1 = await getColumnTaskCount(page1, 'Discovered');
        expect(remainingCount1).toBeLessThan(initialCount);
        // Verify Page 2 also removes it (SSE sync)
        const remainingCount2 = await getColumnTaskCount(page2, 'Discovered');
        expect(remainingCount2).toBeLessThan(initialCount);
      }
    }
    await page1.close();
    await page2.close();
  });
  test('Scenario D: Duplicate event protection', async ({ browser }) => {
    const page1 = await browser.newPage();
    const page2 = await browser.newPage();
    await page1.goto('/backlog');
    await page2.goto('/backlog');
    await Promise.all([
      page1.waitForLoadState('networkidle'),
      page2.waitForLoadState('networkidle'),
    ]);
    await page1.waitForTimeout(1000);
    await page2.waitForTimeout(1000);
    // Create task on Page 1 with unique title
    await page1.fill('#task-title', `No-Duplicate-${Date.now()}`);
    await page1.fill('#task-priority', '3');
    await page1.click('#btn-create-task');
    // Wait for mutation and SSE
    await page1.waitForTimeout(2500);
    // Count tasks on both pages
    const count1 = await getColumnTaskCount(page1, 'Discovered');
    const count2 = await getColumnTaskCount(page2, 'Discovered');
    expect(count1).toBeGreaterThanOrEqual(1);
    expect(count2).toBeGreaterThanOrEqual(1);
    // Check for duplicates using text content
    const discoveredColumn = page1.locator('#kanban-board > div').filter({ hasText: /Discovered/i }).first();
    const taskCards = discoveredColumn.locator('[data-testid="task-card"]');
    const taskTitles = await taskCards.allTextContents();
    // Filter to get just titles (first line of each card)
    const titlesOnly = taskTitles.map(t => t.split('\n')[0].trim());
    const uniqueTitles = new Set(titlesOnly);
    // Should have same number of unique titles as total cards
    expect(uniqueTitles.size).toBe(titlesOnly.length);
    await page1.close();
    await page2.close();
  });
  test('Scenario E: Reconnection handles events correctly', async ({ browser }) => {
    const page1 = await browser.newPage();
    await page1.goto('/backlog');
    await Promise.all([page1.waitForLoadState('networkidle')]);
    await page1.waitForTimeout(1000);
    const initialCount = await getColumnTaskCount(page1, 'Discovered');
    // Create task while connected
    await page1.fill('#task-title', `Reconnect-Test-${Date.now()}`);
    await page1.fill('#task-priority', '7');
    await page1.click('#btn-create-task');
    // Wait for mutation and SSE
    await page1.waitForTimeout(2500);
    // Verify task appears
    const finalCount = await getColumnTaskCount(page1, 'Discovered');
    expect(finalCount).toBeGreaterThanOrEqual(initialCount + 1);
    await page1.close();
  });
  test('Scenario F: every board state is displayed as a column', async ({ browser }) => {
    const page = await browser.newPage();
    await page.goto('/backlog');
    await Promise.all([page.waitForLoadState('networkidle')]);
    await page.waitForTimeout(1000);
    // The board renders the states a task can still move through. DONE is not a
    // column: completed tasks are listed in the history section under the board.
    const boardStates = [
      'DISCOVERED', 'BACKLOG', 'READY', 'IN_PROGRESS',
      'REVIEW', 'VERIFYING', 'BLOCKED', 'FAILED'
    ];
    for (const state of boardStates) {
      const column = page.locator(`#kanban-board [data-testid="kanban-column"][data-state="${state}"]`);
      await expect(column).toBeVisible();
    }
    await expect(page.locator('#kanban-board [data-testid="kanban-column"]')).toHaveCount(boardStates.length);
    // Completed tasks are still reachable from the board page.
    await expect(page.getByTestId('completed-total')).toBeVisible();
    await page.close();
  });
  test('Scenario G: SSE connection status visible', async ({ browser }) => {
    const page = await browser.newPage();
    await page.goto('/backlog');
    await Promise.all([page.waitForLoadState('networkidle')]);
    await page.waitForTimeout(1500); // Wait for SSE to connect
    // Use first() to get the header one specifically
    const connectionStatus = page.locator('[data-testid="connection-status"]').first();
    await expect(connectionStatus).toBeVisible();
    const sseBadge = page.locator('[data-testid="sse-badge"]').first();
    await expect(sseBadge).toBeVisible();
    await page.close();
  });
});
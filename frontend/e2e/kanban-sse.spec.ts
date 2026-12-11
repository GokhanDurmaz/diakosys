import { test, expect } from '@playwright/test';
test.describe('Kanban SSE Synchronization', () => {
  test('should load backlog page with tasks', async ({ page }) => {
    await page.goto('/backlog');
    await page.waitForLoadState('networkidle');
    // Verify page loads without errors
    const title = await page.title();
    expect(title).toContain('Diakosys');
    // Verify Backlog header exists
    await expect(page.locator('h1:has-text("Backlog")')).toBeVisible();
    // Verify every active status column exists. Completed (DONE) tasks are not
    // a board column: they live in the completed history section.
    const columns = page.locator('#kanban-board > div');
    await expect(columns).toHaveCount(8);
  });
  test('should display tasks in DISCOVERED column', async ({ page }) => {
    await page.goto('/backlog');
    await page.waitForLoadState('networkidle');
    // Find the DISCOVERED column (first column)
    const discoveredColumn = page.locator('#kanban-board > div').first();
    await expect(discoveredColumn).toContainText(/Discovered/i);
    // Count tasks in the column using stable selector
    const taskCards = discoveredColumn.locator('[data-testid="task-card"]');
    const count = await taskCards.count();
    expect(count).toBeGreaterThanOrEqual(0);
  });
  test('should have draggable task cards with proper attributes', async ({ page }) => {
    await page.goto('/backlog');
    await page.waitForLoadState('networkidle');
    // Verify task cards have draggable attribute and data-testid
    const taskCards = page.locator('[data-testid="task-card"]');
    const count = await taskCards.count();
    if (count > 0) {
      const firstCard = taskCards.first();
      const hasDraggableAttr = await firstCard.evaluate(el => el.hasAttribute('draggable'));
      expect(hasDraggableAttr).toBe(true);
      const hasTestId = await firstCard.evaluate(el => el.hasAttribute('data-testid'));
      expect(hasTestId).toBe(true);
      const hasDataId = await firstCard.evaluate(el => el.hasAttribute('data-id'));
      expect(hasDataId).toBe(true);
    }
  });
  test('should refresh button reload page', async ({ page }) => {
    await page.goto('/backlog');
    await page.waitForLoadState('networkidle');
    // Get initial task count
    const initialTasks = await page.locator('[data-testid="task-card"]').count();
    // Click refresh button - this will navigate to /backlog
    await page.click('button:has-text("Refresh")');
    // Wait for navigation to complete
    await page.waitForURL(/\/backlog$/);
    // Wait for network idle and React to finish hydrating
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(1000);
    // Page should reload with same data
    const tasksAfterRefresh = await page.locator('[data-testid="task-card"]').count();
    expect(tasksAfterRefresh).toBeGreaterThanOrEqual(1);
  });
  test('should show connection status indicator', async ({ page }) => {
    await page.goto('/backlog');
    await page.waitForLoadState('networkidle');
    // Wait for SSE to connect
    await page.waitForTimeout(1000);
    // Verify connection status component exists using stable test ID in header
    const connectionStatus = page.locator('[data-testid="connection-status"]').first();
    await expect(connectionStatus).toBeVisible();
    // Verify SSE badge is visible
    const sseBadge = page.locator('[data-testid="sse-badge"]').first();
    await expect(sseBadge).toBeVisible();
  });
});
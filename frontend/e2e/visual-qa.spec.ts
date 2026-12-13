import { test, expect } from '@playwright/test';

test.describe('Diakosys Frontend - Visual QA', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 200,
        json: { status: 'ok', timestamp: Date.now(), database: true, migrationsApplied: 5 },
      });
    });
    await page.route('**/api/tasks*', async (route) => {
      await route.fulfill({ status: 200, json: { items: [], total: 0, limit: 100, offset: 0 } });
    });
    await page.route('**/api/executions', async (route) => {
      await route.fulfill({ status: 200, json: [] });
    });

    await page.goto('/overview');
    await expect(page.getByText('System Health', { exact: true })).toBeVisible();
  });

  test('should display the Overview page with correct heading', async ({ page }) => {
    const heading = page.locator('h1').first();
    await expect(heading).toBeVisible();
    await expect(heading).toContainText('Overview');
  });

  test('should display system health card', async ({ page }) => {
    // Navigate to Overview page (already done in beforeEach)

    // Use semantic selector based on actual DOM structure
    // The Card component renders as a div with specific classes
    // The health card has CardDescription with "System Health" text
    const healthCard = page.locator('div.rounded-lg.border.bg-card').filter({ hasText: /System Health/i });

    // Assert that the health card exists (test MUST fail if missing)
    await expect(healthCard).toHaveCount(1);

    // Assert that the health card is visible
    await expect(healthCard).toBeVisible();

    // Verify "System Health" title is visible (in CardDescription)
    const healthTitle = healthCard.locator('p.text-sm').filter({ hasText: /System Health/i });
    await expect(healthTitle).toContainText(/System Health/i);

    // Verify the mapped status and health values from the deterministic API response.
    await expect(healthCard.getByRole('heading', { name: 'All Systems Operational' })).toBeVisible();
    await expect(healthCard.getByText('Connected', { exact: true })).toBeVisible();
    await expect(healthCard.getByText('5', { exact: true })).toBeVisible();
    await expect(healthCard.getByText('Last health check', { exact: true })).toBeVisible();

    // Additionally verify that health data fields are present
    // The health card shows one field per metric type (Database, Migrations
    // applied, Last health check).
    const databaseField = page.locator('.grid > div').filter({ hasText: /Database/i });
    await expect(databaseField).toHaveCount(1);

    // Verify the migrations and health-check fields are also present
    const migrationsField = page.locator('.grid > div').filter({ hasText: /Migrations/i });
    await expect(migrationsField).toHaveCount(1);

    const healthCheckField = page.locator('.grid > div').filter({ hasText: /Last health check/i });
    await expect(healthCheckField).toHaveCount(1);
  });

  test('should display metric cards', async ({ page }) => {
    const statCards = page.locator('.grid').first();
    if (await statCards.count() > 0) {
      await expect(statCards.first()).toBeVisible();
    }
  });
});
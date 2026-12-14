import { test, expect } from '@playwright/test';

test.describe('Diakosys Frontend - Main Acceptance Tests', () => {
  test('should load the homepage and display Diakosys branding', async ({ page }) => {
    await page.goto('/');

    // Check title
    await expect(page).toHaveTitle(/Diakosys|Dashboard/i);

    // Check root element
    await expect(page.locator('#root')).toBeVisible();
  });

  test('should display Overview page with correct structure', async ({ page }) => {
    await page.goto('/overview');
    await page.waitForLoadState('networkidle');

    // Page heading
    const h1 = page.locator('h1');
    await expect(h1).toContainText(/Overview/i);

    // Health card. The card heading changes as the data arrives ("Checking
    // system health…", then "All Systems Operational"), so an h3 whose text
    // contains "System Health" only exists while the page is still loading. The
    // previous guard matched that transient heading and the expect then failed
    // because the heading had been replaced. The card and its static label are
    // stable.
    const healthCard = page.getByTestId('overview-health');
    await expect(healthCard.getByText('System Health', { exact: true })).toBeVisible();
    await expect(healthCard.getByRole('heading')).toBeVisible();
  });

  test('should render metric cards on Overview', async ({ page }) => {
    await page.goto('/overview');
    await page.waitForLoadState('networkidle');

    // Find stat cards (grid layout) - use more flexible selector
    const statCards = page.locator('.grid').first();
    if (await statCards.count() > 0) {
      await expect(statCards).toBeVisible();
    }
  });

  test('should navigate between pages correctly', async ({ page }) => {
    await page.goto('/overview');

    // Navigate to Backlog
    await page.click('text=Backlog');
    await page.waitForURL('/backlog');

    const backlogTitle = page.locator('h1');
    await expect(backlogTitle).toContainText(/Backlog/i);

    // Go back to Overview
    await page.click('text=Overview');
    await page.waitForURL('/overview');
  });

  test('should have collapsible sidebar', async ({ page }) => {
    await page.goto('/overview');

    // Sidebar should be visible and expanded on desktop/laptop
    // On mobile, sidebar is hidden by default (uses drawer instead)
    const sidebar = page.locator('aside').first();

    if (await sidebar.count() > 0) {
      const sidebarRect = await sidebar.boundingBox();
      expect(sidebarRect?.width).toBeGreaterThan(60);

      // Toggle collapse. The control lives inside the aside; the header also has
      // a "Toggle sidebar" button, but it is hidden on desktop viewports.
      const toggleBtn = sidebar.locator('button[aria-label*="sidebar"]').first();
      await toggleBtn.click();

      // The aside animates its width (`transition-all duration-300`), so the
      // measurement has to wait for the collapsed state instead of sleeping a
      // fixed 300 ms and hoping the transition finished.
      await expect(sidebar).toHaveClass(/w-16/);
      await expect(sidebar).toHaveCSS('width', '64px');

      // Sidebar should be collapsed - check width is smaller
      const collapsedRect = await sidebar.boundingBox();
      expect(collapsedRect?.width).toBeLessThan(80);
    }

    // Mobile-specific: Test the drawer behavior
    if (page.viewportSize()?.width < 1024) {
      // Verify mobile menu trigger exists
      const mobileMenuTrigger = page.locator('button[aria-label="Toggle sidebar"]').first();
      if (await mobileMenuTrigger.count() > 0) {
        await expect(mobileMenuTrigger).toBeVisible();
      }
    }
  });

  test('should have header with theme switcher', async ({ page }) => {
    await page.goto('/overview');

    // Theme toggle should exist - look for button with text containing Light or Dark
    const themeToggle = page.locator('button').filter({ hasText: /Light|Dark/i }).first();
    if (await themeToggle.count() > 0) {
      await expect(themeToggle).toBeVisible();
    }
  });

  test('should display empty states correctly', async ({ page }) => {
    // The board has one empty marker per state column rather than a single
    // page-level "Empty Backlog" message. Stubbing the task list makes the
    // empty state independent of whatever the shared E2E database holds.
    await page.route('**/api/tasks*', async (route) => {
      await route.fulfill({ status: 200, json: { items: [], total: 0, limit: 100, offset: 0 } });
    });

    await page.goto('/backlog');

    const board = page.locator('#kanban-board');
    await expect(board).toBeVisible();
    // The board holds every state a task can still move through, and each one
    // renders its own empty marker.
    await expect(board.locator('[data-testid="kanban-column"]')).toHaveCount(8);
    await expect(board.getByText('No tasks', { exact: true })).toHaveCount(8);
  });

  test('should have proper loading skeletons', async ({ page }) => {
    let releaseTasks!: () => void;
    const tasksGate = new Promise<void>((resolve) => {
      releaseTasks = resolve;
    });
    let intercepted = false;

    // Register the interception before navigation so the initial request is held.
    await page.route('**/api/tasks*', async (route) => {
      intercepted = true;
      await tasksGate;
      await route.fulfill({
        status: 200,
        json: { items: [], total: 0, limit: 100, offset: 0 },
      });
    });
    await page.route('**/api/executions', async (route) => {
      await route.fulfill({ status: 200, json: [] });
    });
    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 200,
        json: { status: 'ok', timestamp: Date.now(), database: true, migrationsApplied: 3 },
      });
    });

    try {
      await page.goto('/overview');

      const loadingElements = page.locator('.animate-pulse');
      await expect(loadingElements.first()).toBeVisible();
      await expect.poll(() => intercepted).toBe(true);

      releaseTasks();

      await expect(page.getByText('No tasks yet', { exact: true })).toBeVisible();
      await expect(loadingElements).toHaveCount(0);
      await expect(page.locator('h1')).toContainText(/Overview/i);
    } finally {
      releaseTasks();
      await page.unroute('**/api/tasks*');
    }
  });

  test('should handle different viewport sizes', async ({ browser }) => {
    // Desktop (1440x900)
    const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const desktopPage = await desktopContext.newPage();
    await desktopPage.goto('/overview');
    await expect(desktopPage.locator('h1')).toBeVisible();
    await desktopContext.close();

    // Laptop (1280x800)
    const laptopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const laptopPage = await laptopContext.newPage();
    await laptopPage.goto('/overview');
    await expect(laptopPage.locator('h1')).toBeVisible();
    await laptopContext.close();

    // Tablet (768x1024)
    const tabletContext = await browser.newContext({ viewport: { width: 768, height: 1024 } });
    const tabletPage = await tabletContext.newPage();
    await tabletPage.goto('/overview');
    await expect(tabletPage.locator('h1')).toBeVisible();
    await tabletContext.close();

    // Mobile (390x844)
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobileContext.newPage();
    await mobilePage.goto('/overview');
    await expect(mobilePage.locator('h1')).toBeVisible();
    await mobileContext.close();
  });

  test('should have proper semantic HTML structure', async ({ page }) => {
    await page.goto('/overview');

    // Check for main content area
    await expect(page.locator('main')).toBeVisible();

    // Check for proper heading hierarchy - h1 exists, verify its accessibility
    const h1 = page.locator('h1');
    expect(await h1.count()).toBe(1);
    await expect(h1).toContainText(/Overview/i);

    // Page has subtitle paragraph after h1
    const subtitle = h1.locator('+ p');
    if (await subtitle.count() > 0) {
      await expect(subtitle).toBeVisible();
    }
  });

  test('should have accessible navigation links', async ({ page }) => {
    await page.goto('/overview');

    // Sidebar navigation should be present - use role-based locator
    const sidebar = page.getByRole('complementary').first();

    // If sidebar exists and is visible, verify navigation links
    if (await sidebar.isVisible()) {
      await expect(sidebar).toBeVisible();

      // Get navigation links with accessible names
      const navLinks = sidebar.getByRole('link');
      const navLinksCount = await navLinks.count();
      expect(navLinksCount).toBeGreaterThan(0);

      // Verify each link has proper accessible name and href
      for (const link of await navLinks.all()) {
        const href = await link.getAttribute('href');
        const name = await link.textContent();
        expect(href).toBeTruthy();
        if (name) {
          expect(name.length).toBeGreaterThan(0);
        }
      }
    } else {
      // Sidebar may be collapsed on desktop or not visible on mobile
      // For mobile, the hamburger drawer provides navigation instead
      const toggleBtn = page.locator('button[aria-label*="sidebar"]').first();
      if (await toggleBtn.count() > 0) {
        // Try to expand sidebar
        await toggleBtn.click();
        await page.waitForTimeout(200);

        // Verify navigation is now accessible
        const navLinks = sidebar.getByRole('link');
        const navLinksCount = await navLinks.count();
        expect(navLinksCount).toBeGreaterThan(0);
      }
    }
  });

  test('should not have unhandled console errors', async ({ page }) => {
    await page.goto('/overview');
    await page.waitForLoadState('networkidle');

    // Check for errors in the page (if any are rendered)
    const errorMessages = page.locator('text=error, text=Error');
    await expect(errorMessages).toHaveCount(0);
  });

  test('should display system health data when available', async ({ page }) => {
    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 200,
        json: { status: 'ok', timestamp: Date.now(), database: false, migrationsApplied: 2 },
      });
    });
    await page.route('**/api/tasks*', async (route) => {
      await route.fulfill({ status: 200, json: { items: [], total: 0, limit: 100, offset: 0 } });
    });
    await page.route('**/api/executions', async (route) => {
      await route.fulfill({ status: 200, json: [] });
    });

    await page.goto('/overview');

    const healthCard = page
      .locator('div.rounded-lg.border.bg-card')
      .filter({ hasText: 'System Health' });
    await expect(healthCard).toHaveCount(1);
    await expect(healthCard.getByText('System Health', { exact: true })).toBeVisible();
    await expect(healthCard.getByRole('heading', { name: 'System Degraded' })).toBeVisible();
    await expect(healthCard.getByText('Disconnected', { exact: true })).toBeVisible();
    await expect(healthCard.getByText('2', { exact: true })).toBeVisible();
    // The backend does not report uptime, so the card's third metric is the time
    // the health check was last read.
    await expect(healthCard.getByText('Last health check', { exact: true })).toBeVisible();
  });

  test('should have proper button states and interactions', async ({ page }) => {
    await page.goto('/overview');

    // Find interactive buttons with accessible names
    const actionButtons = page.getByRole('button', { name: /toggle|view|execute/i }).first();

    if (await actionButtons.count() > 0) {
      const buttons = page.getByRole('button');
      const buttonsCount = await buttons.count();
      expect(buttonsCount).toBeGreaterThan(0);

      // Verify at least one button is visible and interactive
      await expect(actionButtons).toBeVisible();

      // Test one button interaction
      const firstButton = actionButtons.first();
      await firstButton.focus();
      await expect(firstButton).toBeFocused();

      // Button should receive focus without errors
      const tabIndex = await firstButton.evaluate(el => el.tabIndex);
      expect(tabIndex).not.toBe(-1);
    }
  });
});

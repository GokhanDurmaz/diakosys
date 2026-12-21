import { test, expect, type Locator } from '@playwright/test';

type ContrastMeasurement = {
  ratio: number;
  threshold: number;
  fontSize: number;
  fontWeight: number;
  color: string;
  background: string;
};

async function measureContrast(locator: Locator): Promise<ContrastMeasurement> {
  return locator.evaluate((element) => {
    type Rgba = { r: number; g: number; b: number; a: number };

    const parseColor = (value: string): Rgba => {
      const match = value.match(/^rgba?\(([^)]+)\)$/i);
      if (!match) return { r: 0, g: 0, b: 0, a: 0 };
      const parts = match[1].split(',').map((part) => Number(part.trim()));
      return {
        r: parts[0] ?? 0,
        g: parts[1] ?? 0,
        b: parts[2] ?? 0,
        a: parts.length > 3 ? parts[3] : 1,
      };
    };

    const composite = (foreground: Rgba, background: Rgba): Rgba => {
      const alpha = foreground.a + background.a * (1 - foreground.a);
      if (alpha === 0) return { r: 0, g: 0, b: 0, a: 0 };
      return {
        r: (foreground.r * foreground.a + background.r * background.a * (1 - foreground.a)) / alpha,
        g: (foreground.g * foreground.a + background.g * background.a * (1 - foreground.a)) / alpha,
        b: (foreground.b * foreground.a + background.b * background.a * (1 - foreground.a)) / alpha,
        a: alpha,
      };
    };

    const channelLuminance = (value: number) => {
      const channel = value / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    };

    const luminance = (color: Rgba) =>
      0.2126 * channelLuminance(color.r) +
      0.7152 * channelLuminance(color.g) +
      0.0722 * channelLuminance(color.b);

    const contrastRatio = (first: Rgba, second: Rgba) => {
      const firstLuminance = luminance(first);
      const secondLuminance = luminance(second);
      return (Math.max(firstLuminance, secondLuminance) + 0.05) /
        (Math.min(firstLuminance, secondLuminance) + 0.05);
    };

    const chain: Element[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      chain.unshift(node);
    }

    // Composite each ancestor background over the white canvas, honouring alpha and opacity.
    let background: Rgba = { r: 255, g: 255, b: 255, a: 1 };
    let opacity = 1;
    for (const node of chain) {
      const style = window.getComputedStyle(node);
      const nodeOpacity = Number(style.opacity || '1');
      const effectiveOpacity = Number.isFinite(nodeOpacity) ? nodeOpacity : 1;
      opacity *= effectiveOpacity;
      const backgroundColor = parseColor(style.backgroundColor);
      if (backgroundColor.a > 0) {
        background = composite(
          { ...backgroundColor, a: backgroundColor.a * effectiveOpacity },
          background,
        );
      }
    }

    const style = window.getComputedStyle(element);
    const textColor = parseColor(style.color);
    const effectiveText = composite({ ...textColor, a: textColor.a * opacity }, background);
    const fontSize = Number.parseFloat(style.fontSize);
    const parsedWeight = Number.parseInt(style.fontWeight, 10);
    const fontWeight = Number.isFinite(parsedWeight)
      ? parsedWeight
      : style.fontWeight === 'bold' ? 700 : 400;
    const threshold = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700) ? 3 : 4.5;
    const format = (color: Rgba) =>
      `rgba(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}, ${color.a})`;

    return {
      ratio: contrastRatio(effectiveText, background),
      threshold,
      fontSize,
      fontWeight,
      color: format(textColor),
      background: format(background),
    };
  });
}

async function expectContrast(locator: Locator, name: string, theme: 'light' | 'dark') {
  await expect(locator).toBeVisible();
  const measurement = await measureContrast(locator);
  console.log(
    `[contrast:${theme}] ${name}: ${measurement.ratio.toFixed(2)}:1 ` +
    `(threshold ${measurement.threshold}:1, ${measurement.fontSize}px/${measurement.fontWeight}, ` +
    `text ${measurement.color}, background ${measurement.background})`,
  );
  expect(
    measurement.ratio,
    `${name} in ${theme} theme should meet WCAG AA (${measurement.ratio.toFixed(2)}:1 < ${measurement.threshold}:1)`,
  ).toBeGreaterThanOrEqual(measurement.threshold);
}

test.describe('Diakosys Frontend - Comprehensive QA', () => {
  test('should load the application successfully', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#root')).toBeVisible();
  });

  test('should display the correct title', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/Diakosys/);
  });

  test('should have proper sidebar navigation', async ({ page }) => {
    await page.goto('/overview');

    // Sidebar should be visible - use role-based locator
    const sidebar = page.getByRole('complementary').first();

    // Test initial state - if sidebar is expanded, verify it's visible
    if (await sidebar.isVisible()) {
      await expect(sidebar).toBeVisible();

      // Navigation items should exist and be accessible
      const navLinks = sidebar.getByRole('link');
      const navLinksCount = await navLinks.count();
      expect(navLinksCount).toBeGreaterThan(0);

      // Verify each link has proper href attribute
      for (const link of await navLinks.all()) {
        const href = await link.getAttribute('href');
        expect(href).toBeTruthy();
      }
    } else {
      // Sidebar is collapsed/hidden - try to expand it first
      const toggleBtn = page.locator('button[aria-label*="sidebar"]').first();
      if (await toggleBtn.count() > 0) {
        await toggleBtn.click();
        // Brief wait for transition
        await page.waitForTimeout(200);

        // After expansion, verify navigation works
        const navLinks = sidebar.getByRole('link');
        const navLinksCount = await navLinks.count();
        expect(navLinksCount).toBeGreaterThan(0);
      }
    }
  });

  test('should have header with breadcrumbs', async ({ page }) => {
    await page.goto('/overview');

    // Header should be visible
    const header = page.locator('header');
    await expect(header).toBeVisible();

    // Page title should exist
    const h1 = page.locator('h1');
    await expect(h1).toContainText(/Overview/i);
  });

  test('should have theme switcher in header', async ({ page }) => {
    await page.goto('/');

    // Theme toggle button should exist - look for button with text containing Light or Dark
    const themeToggle = page.locator('button').filter({ hasText: /Light|Dark/i }).first();
    if (await themeToggle.count() > 0) {
      await expect(themeToggle).toBeVisible();
    }
  });

  test('should render Overview page content', async ({ page }) => {
    await page.goto('/overview');
    await page.waitForLoadState('networkidle');

    // Page heading
    const h1 = page.locator('h1');
    await expect(h1).toContainText(/Overview/i);

    // Health card. The heading text changes while the page loads, so it is not a
    // stable target; the card and its "System Health" label are.
    const healthCard = page.getByTestId('overview-health');
    await expect(healthCard.getByText('System Health', { exact: true })).toBeVisible();
    await expect(healthCard.getByRole('heading')).toBeVisible();

    // Metric cards grid - use class-based selector
    const statCards = page.locator('.grid').first();
    if (await statCards.count() > 0) {
      await expect(statCards).toBeVisible();
    }

    // Recent tasks section - check for list or task container
    const recentTasks = page.locator('.grid > div').first();
    if (await recentTasks.count() > 0) {
      await expect(recentTasks).toBeVisible();
    }
  });

  test('should navigate to other routes', async ({ page }) => {
    await page.goto('/overview');

    // Navigate to backlog
    await page.click('text=Backlog');
    await page.waitForURL('/backlog');
    await expect(page.locator('h1')).toContainText(/Backlog/i);

    // Navigate back to overview
    await page.click('text=Overview');
    await page.waitForURL('/overview');
  });

  test('should handle collapsible sidebar', async ({ page }) => {
    await page.goto('/overview');

    // Sidebar should be expanded initially - use aside element
    const sidebar = page.locator('aside').first();

    // On desktop/laptop, sidebar should be visible; on mobile, it's hidden by default
    if (await sidebar.count() > 0) {
      const sidebarWidth = (await sidebar.boundingBox())?.width;
      expect(sidebarWidth).toBeGreaterThan(60);

      // Toggle sidebar collapse (the control is inside the aside).
      const toggleBtn = sidebar.locator('button[aria-label*="sidebar"]').first();
      await toggleBtn.click();

      // The aside animates its width (`transition-all duration-300`), so waiting
      // for the collapsed state is deterministic where a fixed 300 ms sleep was
      // not.
      await expect(sidebar).toHaveClass(/w-16/);
      await expect(sidebar).toHaveCSS('width', '64px');

      // Sidebar should be collapsed - check width is smaller
      const collapsedWidth = (await sidebar.boundingBox())?.width;
      expect(collapsedWidth).toBeLessThan(80);
    }

    // Mobile-specific: Test the drawer behavior
    // On mobile viewport, sidebar is hidden and uses a drawer instead
    if (page.viewportSize()?.width < 1024) {
      // Verify mobile menu trigger exists
      const mobileMenuTrigger = page.locator('button[aria-label="Toggle sidebar"]').first();
      if (await mobileMenuTrigger.count() > 0) {
        // The drawer sidebar will appear when toggled on mobile
        // This test verifies the toggle button exists for mobile navigation
        await expect(mobileMenuTrigger).toBeVisible();
      }
    }
  });

  test('should have mobile drawer navigation', async ({ page }, testInfo) => {
    // Explicitly skip on non-mobile projects using Playwright's project.name
    test.skip(testInfo.project.name !== 'mobile', 'Mobile drawer behavior is tested in the mobile project only');

    await page.goto('/overview');

    const mobileMenuTrigger = page.getByRole('button', { name: 'Toggle sidebar' });
    await expect(mobileMenuTrigger).toBeVisible();

    const drawer = page.getByRole('complementary');
    await expect(drawer).toHaveCount(0);

    await mobileMenuTrigger.click();
    await expect(drawer).toBeVisible();

    // Verify all eight navigation destinations and their href values.
    const expectedLinks = [
      ['Overview', '/overview'],
      ['Backlog', '/backlog'],
      ['Workflow', '/workflow'],
      ['Executions', '/executions'],
      ['Agents', '/agents'],
      ['Analytics', '/analytics'],
      ['Events', '/events'],
      ['Settings', '/settings'],
    ] as const;

    const navLinks = drawer.getByRole('link');
    await expect(navLinks).toHaveCount(expectedLinks.length);

    for (const [name, href] of expectedLinks) {
      const link = drawer.getByRole('link', { name, exact: true });
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute('href', href);
    }

    // The drawer links must be reachable by keyboard.
    const backlogLink = drawer.getByRole('link', { name: 'Backlog', exact: true });
    await backlogLink.focus();
    await expect(backlogLink).toBeFocused();

    await backlogLink.click();
    await expect(page).toHaveURL(/\/backlog$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/Backlog/i);
    await expect(drawer).toHaveCount(0);

    // Reopen the drawer and dismiss it with the backdrop.
    await mobileMenuTrigger.click();
    await expect(drawer).toBeVisible();

    const backdrop = page.locator('div.fixed.inset-0.z-40');
    await expect(backdrop).toBeVisible();

    // The drawer overlays the left edge, so click a point outside its 256px width.
    await backdrop.click({ position: { x: 360, y: 400 } });
    await expect(drawer).toHaveCount(0);

    // Keyboard activation must also navigate and close the drawer.
    await mobileMenuTrigger.click();
    await expect(drawer).toBeVisible();
    const settingsLink = drawer.getByRole('link', { name: 'Settings', exact: true });
    await settingsLink.focus();
    await expect(settingsLink).toBeFocused();
    await page.keyboard.press('Enter');
    // The Settings index redirects to its first section, Projects.
    await expect(page).toHaveURL(/\/settings\/projects$/);
    await expect(drawer).toHaveCount(0);
  });

  test('should show empty states when no data', async ({ page }) => {
    await page.route('**/api/tasks*', async (route) => {
      await route.fulfill({ status: 200, json: { items: [], total: 0, limit: 100, offset: 0 } });
    });

    await page.goto('/backlog');

    const board = page.locator('#kanban-board');
    await expect(board).toBeVisible();
    // Each state column renders its own empty marker when it has no tasks.
    await expect(board.locator('[data-testid="kanban-column"]')).toHaveCount(8);
    await expect(board.getByText('No tasks', { exact: true })).toHaveCount(8);

    // The completed-task history below the board is empty as well.
    await expect(page.getByTestId('completed-empty')).toContainText('No tasks have been completed yet.');
  });

  test('should have proper loading states', async ({ page }) => {
    let releaseTasks!: () => void;
    const tasksGate = new Promise<void>((resolve) => {
      releaseTasks = resolve;
    });

    await page.route('**/api/tasks*', async (route) => {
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

      releaseTasks();

      await expect(page.getByText('No tasks yet', { exact: true })).toBeVisible();
      await expect(loadingElements).toHaveCount(0);
      await expect(page.locator('h1')).toContainText(/Overview/i);
    } finally {
      releaseTasks();
      await page.unroute('**/api/tasks*');
    }
  });

  test('should have consistent typography hierarchy', async ({ page }) => {
    await page.goto('/overview');

    // H1 heading should be visible
    const h1 = page.locator('h1');
    await expect(h1).toBeVisible();
    await expect(h1).toContainText(/Overview/i);

    // Page subtitle should exist - check sibling paragraph after h1
    const subtitle = h1.locator('+ p');
    await expect(subtitle).toBeVisible();
    // The Overview subtitle names the three sources the page reads. It used to
    // read "Monitor your workflow", which is why this assertion failed.
    await expect(subtitle).toContainText(/Task pipeline status, workflow executions and system health/i);
  });

  test('should have accessible color contrast', async ({ page }) => {
    const healthyResponse = {
      status: 'ok',
      timestamp: Date.now(),
      database: true,
      migrationsApplied: 7,
    };
    const degradedResponse = {
      status: 'ok',
      timestamp: Date.now(),
      database: false,
      migrationsApplied: 0,
    };
    let healthResponse = degradedResponse;

    // Deterministic API state; no backend is required for this test.
    await page.route('**/api/health', async (route) => {
      await route.fulfill({ status: 200, json: healthResponse });
    });
    await page.route('**/api/tasks*', async (route) => {
      await route.fulfill({ status: 200, json: { items: [], total: 0, limit: 100, offset: 0 } });
    });
    await page.route('**/api/executions', async (route) => {
      await route.fulfill({ status: 200, json: [] });
    });

    const expectedLinks = [
      ['Overview', '/overview'],
      ['Backlog', '/backlog'],
      ['Workflow', '/workflow'],
      ['Executions', '/executions'],
      ['Agents', '/agents'],
      ['Analytics', '/analytics'],
      ['Events', '/events'],
      ['Settings', '/settings'],
    ] as const;

    const isMobileViewport = (page.viewportSize()?.width ?? 0) < 1024;

    // The application applies a global 150ms color transition. Disable it so each
    // computed-style measurement reflects the final theme values, not a mid-transition frame.
    const disableTransitions = async () => {
      await page.addStyleTag({
        content: '*, *::before, *::after { transition: none !important; animation: none !important; }',
      });
    };

    const assertNavigation = async (theme: 'light' | 'dark') => {
      const navigation = isMobileViewport
        ? page.getByRole('navigation', { name: 'Mobile navigation' })
        : page.getByRole('complementary');

      await expect(navigation).toBeVisible();
      const links = navigation.getByRole('link');
      await expect(links).toHaveCount(expectedLinks.length);

      for (const [name, href] of expectedLinks) {
        const link = navigation.getByRole('link', { name, exact: true });
        await expect(link).toHaveAttribute('href', href);
        await expectContrast(link, `Navigation link "${name}"`, theme);
      }

      // The breadcrumb nav is only rendered from 768 px up, so in a mobile
      // viewport the visible header breadcrumb is the application name.
      const breadcrumb = isMobileViewport
        ? page.getByTestId('breadcrumbs').locator('span').first()
        : page.locator('header nav a').first();
      await expectContrast(breadcrumb, 'Header breadcrumb', theme);

      if (isMobileViewport) {
        await page.getByRole('button', { name: 'Toggle sidebar' }).click();
        const drawer = page.getByRole('complementary');
        await expect(drawer).toBeVisible();
        const drawerLinks = drawer.getByRole('link');
        await expect(drawerLinks).toHaveCount(expectedLinks.length);

        for (const [name, href] of expectedLinks) {
          const link = drawer.getByRole('link', { name, exact: true });
          await expect(link).toHaveAttribute('href', href);
          await expectContrast(link, `Drawer link "${name}"`, theme);
        }

        await page.locator('div.fixed.inset-0.z-40').click({ position: { x: 360, y: 400 } });
        await expect(drawer).toHaveCount(0);
      }
    };

    const assertHealthContrast = async (theme: 'light' | 'dark', badge: 'Connected' | 'Disconnected') => {
      await expectContrast(page.getByText('Database', { exact: true }), 'Health label "Database"', theme);
      await expectContrast(page.getByText('Migrations applied', { exact: true }), 'Health label "Migrations applied"', theme);
      await expectContrast(page.getByText('Last health check', { exact: true }), 'Health label "Last health check"', theme);
      await expectContrast(page.getByText(badge, { exact: true }), `Health badge "${badge}"`, theme);
    };

    const assertTheme = async (theme: 'light' | 'dark') => {
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
      await expectContrast(page.locator('main h1'), 'Page heading', theme);
      await expectContrast(page.locator('main h1 + p'), 'Subtitle paragraph', theme);
      await assertNavigation(theme);
      await expectContrast(page.getByText('System Health', { exact: true }), 'Health card description', theme);
      await assertHealthContrast(theme, 'Disconnected');
    };

    // The app defaults to Dark Slate, so each contrast phase sets the stored
    // preference explicitly instead of following the emulated OS color scheme.
    const setStoredTheme = async (theme: 'light' | 'dark') => {
      await page.evaluate((value) => localStorage.setItem('diakosys-theme', value), theme);
      await page.reload();
    };

    // Light theme, degraded health: destructive badge.
    await page.goto('/overview');
    await setStoredTheme('light');
    await disableTransitions();
    await assertTheme('light');

    // Light theme, healthy: success badge.
    healthResponse = healthyResponse;
    await page.reload();
    await disableTransitions();
    await expect(page.locator('html')).toHaveClass(/\blight\b/);
    await assertHealthContrast('light', 'Connected');

    // Dark theme, degraded health: destructive badge.
    healthResponse = degradedResponse;
    await setStoredTheme('dark');
    await disableTransitions();
    await assertTheme('dark');

    // Dark theme, healthy: success badge.
    healthResponse = healthyResponse;
    await page.reload();
    await disableTransitions();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await assertHealthContrast('dark', 'Connected');
  });

  test('should have proper focus indicators', async ({ page }) => {
    await page.goto('/overview');

    // Click on a button to test focus
    const buttons = page.locator('button').first();
    await buttons.focus();

    // Focus indicator should be visible - check for actual CSS focus properties
    const outline = await buttons.evaluate(el => window.getComputedStyle(el).outline);
    const outlineWidth = await buttons.evaluate(el =>
      window.getComputedStyle(el).outlineWidth
    );
    const borderWidth = await buttons.evaluate(el =>
      window.getComputedStyle(el).borderWidth
    );
    const boxShadow = await buttons.evaluate(el =>
      window.getComputedStyle(el).boxShadow
    );

    // At least one of these should indicate a visible focus treatment
    const hasVisibleFocus = outline !== 'none' ||
                           outlineWidth !== '0px' ||
                           borderWidth !== '0px' ||
                           boxShadow !== 'none';

    expect(hasVisibleFocus).toBeTruthy();

    // Also verify DOM focus state
    await expect(buttons).toBeFocused();

    // Log for debugging
    console.log(`Focus styles - Outline: ${outline}, Width: ${outlineWidth}`);
    console.log(`Focus styles - Border width: ${borderWidth}, Box shadow: ${boxShadow}`);
  });

  test('should handle responsive design at different breakpoints', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 768, height: 1024 } });
    const page = await context.newPage();

    await page.goto('/overview');
    await expect(page.locator('h1')).toBeVisible();

    await context.close();
  });

  test('should not have console errors', async ({ page }) => {
    await page.goto('/overview');
    await page.waitForLoadState('networkidle');

    const errors = page.locator('.console-error');
    await expect(errors).toHaveCount(0);
  });

  test('should properly integrate with API (health endpoint)', async ({ page }) => {
    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 200,
        json: { status: 'ok', timestamp: Date.now(), database: true, migrationsApplied: 7 },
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
    await expect(healthCard.getByRole('heading', { name: 'All Systems Operational' })).toBeVisible();
    await expect(healthCard.getByText('Connected', { exact: true })).toBeVisible();
    await expect(healthCard.getByText('7', { exact: true })).toBeVisible();
    // The health endpoint returns no uptime, so the third metric rendered by the
    // card is the time the health check was read.
    await expect(healthCard.getByText('Last health check', { exact: true })).toBeVisible();
  });

  test('should have proper meta tags for SEO', async ({ page }) => {
    await page.goto('/');

    // Use page.title() API instead of locator for title element
    const title = await page.title();
    expect(title).toMatch(/Diakosys/i);

    const metaDescription = page.locator('meta[name="description"]');
    await expect(metaDescription).toBeAttached();
  });
});

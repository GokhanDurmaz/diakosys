import { test, expect, type Page } from '@playwright/test';

/**
 * Settings regression suite.
 *
 * Settings owns exactly one persisted application-wide preference — the theme —
 * so this suite needs no fixture API: every assertion is about rendered state and
 * `localStorage["diakosys-theme"]`. The theme control reads and writes through the
 * existing `ThemeProvider`, which is the only place Diakosys persists a preference.
 */

const THEME_STORAGE_KEY = 'diakosys-theme';

/** Open `/settings` with a known stored preference, so a leaked value from an
 *  earlier test cannot change what the provider resolves on mount. */
async function openSettingsWithTheme(page: Page, theme: string): Promise<void> {
  await page.goto('/settings');
  await page.evaluate(
    ([key, value]) => localStorage.setItem(key, value),
    [THEME_STORAGE_KEY, theme],
  );
  await page.reload();
  await expect(page.getByTestId('settings-page')).toBeVisible();
}

async function storedTheme(page: Page): Promise<string | null> {
  return page.evaluate((key) => localStorage.getItem(key), THEME_STORAGE_KEY);
}

test.describe('Settings page', () => {
  test('offers only preferences Diakosys actually persists', async ({ page }) => {
    await openSettingsWithTheme(page, 'system');

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Settings');

    const group = page.getByTestId('settings-theme-group');
    await expect(group).toBeVisible();
    await expect(group).toHaveAttribute('role', 'radiogroup');
    await expect(group.getByRole('radio')).toHaveCount(3);
    await expect(group.getByRole('radio', { name: 'System' })).toBeVisible();
    await expect(group.getByRole('radio', { name: 'Light' })).toBeVisible();
    await expect(group.getByRole('radio', { name: 'Dark' })).toBeVisible();

    // No control may exist that cannot change persisted state: the page renders
    // no text input, checkbox, select or textarea, and its only buttons are the
    // three theme options (which carry role="radio", so they are not counted as
    // generic buttons above).
    const settings = page.getByTestId('settings-page');
    await expect(settings.locator('input, select, textarea')).toHaveCount(0);
    await expect(settings.getByRole('textbox')).toHaveCount(0);
    await expect(settings.getByRole('checkbox')).toHaveCount(0);
    await expect(settings.getByRole('combobox')).toHaveCount(0);
    await expect(settings.locator('button')).toHaveCount(3);

    // Placeholder copy from the previous page must be gone, and no credentials or
    // dedicated-page management surface may appear here.
    for (const label of [
      'API URL',
      'Polling Interval',
      'Font Size',
      'Check for Updates',
      'Notifications',
      'Version',
      'License',
      'Credentials',
      'Secrets',
    ]) {
      await expect(settings.getByText(label)).toHaveCount(0);
    }
  });

  test('keeps dedicated pages reachable only through the single navigation entry', async ({ page }) => {
    await openSettingsWithTheme(page, 'system');

    // The page itself introduces no links, so it cannot duplicate a dedicated page.
    await expect(page.getByTestId('settings-page').getByRole('link')).toHaveCount(0);

    // Exactly one navigation entry points at Settings, in every viewport.
    await expect(page.locator('a[href="/settings"]')).toHaveCount(1);
  });

  test('a theme choice applies immediately and survives a reload', async ({ page }) => {
    await openSettingsWithTheme(page, 'system');
    await expect(page.getByTestId('settings-theme-option-light')).toHaveAttribute('aria-checked', 'false');

    await page.getByTestId('settings-theme-option-light').click();

    await expect(page.locator('html')).toHaveClass(/\blight\b/);
    await expect(page.getByTestId('settings-theme-option-light')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('settings-theme-resolved')).toContainText('light');
    expect(await storedTheme(page)).toBe('light');

    await page.reload();
    await expect(page.locator('html')).toHaveClass(/\blight\b/);
    await expect(page.getByTestId('settings-theme-option-light')).toHaveAttribute('aria-checked', 'true');

    await page.getByTestId('settings-theme-option-dark').click();

    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    expect(await storedTheme(page)).toBe('dark');

    await page.reload();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await expect(page.getByTestId('settings-theme-option-dark')).toHaveAttribute('aria-checked', 'true');
  });

  test('System follows the operating system appearance', async ({ page }) => {
    await openSettingsWithTheme(page, 'system');
    await expect(page.getByTestId('settings-theme-option-system')).toHaveAttribute('aria-checked', 'true');

    // The stored preference stays "system" throughout; only the emulated operating
    // system appearance changes, so the assertions isolate the resolution itself.
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.reload();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await expect(page.getByTestId('settings-theme-resolved')).toContainText('dark');

    await page.emulateMedia({ colorScheme: 'light' });
    await page.reload();
    await expect(page.locator('html')).toHaveClass(/\blight\b/);
    await expect(page.getByTestId('settings-theme-resolved')).toContainText('light');
  });

  test('the theme group is keyboard operable', async ({ page }) => {
    await openSettingsWithTheme(page, 'dark');

    const group = page.getByTestId('settings-theme-group');

    // Roving tabindex: exactly one option is in the tab order.
    await expect(group.locator('[tabindex="0"]')).toHaveCount(1);
    await expect(group.locator('[tabindex="0"]')).toHaveAttribute('data-testid', 'settings-theme-option-dark');

    const dark = page.getByTestId('settings-theme-option-dark');
    await dark.focus();
    await expect(dark).toBeFocused();

    // Options wrap, so the last option advances to the first.
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('settings-theme-option-system')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('settings-theme-option-system')).toBeFocused();

    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('settings-theme-option-light')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('settings-theme-option-light')).toBeFocused();
    expect(await storedTheme(page)).toBe('light');

    await page.keyboard.press('ArrowLeft');
    await expect(page.getByTestId('settings-theme-option-system')).toHaveAttribute('aria-checked', 'true');

    await page.keyboard.press('End');
    await expect(page.getByTestId('settings-theme-option-dark')).toHaveAttribute('aria-checked', 'true');

    await page.keyboard.press('Home');
    await expect(page.getByTestId('settings-theme-option-system')).toHaveAttribute('aria-checked', 'true');
  });
});
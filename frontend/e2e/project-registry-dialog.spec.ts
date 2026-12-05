import { test, expect } from '@playwright/test';

/**
 * Regression test for the Radix Dialog Portal Slot runtime error.
 *
 * Root cause: dialog.tsx was formatted as a single line, so same-line JSX
 * whitespace between <DialogPortal>, <DialogOverlay /> and
 * <DialogPrimitive.Content> was emitted as string children. Radix's
 * DialogPortal wraps every child in <PortalPrimitive asChild>, and the
 * Slot primitive throws:
 *   "Primitive.div failed to slot onto its children."
 * when it receives a whitespace string instead of a single React element.
 */
test.describe('Project Registry dialog', () => {
  test('opens and closes from Workflow without Radix slot errors', async ({ page }) => {
    const runtimeErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        runtimeErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      runtimeErrors.push(err.message);
    });

    // Keep the test deterministic: no registered projects so the selector
    // button keeps its "Select or Register Project" label.
    await page.route('**/api/projects', (route) =>
      route.fulfill({ status: 200, json: [] })
    );

    await page.goto('/workflow');

    // Open the create-workflow form
    await page.getByRole('button', { name: 'Create Workflow' }).first().click();

    // Open the Project Registry dialog
    await page
      .getByRole('button', { name: /Select or Register Project/ })
      .first()
      .click();

    // The main dialog must actually render
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Project Registry')).toBeVisible();

    // Open the Register New Project dialog
    await dialog
      .getByRole('button', { name: 'Register New Project' })
      .first()
      .click();
    const registrationDialog = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('heading', { name: 'Register New Project' }) });
    await expect(registrationDialog).toBeVisible();

    // Close the registration dialog
    await registrationDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(registrationDialog).not.toBeVisible();

    // Close the Project Registry dialog
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('Project Registry')).not.toBeVisible();

    // The app must not have crashed to a blank/black screen
    expect((await page.locator('body').innerText()).trim().length).toBeGreaterThan(0);

    // The original Radix Slot exception must not occur
    const slotErrors = runtimeErrors.filter((message) =>
      message.includes('failed to slot onto its children')
    );
    expect(slotErrors).toEqual([]);
  });
});

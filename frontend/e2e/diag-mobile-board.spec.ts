import { test, expect } from '@playwright/test';

/**
 * Temporary CI diagnostic: measure why the stacked mobile board reports
 * horizontal overflow on the CI runner. Deleted once the cause is known.
 */
const FIXTURE_API = 'http://127.0.0.1:3103';

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

test('mobile board horizontal overflow measurements', async ({ page }) => {
  await page.route('http://localhost:5173/api/**', (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
  await page.goto('/backlog');
  await expect(page.locator('#kanban-board')).toBeVisible();
  await expect(
    page.locator('[data-testid="kanban-column"][data-state="BACKLOG"] [data-testid="task-card"]').first(),
  ).toBeVisible({ timeout: 15_000 });

  const metrics = await page.evaluate(() => {
    const board = document.getElementById('kanban-board')!;
    const widest: Array<{ tag: string; className: string; width: number; text: string }> = [];
    for (const element of board.querySelectorAll('*')) {
      const rect = element.getBoundingClientRect();
      widest.push({
        tag: element.tagName,
        className: element.className,
        width: Math.round(rect.width),
        text: (element.textContent ?? '').slice(0, 40),
      });
    }
    widest.sort((a, b) => b.width - a.width);

    return {
      viewportWidth: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      mainClientWidth: document.querySelector('main')?.clientWidth ?? null,
      mainScrollWidth: document.querySelector('main')?.scrollWidth ?? null,
      boardClientWidth: board.clientWidth,
      boardScrollWidth: board.scrollWidth,
      boardDisplay: getComputedStyle(board).display,
      boardOverflowX: getComputedStyle(board).overflowX,
      boardMinWidth: getComputedStyle(board).minWidth,
      columns: Array.from(board.querySelectorAll('[data-testid="kanban-column"]')).map((column) => ({
        state: column.getAttribute('data-state'),
        width: Math.round(column.getBoundingClientRect().width),
        minWidth: getComputedStyle(column).minWidth,
      })),
      widest: widest.slice(0, 15),
    };
  });

  console.log('[diag-mobile-board]', JSON.stringify(metrics, null, 2));
});

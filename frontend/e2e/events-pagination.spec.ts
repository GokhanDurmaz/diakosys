import { test, expect } from '@playwright/test';

/**
 * Events page pagination regression suite (issue #49).
 *
 * Every assertion is checked against the rendered DOM, not just the API, so the
 * footer, the numbered controls and the table rows have to agree with the record
 * count the backend reported. The analytics fixture API (port 3100) holds 12
 * events inside the default 7-day window and 120 events 20 days back. Widening
 * the range gives a 132-record dataset, which is large enough to expose page math
 * that a 12-row fixture cannot.
 */

const DAY_MS = 86_400_000;
const FIXTURE_API = 'http://127.0.0.1:3100';

const RECENT_EVENTS = 12;
const BULK_EVENTS = 120;
const ALL_EVENTS = RECENT_EVENTS + BULK_EVENTS; // 132
const PAGES_AT_10 = Math.ceil(ALL_EVENTS / 10); // 14

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

test.beforeEach(async ({ page }) => {
  await page.route('**/api/analytics/**', (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
});

/** Widen the explorer window so the 120 bulk fixture events are part of the result set. */
async function showAllFixtureEvents(page: import('@playwright/test').Page): Promise<void> {
  const from = new Date(Date.now() - 25 * DAY_MS).toISOString().slice(0, 10);
  await page.fill('input[aria-label="Event range start date (UTC)"]', from);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u201310 of ${ALL_EVENTS} matching events`,
  );
}

async function visibleSequences(page: import('@playwright/test').Page): Promise<number[]> {
  return page
    .getByTestId('event-item')
    .evaluateAll((items) => items.map((item) => Number(item.getAttribute('data-sequence'))));
}

test('the default page shows exactly ten rows and the numbered controls match the page count', async ({ page }) => {
  await page.goto('/events');

  await expect(page.getByTestId('event-item')).toHaveCount(10);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');
  await expect(page.getByTestId('page-number')).toHaveText(['1', '2']);
  await expect(page.getByTestId('page-gap')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeEnabled();

  const sizeSelect = page.getByLabel('Events per page');
  await expect(sizeSelect).toHaveValue('10');
  await expect(sizeSelect.locator('option')).toHaveText(['10', '50', '100']);

  await expect(page.getByTestId('page-number').first()).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('page-number').nth(1)).not.toHaveAttribute('aria-current');
});

test('a 132-record dataset at page size 10 reports 14 numbered pages', async ({ page }) => {
  await page.goto('/events');
  await showAllFixtureEvents(page);

  await expect(page.getByTestId('event-item')).toHaveCount(10);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page 1 of ${PAGES_AT_10}`);
  // 14 pages collapse into a window: the leading pages, a gap marker, the last page.
  await expect(page.getByTestId('page-number')).toHaveText(['1', '2', '3', String(PAGES_AT_10)]);
  await expect(page.getByTestId('page-gap')).toHaveCount(1);
});

test('selecting a numbered page loads that page and moves the active marker', async ({ page }) => {
  await page.goto('/events');
  await showAllFixtureEvents(page);

  const firstPageSequences = await visibleSequences(page);
  await page.getByRole('button', { name: 'Go to page 2' }).click();

  await expect(page).toHaveURL(/page=2/);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page 2 of ${PAGES_AT_10}`);
  await expect(page.getByTestId('events-range')).toHaveText(`Showing 11\u201320 of ${ALL_EVENTS} matching events`);

  const secondPageSequences = await visibleSequences(page);
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  // Pages must not overlap and page 2 must continue exactly where page 1 stopped.
  expect(Math.max(...secondPageSequences)).toBe(Math.min(...firstPageSequences) - 1);
  expect(new Set([...firstPageSequences, ...secondPageSequences]).size).toBe(20);

  const active = page.getByTestId('page-number').filter({ hasText: '2' });
  await expect(active).toHaveAttribute('aria-current', 'page');
});

test('the last numbered page carries only the remainder and disables Next', async ({ page }) => {
  await page.goto('/events');
  await showAllFixtureEvents(page);

  await page.getByRole('button', { name: `Go to page ${PAGES_AT_10}` }).click();

  await expect(page.getByTestId('event-item')).toHaveCount(ALL_EVENTS % 10);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page ${PAGES_AT_10} of ${PAGES_AT_10}`);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 131\u2013132 of ${ALL_EVENTS} matching events`,
  );
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeEnabled();
  await expect(page).toHaveURL(/page=14/);
});

test('walking every page yields each matching record exactly once', async ({ page }) => {
  await page.goto('/events');
  await showAllFixtureEvents(page);

  const seen: number[] = [];
  for (let pageNumber = 1; pageNumber <= PAGES_AT_10; pageNumber += 1) {
    await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page ${pageNumber} of ${PAGES_AT_10}`);
    seen.push(...(await visibleSequences(page)));
    if (pageNumber < PAGES_AT_10) {
      await page.getByRole('button', { name: 'Next page' }).click();
    }
  }

  expect(seen.length).toBe(ALL_EVENTS);
  expect(new Set(seen).size).toBe(ALL_EVENTS);
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
});

test('changing the page size resets to page 1 and recalculates the page count', async ({ page }) => {
  await page.goto('/events');
  await showAllFixtureEvents(page);

  const sizeSelect = page.getByLabel('Events per page');

  await page.getByRole('button', { name: 'Go to page 2' }).click();
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 14');

  await sizeSelect.selectOption('50');
  await expect(page).toHaveURL(/pageSize=50/);
  await expect(page).toHaveURL(/page=1/);
  await expect(page.getByTestId('event-item')).toHaveCount(50);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 3');
  await expect(page.getByTestId('page-number')).toHaveText(['1', '2', '3']);

  await page.getByRole('button', { name: 'Go to page 3' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(32);
  await expect(page.getByTestId('events-range')).toHaveText(`Showing 101\u2013132 of ${ALL_EVENTS} matching events`);
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();

  await sizeSelect.selectOption('100');
  await expect(page).toHaveURL(/pageSize=100/);
  await expect(page).toHaveURL(/page=1/);
  await expect(page.getByTestId('event-item')).toHaveCount(100);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 2');

  await page.getByRole('button', { name: 'Go to page 2' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(32);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 2');
});

test('sorting resets pagination to page 1 while keeping the page size', async ({ page }) => {
  await page.goto('/events');
  await showAllFixtureEvents(page);

  await page.getByLabel('Events per page').selectOption('50');
  await page.getByRole('button', { name: 'Go to page 2' }).click();
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 3');

  await page.getByRole('button', { name: 'Sort by Event type' }).click();
  await expect(page).toHaveURL(/page=1/);
  await expect(page).toHaveURL(/pageSize=50/);
  await expect(page).toHaveURL(/sort=eventType/);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 3');

  // 125 of the 132 fixture events are task.created, so an ascending type sort
  // starts with them and the page boundary never splits the dataset randomly.
  const firstPageTypes = await page
    .getByTestId('event-item')
    .evaluateAll((items) => items.map((item) => item.getAttribute('data-event-type')));
  expect(firstPageTypes.every((type) => type === 'task.created')).toBe(true);

  await expect(page.getByTestId('sort-header-eventType')).toHaveAttribute('aria-sort', 'ascending');
});

test('filtering changes the page count and the numbered controls', async ({ page }) => {
  await page.goto('/events');
  await showAllFixtureEvents(page);

  // Only the two credential/malformed fixture events are workflow.activity.
  await page.selectOption('select[aria-label="Filter by event type"]', 'workflow.activity');
  await expect(page.getByTestId('event-item')).toHaveCount(2);
  await expect(page.getByTestId('events-range')).toHaveText('Showing 1\u20132 of 2 matching events');
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
  await expect(page.getByTestId('page-number')).toHaveText(['1']);
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();

  // A search that matches nothing is a single, empty page: no navigation.
  await page.fill('input[aria-label="Search event payloads, types and ids"]', 'no-such-event-zzz');
  await expect(page.getByTestId('event-item')).toHaveCount(0);
  await expect(page.getByTestId('events-range')).toHaveText('Showing 0\u20130 of 0 matching events');
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
  await expect(
    page.getByText('No events match the current filters in this date range.'),
  ).toBeVisible();
});

test('a hand-typed page past the last page is clamped and the URL is corrected', async ({ page }) => {
  // Default 7-day window: 12 records → 2 pages. page=99 must land on page 2.
  await page.goto('/events?pageSize=10&page=99');

  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 2');
  await expect(page.getByTestId('event-item')).toHaveCount(2);
  await expect(page).toHaveURL(/page=2/);
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
  await expect(page.getByTestId('page-number').filter({ hasText: '2' })).toHaveAttribute('aria-current', 'page');
});

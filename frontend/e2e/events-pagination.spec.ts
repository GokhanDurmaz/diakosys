import { test, expect, type Page } from '@playwright/test';

/**
 * Events pagination regression suite (issue #51).
 *
 * The suite runs against a dedicated fixture database
 * (scripts/seed-events-pagination-e2e.ts, served by a real backend instance on
 * port 3114) that holds 132 records inside the explorer's default 7-day window.
 * Every assertion compares the rendered DOM with the JSON envelope the API
 * actually returned, so a table that ignores the selected page size fails here.
 */

const FIXTURE_API = 'http://127.0.0.1:3114';

const TOTAL_RECORDS = 132;
const PAGES_AT_10 = 14; // ceil(132 / 10), last page has 2 records
const PAGES_AT_50 = 3; // last page has 32 records
const PAGES_AT_100 = 2; // last page has 32 records
const TASK_CREATED_RECORDS = 44;

interface PagePayload {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  rowCount: number;
}

function fixtureUrl(url: string): string {
  const parsed = new URL(url);
  return `${FIXTURE_API}${parsed.pathname}${parsed.search}`;
}

function readPagePayload(payload: unknown): PagePayload {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('events fixture responded with a non-object payload');
  }
  const record = payload as Record<string, unknown>;
  const events = record.events;
  if (!Array.isArray(events)) {
    throw new Error('events fixture response has no events array');
  }
  return {
    total: typeof record.total === 'number' ? record.total : Number.NaN,
    page: typeof record.page === 'number' ? record.page : Number.NaN,
    pageSize: typeof record.pageSize === 'number' ? record.pageSize : Number.NaN,
    totalPages: typeof record.totalPages === 'number' ? record.totalPages : Number.NaN,
    rowCount: events.length,
  };
}

/** The exact paginated request the Events page last issued. */
let lastEventsRequest: string | null = null;

test.beforeEach(async ({ page }) => {
  lastEventsRequest = null;
  await page.route((url) => url.pathname.startsWith('/api/analytics/'), (route) =>
    route.continue({ url: fixtureUrl(route.request().url()) }),
  );
  page.on('request', (request) => {
    if (request.url().includes('/api/analytics/events?')) {
      lastEventsRequest = request.url();
    }
  });
});

async function renderedRows(page: Page): Promise<number> {
  return page.locator('[data-testid="event-item"]').count();
}

async function visibleSequences(page: Page): Promise<number[]> {
  return page
    .locator('[data-testid="event-item"]')
    .evaluateAll((rows) => rows.map((row) => Number(row.getAttribute('data-sequence'))));
}

/**
 * Re-fetch the exact paginated request the Events page issued, so the assertions
 * compare the rendered table with the response the table was built from.
 */
async function apiEnvelope(): Promise<PagePayload> {
  if (lastEventsRequest === null) {
    throw new Error('the Events page issued no paginated events request');
  }
  const response = await fetch(fixtureUrl(lastEventsRequest));
  if (!response.ok) {
    throw new Error(`fixture API replied with status ${response.status} for ${lastEventsRequest}`);
  }
  return readPagePayload(await response.json());
}

test('the default page size is 10 and renders exactly ten of the 132 records', async ({ page }) => {
  await page.goto('/events');
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  const payload = await apiEnvelope();

  const sizeSelect = page.getByLabel('Events per page');
  await expect(sizeSelect).toHaveValue('10');
  await expect(sizeSelect.locator('option')).toHaveText(['10', '50', '100']);

  await expect(page.getByTestId('event-item')).toHaveCount(10);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page 1 of ${PAGES_AT_10}`);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u201310 of ${TOTAL_RECORDS} matching events`,
  );
  await expect(page.getByTestId('page-number')).toHaveText(['1', '2', '3', String(PAGES_AT_10)]);
  await expect(page.getByTestId('page-gap')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeEnabled();

  expect(payload.rowCount).toBe(10);
  expect(payload.total).toBe(TOTAL_RECORDS);
  expect(payload.pageSize).toBe(10);
  expect(payload.totalPages).toBe(PAGES_AT_10);
  expect(await renderedRows(page)).toBe(payload.rowCount);
});

test('page size 50 renders exactly 50 rows and 3 pages', async ({ page }) => {
  await page.goto('/events');

  await page.getByLabel('Events per page').selectOption('50');
  await expect(page.getByTestId('event-item')).toHaveCount(50);
  const payload = await apiEnvelope();

  await expect(page.getByTestId('event-item')).toHaveCount(50);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page 1 of ${PAGES_AT_50}`);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u201350 of ${TOTAL_RECORDS} matching events`,
  );
  await expect(page).toHaveURL(/pageSize=50/);
  await expect(page).toHaveURL(/page=1/);
  expect(payload.rowCount).toBe(50);
  expect(payload.totalPages).toBe(PAGES_AT_50);
  expect(await renderedRows(page)).toBe(payload.rowCount);
});

test('page size 100 renders exactly 100 rows and 2 pages', async ({ page }) => {
  await page.goto('/events');

  await page.getByLabel('Events per page').selectOption('100');
  await expect(page.getByTestId('event-item')).toHaveCount(100);
  const payload = await apiEnvelope();

  await expect(page.getByTestId('event-item')).toHaveCount(100);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page 1 of ${PAGES_AT_100}`);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u2013100 of ${TOTAL_RECORDS} matching events`,
  );
  await expect(page).toHaveURL(/pageSize=100/);
  expect(payload.rowCount).toBe(100);
  expect(payload.totalPages).toBe(PAGES_AT_100);
  expect(await renderedRows(page)).toBe(payload.rowCount);
});

test('selecting 10 again returns to ten rows and fourteen pages', async ({ page }) => {
  await page.goto('/events');
  const sizeSelect = page.getByLabel('Events per page');

  await sizeSelect.selectOption('100');
  await expect(page.getByTestId('event-item')).toHaveCount(100);

  await sizeSelect.selectOption('10');
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  const payload = await apiEnvelope();

  await expect(page.getByTestId('event-item')).toHaveCount(10);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page 1 of ${PAGES_AT_10}`);
  await expect(page).toHaveURL(/pageSize=10/);
  expect(payload.rowCount).toBe(10);
  expect(await renderedRows(page)).toBe(payload.rowCount);
});

test('page 2 loads the next ten distinct records and moves the active marker', async ({ page }) => {
  await page.goto('/events');
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  const firstPage = await visibleSequences(page);

  await page.getByRole('button', { name: 'Go to page 2' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  const payload = await apiEnvelope();

  await expect(page).toHaveURL(/page=2/);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(`Page 2 of ${PAGES_AT_10}`);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 11\u201320 of ${TOTAL_RECORDS} matching events`,
  );

  const secondPage = await visibleSequences(page);
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  expect(secondPage.length).toBe(10);
  // No overlap, and page 2 continues exactly where page 1 stopped.
  expect(new Set([...firstPage, ...secondPage]).size).toBe(20);
  expect(Math.max(...secondPage)).toBe(Math.min(...firstPage) - 1);

  const active = page.getByTestId('page-number').filter({ hasText: '2' });
  await expect(active).toHaveAttribute('aria-current', 'page');
  expect(payload.rowCount).toBe(10);
  expect(payload.page).toBe(2);
});

test('the last page at size 10 carries only the two remaining records', async ({ page }) => {
  await page.goto('/events');
  await page.getByRole('button', { name: `Go to page ${PAGES_AT_10}` }).click();

  await expect(page.getByTestId('event-item')).toHaveCount(TOTAL_RECORDS % 10);
  await expect(page.getByTestId('events-page-indicator')).toHaveText(
    `Page ${PAGES_AT_10} of ${PAGES_AT_10}`,
  );
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 131\u2013132 of ${TOTAL_RECORDS} matching events`,
  );
  await expect(page).toHaveURL(/page=14/);
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeEnabled();

  const lastPage = await visibleSequences(page);
  expect(lastPage.length).toBe(2);
  expect(lastPage[0]).toBe(lastPage[1] + 1);
});

test('the last page at size 50 carries the 32 remaining records', async ({ page }) => {
  await page.goto('/events');
  await page.getByLabel('Events per page').selectOption('50');
  await page.getByRole('button', { name: `Go to page ${PAGES_AT_50}` }).click();

  await expect(page.getByTestId('event-item')).toHaveCount(TOTAL_RECORDS - 50 * (PAGES_AT_50 - 1));
  await expect(page.getByTestId('events-page-indicator')).toHaveText(
    `Page ${PAGES_AT_50} of ${PAGES_AT_50}`,
  );
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 101\u2013132 of ${TOTAL_RECORDS} matching events`,
  );
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
});

test('walking every page yields each of the 132 records exactly once', async ({ page }) => {
  await page.goto('/events');
  const seen: number[] = [];

  for (let pageNumber = 1; pageNumber <= PAGES_AT_10; pageNumber += 1) {
    await expect(page.getByTestId('events-page-indicator')).toHaveText(
      `Page ${pageNumber} of ${PAGES_AT_10}`,
    );
    const sequences = await visibleSequences(page);
    expect(sequences.length).toBe(pageNumber === PAGES_AT_10 ? 2 : 10);
    seen.push(...sequences);
    if (pageNumber < PAGES_AT_10) {
      await page.getByRole('button', { name: 'Next page' }).click();
    }
  }

  expect(seen.length).toBe(TOTAL_RECORDS);
  expect(new Set(seen).size).toBe(TOTAL_RECORDS);
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
});

test('sorting resets to page 1 and keeps the selected page size', async ({ page }) => {
  await page.goto('/events');
  await page.getByLabel('Events per page').selectOption('50');
  await page.getByRole('button', { name: 'Go to page 2' }).click();
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 2 of 3');

  await page.getByRole('button', { name: 'Sort by Event type' }).click();
  await expect(page.getByTestId('event-item')).toHaveCount(50);
  const payload = await apiEnvelope();

  await expect(page).toHaveURL(/page=1/);
  await expect(page).toHaveURL(/pageSize=50/);
  await expect(page).toHaveURL(/sort=eventType/);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 3');
  await expect(page.getByTestId('sort-header-eventType')).toHaveAttribute('aria-sort', 'ascending');
  expect(payload.pageSize).toBe(50);
  expect(payload.rowCount).toBe(50);
  expect(await renderedRows(page)).toBe(payload.rowCount);
});

test('filtering recalculates the record count and the page controls', async ({ page }) => {
  await page.goto('/events');

  // Filters always restart the result set at page 1.
  await page.getByRole('button', { name: 'Go to page 3' }).click();
  await expect(page).toHaveURL(/page=3/);

  await page.selectOption('select[aria-label="Filter by event type"]', 'task.created');
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  const payload = await apiEnvelope();

  const filterPageParam = new URL(page.url()).searchParams.get('page');
  expect(filterPageParam === null || filterPageParam === '1').toBe(true);
  await expect(page.getByTestId('events-range')).toHaveText(
    `Showing 1\u201310 of ${TASK_CREATED_RECORDS} matching events`,
  );
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 5');
  await expect(page.getByTestId('page-number')).toHaveText(['1', '2', '3', '4', '5']);
  await expect(page.getByTestId('event-item')).toHaveCount(10);
  expect(payload.total).toBe(TASK_CREATED_RECORDS);
  expect(payload.totalPages).toBe(5);

  // A search that matches nothing is a single, empty page with no navigation.
  await page.fill('input[aria-label="Search event payloads, types and ids"]', 'no-such-event-zzz');
  await expect(page.getByTestId('event-item')).toHaveCount(0);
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
  await page.goto('/events?page=99&pageSize=10');

  await expect(page.getByTestId('events-page-indicator')).toHaveText(
    `Page ${PAGES_AT_10} of ${PAGES_AT_10}`,
  );
  await expect(page.getByTestId('event-item')).toHaveCount(2);
  await expect(page).toHaveURL(/page=14/);
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
  await expect(
    page.getByTestId('page-number').filter({ hasText: String(PAGES_AT_10) }),
  ).toHaveAttribute('aria-current', 'page');
});

test('an API that ignores the page size is rejected instead of rendered', async ({ page }) => {
  // Response shape of an API instance older than the Events pagination contract:
  // a fixed cursor slice with no page, pageSize or totalPages. Rendering it
  // verbatim is the defect this suite guards against.
  const legacyEvents = Array.from({ length: 50 }, (_, index) => ({
    sequence: 50 - index,
    id: `evt_legacy_${index}`,
    timestamp: Date.now() - index * 1000,
    timestampIso: new Date(Date.now() - index * 1000).toISOString(),
    eventType: 'task.created',
    aggregateType: 'task',
    aggregateId: `legacy_${index}`,
    payload: { index },
    snippet: JSON.stringify({ index }),
  }));

  await page.route(
    (url) => url.pathname === '/api/analytics/events',
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          range: {
            from: '2026-12-08T00:00:00.000Z',
            to: '2026-12-15T00:00:00.000Z',
            fromMs: 0,
            toMs: 0,
          },
          filters: {},
          total: 180,
          limit: 50,
          nextCursor: 49,
          events: legacyEvents,
        }),
      });
    },
  );

  await page.goto('/events');

  await expect(page.getByTestId('event-item')).toHaveCount(0);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
  await expect(page.getByText(/incomplete pagination envelope/)).toBeVisible();
  expect(await renderedRows(page)).toBe(0);
});

test('a response that is not an envelope at all is rejected instead of rendered', async ({ page }) => {
  await page.route(
    (url) => url.pathname === '/api/analytics/events',
    async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    },
  );

  await page.goto('/events');

  await expect(page.getByTestId('event-item')).toHaveCount(0);
  await expect(page.getByTestId('events-page-indicator')).toHaveText('Page 1 of 1');
  await expect(page.getByText(/is not a pagination envelope/)).toBeVisible();
  expect(await renderedRows(page)).toBe(0);
});

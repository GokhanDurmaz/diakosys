/**
 * Pure URL-query and table-state helpers for the Events page.
 *
 * Keeping parsing, sort toggling, URL serialization, and range math here makes
 * the behaviour testable without a browser and keeps Events.tsx focused on
 * rendering. The backend validates the same allowed values; this module only
 * normalizes untrusted URL input for the UI.
 */

import type { EventSearchResult } from '../api/types.ts';

export const EVENT_PAGE_SIZES = [10, 50, 100] as const;
export type EventPageSize = (typeof EVENT_PAGE_SIZES)[number];
export const DEFAULT_EVENT_PAGE_SIZE: EventPageSize = 10;

export const EVENT_SORT_COLUMNS = [
  'sequence',
  'timestamp',
  'eventType',
  'aggregateType',
  'aggregateId',
] as const;
export type EventSortColumn = (typeof EVENT_SORT_COLUMNS)[number];
export type SortDirection = 'asc' | 'desc';

export const DEFAULT_EVENT_SORT: EventSortColumn = 'sequence';
export const DEFAULT_EVENT_SORT_DIRECTION: SortDirection = 'desc';

export interface EventTableQuery {
  page: number;
  pageSize: EventPageSize;
  sort: EventSortColumn;
  direction: SortDirection;
}

export function isEventPageSize(value: number): value is EventPageSize {
  return EVENT_PAGE_SIZES.some((size) => size === value);
}

export function isEventSortColumn(value: string): value is EventSortColumn {
  return EVENT_SORT_COLUMNS.some((column) => column === value);
}

export function isSortDirection(value: string): value is SortDirection {
  return value === 'asc' || value === 'desc';
}

export function defaultDirectionForSort(sort: EventSortColumn): SortDirection {
  return sort === DEFAULT_EVENT_SORT ? DEFAULT_EVENT_SORT_DIRECTION : 'asc';
}

/** Parse URL parameters, falling back to defaults for invalid or absent input. */
export function parseEventTableQuery(params: URLSearchParams): EventTableQuery {
  const rawPage = params.get('page');
  const parsedPage = rawPage === null || rawPage === '' ? Number.NaN : Number(rawPage);
  const page = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : 1;

  const rawPageSize = params.get('pageSize');
  const parsedPageSize = rawPageSize === null || rawPageSize === '' ? Number.NaN : Number(rawPageSize);
  const pageSize = isEventPageSize(parsedPageSize) ? parsedPageSize : DEFAULT_EVENT_PAGE_SIZE;

  const rawSort = params.get('sort');
  const sort = rawSort !== null && isEventSortColumn(rawSort) ? rawSort : DEFAULT_EVENT_SORT;

  const rawDirection = params.get('direction');
  const direction =
    rawDirection !== null && isSortDirection(rawDirection)
      ? rawDirection
      : defaultDirectionForSort(sort);

  return { page, pageSize, sort, direction };
}

/**
 * Clicking the active sort column reverses its direction. Selecting another
 * column starts in that column's natural direction (newest-first for sequence,
 * ascending for text and timestamps).
 */
export function nextSortState(
  current: Pick<EventTableQuery, 'sort' | 'direction'>,
  column: EventSortColumn,
): Pick<EventTableQuery, 'sort' | 'direction'> {
  if (current.sort === column) {
    return { sort: column, direction: current.direction === 'asc' ? 'desc' : 'asc' };
  }
  return { sort: column, direction: defaultDirectionForSort(column) };
}

/** Serialize the complete table state so back/forward and reloads preserve it. */
export function buildEventTableParams(query: EventTableQuery): URLSearchParams {
  return new URLSearchParams({
    page: String(query.page),
    pageSize: String(query.pageSize),
    sort: query.sort,
    direction: query.direction,
  });
}

/** Inclusive 1-based record range for the current page, or 0–0 for no rows. */
export function visibleEventRange(
  page: number,
  pageSize: number,
  total: number,
): { start: number; end: number } {
  if (total <= 0) return { start: 0, end: 0 };
  const start = (page - 1) * pageSize + 1;
  if (start > total) return { start: 0, end: 0 };
  return { start, end: Math.min(page * pageSize, total) };
}

/**
 * Page numbers to render in the footer: the first page, the last page, and a
 * window of `window` pages around the current one. Non-contiguous stretches are
 * collapsed into a single 'gap' marker, so a 14-page log renders
 * [1, 2, 3, 'gap', 14] instead of fourteen buttons. Every page number that is
 * emitted is clickable and lands on a real page.
 */
export type PageControl = number | 'gap';

export function pageControls(current: number, totalPages: number, window = 2): PageControl[] {
  if (totalPages <= 0) return [];
  if (totalPages === 1) return [1];
  if (totalPages <= 2 * window + 3) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }

  const start = Math.max(2, current - window);
  const end = Math.min(totalPages - 1, current + window);

  const controls: PageControl[] = [1];
  if (start > 2) controls.push('gap');
  for (let page = start; page <= end; page += 1) controls.push(page);
  if (end < totalPages - 1) controls.push('gap');
  controls.push(totalPages);
  return controls;
}

/**
 * Validate the page-mode envelope before the table renders it.
 *
 * The selector, the URL, the request and the rendered rows are only consistent
 * when the response really describes the page that was asked for. An API
 * instance older than the Events pagination contract answers
 * `/api/analytics/events` with a fixed cursor slice and no page metadata: it
 * ignores `page` and `pageSize`, returns 50 rows, and the explorer then renders
 * 50 rows while reporting "Page 1 of 1". Rejecting that envelope turns a silent
 * contract mismatch into an explicit error instead of an unpaginated table.
 */
export function validateEventSearchResult(
  result: EventSearchResult,
  requestedPageSize: EventPageSize,
): EventSearchResult {
  const problems: string[] = [];

  if (!Number.isInteger(result.total) || result.total < 0) {
    problems.push('`total` is not a non-negative integer');
  }
  if (!Number.isInteger(result.page) || result.page < 1) {
    problems.push('`page` is missing or is not a positive integer');
  }
  if (!Number.isInteger(result.pageSize) || result.pageSize !== requestedPageSize) {
    problems.push(`\`pageSize\` is ${result.pageSize} but ${requestedPageSize} was requested`);
  }
  if (!Number.isInteger(result.totalPages) || result.totalPages < 1) {
    problems.push('`totalPages` is missing or is not a positive integer');
  }
  if (!Array.isArray(result.events)) {
    problems.push('`events` is not an array');
  }

  if (problems.length > 0) {
    throw new Error(
      `Events API returned an incomplete pagination envelope (${problems.join('; ')}). ` +
        'The API answering /api predates the Events page pagination contract. ' +
        'Start the current backend (npm run server) or point the frontend at it with DIAKOSYS_API_URL.',
    );
  }

  // A page can never carry more rows than the page size it was asked for; the
  // last page may carry fewer.
  if (result.events.length > requestedPageSize) {
    throw new Error(
      `Events API returned ${result.events.length} rows for a page size of ${requestedPageSize}. ` +
        `The ${requestedPageSize}-row page was replaced by an unpaginated result set.`,
    );
  }

  // An empty result set still has exactly one (empty) page, matching the
  // backend's `Math.max(1, ceil(total / pageSize))`.
  const expectedPages = Math.max(1, Math.ceil(result.total / requestedPageSize));
  if (result.totalPages !== expectedPages) {
    throw new Error(
      `Events API reported ${result.totalPages} pages for ${result.total} matching records ` +
        `at page size ${requestedPageSize} (expected ${expectedPages}).`,
    );
  }

  return result;
}

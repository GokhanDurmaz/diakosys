/**
 * Pure URL-query and table-state helpers for the Events page.
 *
 * Keeping parsing, sort toggling, URL serialization, and range math here makes
 * the behaviour testable without a browser and keeps Events.tsx focused on
 * rendering. The backend validates the same allowed values; this module only
 * normalizes untrusted URL input for the UI.
 */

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

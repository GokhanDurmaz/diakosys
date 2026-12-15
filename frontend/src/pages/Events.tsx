import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Loader2,
} from 'lucide-react';
import { api } from '../api/client';
import type { EventLogEntry, EventSearchResult } from '../api/types';
import {
  EVENT_PAGE_SIZES,
  buildEventTableParams,
  isEventPageSize,
  nextSortState,
  pageControls,
  parseEventTableQuery,
  visibleEventRange,
  type EventPageSize,
  type EventSortColumn,
  type SortDirection,
} from '../utils/events-query';

const DAY_MS = 86_400_000;

interface EventFilters {
  from: string;
  to: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  agentId: string;
  query: string;
}

function defaultFilters(): EventFilters {
  return {
    from: new Date(Date.now() - 7 * DAY_MS).toISOString(),
    to: new Date().toISOString(),
    eventType: '',
    aggregateType: '',
    aggregateId: '',
    agentId: '',
    query: '',
  };
}

const SORT_LABELS: Record<EventSortColumn, string> = {
  sequence: 'Sequence',
  timestamp: 'Timestamp',
  eventType: 'Event type',
  aggregateType: 'Aggregate type',
  aggregateId: 'Aggregate ID',
};

interface SortableHeaderProps {
  column: EventSortColumn;
  sort: EventSortColumn;
  direction: SortDirection;
  onSort: (column: EventSortColumn) => void;
  className?: string;
}

function SortableHeader({ column, sort, direction, onSort, className }: SortableHeaderProps) {
  const active = sort === column;
  const ariaSort = active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none';
  const Indicator = active ? (direction === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
  const label = SORT_LABELS[column];

  return (
    <th
      scope="col"
      aria-sort={ariaSort}
      data-testid={`sort-header-${column}`}
      className={`py-2 pr-3 font-medium ${className ?? ''}`}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        aria-label={`Sort by ${label}`}
        className="inline-flex items-center gap-1 rounded-sm text-left hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span>{label}</span>
        <Indicator
          className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-foreground' : 'text-muted-foreground/60'}`}
          aria-hidden="true"
          data-testid={`sort-indicator-${column}`}
        />
      </button>
    </th>
  );
}

export function EventsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { page, pageSize, sort, direction } = parseEventTableQuery(searchParams);
  const [filters, setFilters] = useState<EventFilters>(defaultFilters);
  const [eventTypes, setEventTypes] = useState<string[]>([]);
  const [aggregateTypes, setAggregateTypes] = useState<string[]>([]);
  const [result, setResult] = useState<EventSearchResult | null>(null);
  const [events, setEvents] = useState<EventLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<EventLogEntry | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  useEffect(() => {
    api.analytics
      .eventTypes()
      .then((facets) => {
        setEventTypes(facets.eventTypes);
        setAggregateTypes(facets.aggregateTypes);
      })
      .catch(() => {
        setEventTypes([]);
        setAggregateTypes([]);
      });
  }, []);

  const loadEvents = useCallback(async () => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    setError(null);
    try {
      const search = await api.analytics.events({
        from: filters.from,
        to: filters.to,
        eventType: filters.eventType || undefined,
        aggregateType: filters.aggregateType || undefined,
        aggregateId: filters.aggregateId || undefined,
        agentId: filters.agentId || undefined,
        q: filters.query || undefined,
        page,
        pageSize,
        sort,
        direction,
      });
      if (requestIdRef.current !== requestId) return;
      setResult(search);
      setEvents(search.events);
      if (search.page !== page) {
        setSearchParams(
          buildEventTableParams({
            page: search.page,
            pageSize,
            sort,
            direction,
          }),
          { replace: true },
        );
      }
    } catch (err) {
      if (requestIdRef.current !== requestId) return;
      setResult(null);
      setEvents([]);
      setError(err instanceof Error ? err.message : 'Failed to load events');
    } finally {
      if (requestIdRef.current === requestId) setLoading(false);
    }
  }, [filters, page, pageSize, sort, direction, setSearchParams]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  const updateTableQuery = useCallback(
    (
      updates: Partial<{
        page: number;
        pageSize: EventPageSize;
        sort: EventSortColumn;
        direction: SortDirection;
      }>,
      replace = false,
    ) => {
      setSearchParams(
        buildEventTableParams({
          page: updates.page ?? page,
          pageSize: updates.pageSize ?? pageSize,
          sort: updates.sort ?? sort,
          direction: updates.direction ?? direction,
        }),
        { replace },
      );
    },
    [page, pageSize, sort, direction, setSearchParams],
  );

  const openDetail = async (event: EventLogEntry) => {
    setDetailError(null);
    try {
      setDetail(await api.analytics.eventDetail(event.id));
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to load event detail');
      setDetail(event);
    }
  };

  const setFilter = (key: keyof EventFilters, value: string) => {
    setFilters((current) => ({ ...current, [key]: value }));
    // Changing any filter returns to page 1 while keeping the page size and
    // sort selection intact.
    if (page !== 1) updateTableQuery({ page: 1 }, true);
  };

  const handlePageSizeChange = (value: number) => {
    if (!isEventPageSize(value)) return;
    updateTableQuery({ pageSize: value, page: 1 });
  };

  const handleSort = (column: EventSortColumn) => {
    const next = nextSortState({ sort, direction }, column);
    updateTableQuery({ ...next, page: 1 });
  };

  const goToPage = (targetPage: number) => {
    const totalPages = result?.totalPages ?? 1;
    const nextPage = Math.min(Math.max(targetPage, 1), totalPages);
    updateTableQuery({ page: nextPage });
  };

  const currentPage = result?.page ?? page;
  const totalPages = result?.totalPages ?? 1;
  const range = result
    ? visibleEventRange(result.page, result.pageSize, result.total)
    : { start: 0, end: 0 };
  const navigationDisabled = loading || error !== null || result === null;
  const canGoPrevious = !navigationDisabled && currentPage > 1;
  const canGoNext = !navigationDisabled && currentPage < totalPages;
  const sortDescription = `${SORT_LABELS[sort]} ${direction === 'asc' ? 'ascending' : 'descending'}`;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Event Log Explorer</h1>
        <p className="text-muted-foreground mt-1">
          Chronological history of persisted system events. Payloads are redacted for secrets.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Filters</CardTitle>
          <CardDescription>All filters reload the log. Date boundaries are stored in UTC.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-3">
          <label className="text-sm text-muted-foreground">
            From
            <input
              type="date"
              value={filters.from.slice(0, 10)}
              onChange={(event) => setFilter('from', new Date(`${event.target.value}T00:00:00Z`).toISOString())}
              className="ml-1 rounded-md border bg-background px-2 py-1"
              aria-label="Event range start date (UTC)"
            />
          </label>
          <label className="text-sm text-muted-foreground">
            To
            <input
              type="date"
              value={filters.to.slice(0, 10)}
              onChange={(event) => setFilter('to', new Date(`${event.target.value}T23:59:59.999Z`).toISOString())}
              className="ml-1 rounded-md border bg-background px-2 py-1"
              aria-label="Event range end date (UTC)"
            />
          </label>
          <label className="text-sm text-muted-foreground">
            Event type
            <select
              value={filters.eventType}
              onChange={(event) => setFilter('eventType', event.target.value)}
              className="ml-1 rounded-md border bg-background px-2 py-1"
              aria-label="Filter by event type"
            >
              <option value="">All types</option>
              {eventTypes.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm text-muted-foreground">
            Aggregate type
            <select
              value={filters.aggregateType}
              onChange={(event) => setFilter('aggregateType', event.target.value)}
              className="ml-1 rounded-md border bg-background px-2 py-1"
              aria-label="Filter by aggregate type (task or execution)"
            >
              <option value="">All aggregates</option>
              {aggregateTypes.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm text-muted-foreground">
            Task / execution ID
            <input
              type="text"
              value={filters.aggregateId}
              onChange={(event) => setFilter('aggregateId', event.target.value)}
              placeholder="e.g. task_123"
              className="ml-1 rounded-md border bg-background px-2 py-1"
              aria-label="Filter by task or execution id"
            />
          </label>
          <label className="text-sm text-muted-foreground">
            Agent
            <input
              type="text"
              value={filters.agentId}
              onChange={(event) => setFilter('agentId', event.target.value)}
              placeholder="agent id"
              className="ml-1 rounded-md border bg-background px-2 py-1"
              aria-label="Filter by agent id"
            />
          </label>
          <label className="text-sm text-muted-foreground">
            Search
            <input
              type="search"
              value={filters.query}
              onChange={(event) => setFilter('query', event.target.value)}
              placeholder="Search event metadata"
              className="ml-1 rounded-md border bg-background px-2 py-1"
              aria-label="Search event payloads, types and ids"
            />
          </label>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Events</CardTitle>
          <CardDescription>
            <span data-testid="events-range">
              {result
                ? `Showing ${range.start}–${range.end} of ${result.total} matching events`
                : loading
                  ? 'Loading…'
                  : 'Event log unavailable'}
            </span>
            {' · '}
            Sorted by {sortDescription}.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground p-6">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading event log…
            </div>
          ) : error ? (
            <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 text-sm text-destructive">
                <AlertCircle className="h-4 w-4" />
                <span>{error}</span>
              </div>
              <Button variant="outline" size="sm" onClick={() => void loadEvents()}>
                Retry
              </Button>
            </div>
          ) : events.length === 0 ? (
            <div className="rounded-lg border bg-muted/50 p-6 text-center text-sm text-muted-foreground">
              No events match the current filters in this date range.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm" aria-label="Events table" data-testid="events-table">
                <thead>
                  <tr className="border-b text-left text-muted-foreground">
                    <SortableHeader
                      column="sequence"
                      sort={sort}
                      direction={direction}
                      onSort={handleSort}
                    />
                    <SortableHeader
                      column="timestamp"
                      sort={sort}
                      direction={direction}
                      onSort={handleSort}
                    />
                    <SortableHeader
                      column="eventType"
                      sort={sort}
                      direction={direction}
                      onSort={handleSort}
                    />
                    <SortableHeader
                      column="aggregateType"
                      sort={sort}
                      direction={direction}
                      onSort={handleSort}
                    />
                    <SortableHeader
                      column="aggregateId"
                      sort={sort}
                      direction={direction}
                      onSort={handleSort}
                    />
                    <th scope="col" className="py-2 font-medium">
                      Payload / details
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((event) => (
                    <tr
                      key={event.sequence}
                      className="border-b align-top last:border-0"
                      data-testid="event-item"
                      data-sequence={event.sequence}
                      data-event-type={event.eventType}
                      data-aggregate-type={event.aggregateType}
                      data-aggregate-id={event.aggregateId}
                      data-timestamp={event.timestamp}
                    >
                      <td className="py-2 pr-3 font-mono text-xs">{event.sequence}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">
                        {new Date(event.timestamp).toLocaleString()}
                      </td>
                      <td className="py-2 pr-3">
                        <Badge variant="secondary">{event.eventType}</Badge>
                      </td>
                      <td className="py-2 pr-3">{event.aggregateType}</td>
                      <td className="py-2 pr-3 font-mono text-xs break-all">{event.aggregateId}</td>
                      <td className="py-2">
                        <p className="text-xs text-muted-foreground font-mono break-all">
                          {event.snippet}
                        </p>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void openDetail(event)}
                          aria-label={`Inspect event ${event.id}`}
                        >
                          Details
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              Events per page
              <select
                value={pageSize}
                onChange={(event) => handlePageSizeChange(Number(event.target.value))}
                className="rounded-md border bg-background px-2 py-1 text-foreground"
                aria-label="Events per page"
              >
                {EVENT_PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-muted-foreground" data-testid="events-page-indicator">
                Page {currentPage} of {totalPages}
              </span>
              {result === null ? null : (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => goToPage(currentPage - 1)}
                    disabled={!canGoPrevious}
                    aria-label="Previous page"
                  >
                    Previous
                  </Button>
                  <div
                    className="flex flex-wrap items-center gap-1"
                    role="navigation"
                    aria-label="Event log pages"
                  >
                    {pageControls(currentPage, totalPages).map((control, index) =>
                      control === 'gap' ? (
                        <span
                          key={`gap-${index}`}
                          className="text-sm text-muted-foreground"
                          aria-hidden="true"
                          data-testid="page-gap"
                        >
                          …
                        </span>
                      ) : (
                        <Button
                          key={control}
                          variant={control === currentPage ? 'default' : 'outline'}
                          size="sm"
                          onClick={() => goToPage(control)}
                          disabled={navigationDisabled}
                          aria-label={`Go to page ${control}`}
                          aria-current={control === currentPage ? 'page' : undefined}
                          data-testid="page-number"
                          data-page={control}
                        >
                          {control}
                        </Button>
                      ),
                    )}
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => goToPage(currentPage + 1)}
                    disabled={!canGoNext}
                    aria-label="Next page"
                  >
                    Next
                  </Button>
                </>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      <Dialog open={detail !== null} onOpenChange={(open) => { if (!open) setDetail(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Event detail</DialogTitle>
            <DialogDescription>
              {detail?.eventType} — {detail?.id}
            </DialogDescription>
          </DialogHeader>
          {detailError && (
            <div className="text-sm text-destructive mb-2">{detailError}</div>
          )}
          {detail && (
            <div className="space-y-3">
              <div className="text-sm text-muted-foreground">
                Sequence: {detail.sequence} · {new Date(detail.timestamp).toLocaleString()} ·
                aggregate {detail.aggregateType}/{detail.aggregateId}
              </div>
              <pre
                className="rounded-lg border bg-muted/50 p-3 text-xs font-mono whitespace-pre-wrap break-all"
                aria-label="Event payload"
              >
                {JSON.stringify(detail.payload, null, 2)}
              </pre>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

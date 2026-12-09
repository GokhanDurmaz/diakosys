import { useCallback, useEffect, useState } from 'react';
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
import { AlertCircle, Loader2 } from 'lucide-react';
import { api } from '../api/client';
import type { EventLogEntry, EventSearchResult } from '../api/types';

const DAY_MS = 86_400_000;
const PAGE_LIMIT = 50;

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

export function EventsPage() {
  const [filters, setFilters] = useState<EventFilters>(defaultFilters);
  const [eventTypes, setEventTypes] = useState<string[]>([]);
  const [aggregateTypes, setAggregateTypes] = useState<string[]>([]);
  const [result, setResult] = useState<EventSearchResult | null>(null);
  const [loadedEvents, setLoadedEvents] = useState<EventLogEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<EventLogEntry | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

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

  const loadFirstPage = useCallback(async (activeFilters: EventFilters) => {
    setLoading(true);
    setError(null);
    try {
      const search = await api.analytics.events({
        from: activeFilters.from,
        to: activeFilters.to,
        eventType: activeFilters.eventType || undefined,
        aggregateType: activeFilters.aggregateType || undefined,
        aggregateId: activeFilters.aggregateId || undefined,
        agentId: activeFilters.agentId || undefined,
        q: activeFilters.query || undefined,
        limit: PAGE_LIMIT,
      });
      setResult(search);
      setLoadedEvents(search.events);
      setNextCursor(search.nextCursor);
    } catch (err) {
      setResult(null);
      setLoadedEvents([]);
      setNextCursor(null);
      setError(err instanceof Error ? err.message : 'Failed to load events');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFirstPage(filters);
  }, [filters, loadFirstPage]);

  const loadMore = async () => {
    if (nextCursor === null) return;
    try {
      const page = await api.analytics.events({
        from: filters.from,
        to: filters.to,
        eventType: filters.eventType || undefined,
        aggregateType: filters.aggregateType || undefined,
        aggregateId: filters.aggregateId || undefined,
        agentId: filters.agentId || undefined,
        q: filters.query || undefined,
        cursor: nextCursor,
        limit: PAGE_LIMIT,
      });
      setLoadedEvents((current) => [...current, ...page.events]);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load more events');
    }
  };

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
  };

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
            Newest first. {result ? `${loadedEvents.length} of ${result.total} matching events loaded` : 'Loading…'}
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
              <Button variant="outline" size="sm" onClick={() => void loadFirstPage(filters)}>
                Retry
              </Button>
            </div>
          ) : loadedEvents.length === 0 ? (
            <div className="rounded-lg border bg-muted/50 p-6 text-center text-sm text-muted-foreground">
              No events match the current filters in this date range.
            </div>
          ) : (
            <ul className="space-y-2" aria-label="Event list" data-testid="event-list">
              {loadedEvents.map((event) => (
                <li key={`${event.sequence}`} className="rounded-lg border p-3" data-testid="event-item" data-sequence={event.sequence}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary">{event.eventType}</Badge>
                    <span className="text-sm font-medium">{event.aggregateType}: {event.aggregateId}</span>
                    <span className="text-xs text-muted-foreground ml-auto">{new Date(event.timestamp).toLocaleString()}</span>
                    <Button variant="ghost" size="sm" onClick={() => void openDetail(event)} aria-label={`Inspect event ${event.id}`}>
                      Details
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground mt-2 font-mono break-all">{event.snippet}</p>
                </li>
              ))}
            </ul>
          )}

          {!loading && !error && nextCursor !== null && (
            <div className="mt-4">
              <Button variant="outline" onClick={() => void loadMore()}>
                Load more events
              </Button>
            </div>
          )}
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

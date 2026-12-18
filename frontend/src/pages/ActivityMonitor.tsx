import { useEffect, useMemo, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import {
  Loader2,
  Terminal,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  MessageSquare,
  Wrench,
  Layers,
  Footprints,
  Activity as ActivityIcon,
  ClipboardList,
} from 'lucide-react';
import type { WorkflowActivity } from '../api/types';
import { api } from '../api/client';
import { parseLiveEvent } from '../api/live-events';
import {
  buildFeedEntries,
  isExecutionRunning,
  mergeActivities,
  parseLiveActivity,
  parsePersistedActivity,
  formatTimestamp,
  MAX_RENDERED_ENTRIES,
  type ActivityEntryCategory,
  type ActivityTone,
} from './activity-feed';

type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

const RECONNECT_DELAY_MS = 2_000;
const HISTORY_LIMIT = 500;

function toneVariant(tone: ActivityTone): 'default' | 'secondary' | 'destructive' | 'info' | 'success' | 'warning' {
  switch (tone) {
    case 'info':
      return 'info';
    case 'success':
      return 'success';
    case 'warning':
      return 'warning';
    case 'destructive':
      return 'destructive';
    case 'secondary':
      return 'secondary';
    case 'neutral':
      return 'default';
  }
}

/**
 * One icon per entry class so agent messages, tool operations, stage/step
 * transitions and status events are distinguishable at a glance, independent
 * of the badge text. Decorative only (aria-hidden); the badge carries the
 * accessible label.
 */
function categoryIcon(category: ActivityEntryCategory) {
  switch (category) {
    case 'message':
      return <MessageSquare className="h-4 w-4" />;
    case 'tool':
      return <Wrench className="h-4 w-4" />;
    case 'stage':
      return <Layers className="h-4 w-4" />;
    case 'step':
      return <Footprints className="h-4 w-4" />;
    case 'status':
      return <ActivityIcon className="h-4 w-4" />;
    case 'task':
      return <ClipboardList className="h-4 w-4" />;
  }
}

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  connecting: 'Connecting…',
  connected: 'Live updates active',
  reconnecting: 'Reconnecting…',
  disconnected: 'Connection lost — retrying',
};

/**
 * The Workflow Monitor activity timeline.
 *
 * History comes from the persisted activity endpoint; live rows stream over
 * the shared `/api/events` SSE transport filtered to this execution. Both are
 * merged by activity id, so reconnect replay and reopening the dialog never
 * duplicate a row. Malformed events and rows are ignored, never rendered.
 */
export function ActivityMonitor({
  executionId,
  workflowId,
}: {
  executionId: string;
  workflowId: string;
}) {
  const [activities, setActivities] = useState<WorkflowActivity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [historyReloadKey, setHistoryReloadKey] = useState(0);

  // Entries are derived once per activities change; grouping is pure.
  const entries = useMemo(() => buildFeedEntries(activities), [activities]);
  const running = useMemo(() => isExecutionRunning(activities), [activities]);

  // One effect owns both the history load and the SSE subscription so the
  // initial fetch happens exactly once per execution.
  useEffect(() => {
    if (!executionId || !workflowId) {
      setLoading(false);
      return;
    }

    let disposed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;

    const loadHistory = async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await api.workflowExecutions.activity(workflowId, executionId, {
          limit: HISTORY_LIMIT,
        });
        if (disposed) return;
        const rows: WorkflowActivity[] = [];
        for (const item of data) {
          const parsed = parsePersistedActivity(item);
          if (parsed !== null) rows.push(parsed);
        }
        // Incoming persisted rows win over any live rows already rendered for
        // the same id; live-only rows survive the merge.
        setActivities((prev) => mergeActivities(prev, rows));
      } catch (err) {
        if (disposed) return;
        setError(err instanceof Error ? err.message : 'Failed to load activity history');
      } finally {
        if (!disposed) setLoading(false);
      }
    };

    void loadHistory();

    const connect = () => {
      if (disposed) return;
      const sse = new EventSource(
        `/api/events?live=1&executionId=${encodeURIComponent(executionId)}`,
      );
      source = sse;

      sse.onopen = () => {
        if (!disposed) setConnection('connected');
      };

      sse.onmessage = (event: MessageEvent<string>) => {
        if (disposed) return;
        try {
          const data = parseLiveEvent(JSON.parse(event.data));
          // Malformed frames are ignored; only this execution's activity rows
          // are rendered, and each payload is validated field by field.
          if (data === null) return;
          if (data.eventType !== 'workflow.activity' || data.aggregateId !== executionId) return;
          const activity = parseLiveActivity(data.payload, data.timestamp, executionId);
          if (activity === null) return;
          setActivities((prev) => mergeActivities(prev, [activity]));
        } catch {
          // Ignore malformed events instead of crashing the feed.
        }
      };

      sse.onerror = () => {
        if (disposed) return;
        // While the source is CONNECTING the browser retries by itself and
        // keeps the Last-Event-ID replay position. Once it is CLOSED the
        // browser stops retrying, so we must rebuild the source or the feed
        // stays dead forever. Replay dedup happens in mergeActivities.
        if (sse.readyState === EventSource.CLOSED) {
          setConnection('disconnected');
          sse.close();
          if (source === sse) source = null;
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, RECONNECT_DELAY_MS);
        } else {
          setConnection('reconnecting');
        }
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (source !== null) source.close();
    };
  }, [executionId, workflowId, historyReloadKey]);

  const toggleExpanded = (entryId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  };

  const renderedEntries =
    entries.length > MAX_RENDERED_ENTRIES ? entries.slice(entries.length - MAX_RENDERED_ENTRIES) : entries;
  const hiddenCount = entries.length - renderedEntries.length;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div>
          <CardTitle className="flex items-center gap-2">
            {running && <Loader2 className="h-4 w-4 animate-spin" data-testid="activity-running" />}
            Activity Timeline
          </CardTitle>
          <CardDescription data-testid="activity-connection">
            Execution {executionId.slice(0, 8)}… • {CONNECTION_LABEL[connection]}
          </CardDescription>
        </div>
        <Badge variant={running ? 'info' : 'secondary'} data-testid="activity-count">
          {activities.length} events
        </Badge>
      </CardHeader>
      <CardContent>
        {loading && activities.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground" data-testid="activity-loading">
            <Loader2 className="h-6 w-6 mx-auto mb-2 animate-spin" />
            Loading activity history...
          </div>
        ) : error !== null && entries.length === 0 ? (
          <div className="text-center py-8 text-destructive" data-testid="activity-error">
            <AlertCircle className="h-6 w-6 mx-auto mb-2" />
            <p className="mb-3">{error}</p>
            <Button variant="outline" size="sm" onClick={() => setHistoryReloadKey((key) => key + 1)}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="space-y-2 max-h-[500px] overflow-y-auto pr-2" data-testid="activity-feed">
            {hiddenCount > 0 && (
              <div className="text-center text-xs text-muted-foreground py-1" data-testid="activity-truncated">
                Showing the latest {renderedEntries.length} of {entries.length} entries
              </div>
            )}
            {renderedEntries.map((entry) => {
              const expanded = expandedIds.has(entry.id);
              return (
                <div
                  key={entry.id}
                  className="rounded-lg bg-muted/50 p-2 text-sm"
                  data-testid="activity-entry"
                  data-category={entry.category}
                  data-stage-index={entry.stageIndex}
                  data-timestamp={entry.timestamp}
                >
                  <div className="flex items-start gap-2">
                    <span className="font-mono text-xs text-muted-foreground pt-0.5 flex-none">
                      {formatTimestamp(entry.timestamp)}
                    </span>
                    {/* Badge, toggle and content share one flexible column. The
                        badge must never squeeze the content column: on narrow
                        viewports a long badge previously collapsed the text to
                        zero width. The column wraps internally instead. */}
                    <div className="flex-1 min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="flex-none text-muted-foreground"
                          aria-hidden="true"
                          data-testid="activity-entry-icon"
                        >
                          {categoryIcon(entry.category)}
                        </span>
                        <Badge
                          variant={toneVariant(entry.tone)}
                          className="max-w-full shrink-0"
                          data-testid="activity-entry-badge"
                        >
                          {entry.title}
                        </Badge>
                        <button
                          type="button"
                          className="flex-none text-muted-foreground hover:text-foreground"
                          aria-expanded={expanded}
                          aria-label={expanded ? 'Hide raw details' : 'Show raw details'}
                          onClick={() => toggleExpanded(entry.id)}
                          data-testid="activity-entry-toggle"
                        >
                          {expanded ? (
                            <ChevronDown className="h-4 w-4" />
                          ) : (
                            <ChevronRight className="h-4 w-4" />
                          )}
                        </button>
                      </div>
                      {entry.text !== undefined && (
                        <p
                          className={
                            expanded
                              ? 'whitespace-pre-wrap break-words'
                              : 'line-clamp-2 break-words text-muted-foreground'
                          }
                          data-testid="activity-entry-text"
                        >
                          {entry.text}
                        </p>
                      )}
                      {entry.detail !== undefined && (
                        <p className="text-xs text-muted-foreground break-words" data-testid="activity-entry-detail">
                          {entry.detail}
                        </p>
                      )}
                    </div>
                  </div>
                  {expanded && (
                    <pre
                      className="mt-2 max-h-40 overflow-auto rounded bg-muted p-2 text-xs"
                      data-testid="activity-entry-raw"
                    >
                      {JSON.stringify(entry.sourceRows, null, 2)}
                    </pre>
                  )}
                </div>
              );
            })}
            {entries.length === 0 && !loading && error === null && (
              <div className="text-center py-8 text-muted-foreground" data-testid="activity-empty">
                <Terminal className="h-6 w-6 mx-auto mb-2 opacity-50" />
                Waiting for agent activity...
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
import { useEffect, useState, useRef } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Loader2, Terminal, AlertCircle } from 'lucide-react';
import type {
  WorkflowActivity,
  WorkflowActivityKind,
  WorkflowActivityPayload,
} from '../api/types';
import { api } from '../api/client';
import { parseLiveEvent } from '../api/live-events';
import { isRecord, readNumber, readString } from '../utils/json';
import { displayText } from '../utils/display';

type ActivityKind = WorkflowActivityKind;

const ACTIVITY_KINDS = new Set<string>([
  'stage.started',
  'stage.completed',
  'stage.failed',
  'step.started',
  'step.completed',
  'text.delta',
  'text.completed',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'status',
]);

function isActivityKind(value: unknown): value is ActivityKind {
  return typeof value === 'string' && ACTIVITY_KINDS.has(value);
}

function parseTokens(value: unknown): WorkflowActivityPayload['tokens'] {
  if (!isRecord(value)) return undefined;
  const tokens: NonNullable<WorkflowActivityPayload['tokens']> = {};
  for (const key of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const) {
    const amount = readNumber(value, key);
    if (amount !== undefined) tokens[key] = amount;
  }
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}

function parseActivityPayload(value: unknown): WorkflowActivityPayload {
  if (!isRecord(value)) return {};
  return {
    stageName: readString(value, 'stageName'),
    agentId: readString(value, 'agentId'),
    taskId: readString(value, 'taskId'),
    step: readNumber(value, 'step'),
    finish: readString(value, 'finish'),
    tokens: parseTokens(value.tokens),
    text: readString(value, 'text'),
    tool: readString(value, 'tool'),
    toolCallId: readString(value, 'toolCallId'),
    durationMs: readNumber(value, 'durationMs'),
    status: readString(value, 'status'),
    attempt: readNumber(value, 'attempt'),
    error: readString(value, 'error'),
  };
}

function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleTimeString();
}

function activityKindBadgeVariant(kind: ActivityKind, _p?: WorkflowActivity['payload']): 'default' | 'destructive' | 'outline' | 'secondary' | 'success' | 'warning' | 'info' | null {
  switch (kind) {
    case 'stage.started':
    case 'stage.completed':
      return 'info';
    case 'stage.failed':
    case 'tool.failed':
      return 'destructive';
    case 'tool.started':
    case 'tool.completed':
      return 'secondary';
    default:
      return 'default';
  }
}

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
  const [sseConnection, setSseConnection] = useState<'connected' | 'disconnected'>('disconnected');
  const sseRef = useRef<EventSource | null>(null);
  
  const lastActivityRef = useRef<number>(0);

  useEffect(() => {
    if (!executionId) {
      setLoading(false);
      return;
    }

    // Initial load from API
    void loadActivities();

    // Subscribe to live SSE events for this execution
    const sse = new EventSource(
      `/api/events?live=1&executionId=${encodeURIComponent(executionId)}`
    );

    sseRef.current = sse;

    sse.onmessage = (event: MessageEvent<string>) => {
      try {
        const data = parseLiveEvent(JSON.parse(event.data));
        if (data === null) return;
        if (data.aggregateId === executionId && data.eventType === 'workflow.activity') {
          const activityId = data.payload.activityId;
          const stageIndex = data.payload.stageIndex;
          const kind = data.payload.kind;
          if (
            (typeof activityId !== 'string' && typeof activityId !== 'number') ||
            typeof stageIndex !== 'number' ||
            !isActivityKind(kind)
          ) {
            return;
          }

          const activity: WorkflowActivity = {
            id: String(activityId),
            executionId,
            stageIndex,
            kind,
            timestamp: data.timestamp,
            payload: parseActivityPayload(data.payload.payload),
          };
          
          const now = Date.now();
          if (now - lastActivityRef.current >= 1000) {
            setActivities((prev) => [...prev, activity]);
            lastActivityRef.current = now;
          }
        }
      } catch {
        // Ignore malformed events
      }
    };

    sse.onerror = () => {
      setSseConnection('disconnected');
      setLoading(false);
    };

    return () => {
      sse.close();
    };
  }, [executionId]);

  useEffect(() => {
    void loadActivities();
  }, [workflowId]);

  async function loadActivities() {
    try {
      setLoading(true);
      setError(null);
      const data = await api.workflowExecutions.activity(workflowId, executionId, { limit: 200 });
      setActivities(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load activity history');
    } finally {
      setLoading(false);
    }
  }

  const isRunning = activities.length > 0 && 
    activities[activities.length - 1].kind === 'stage.started' &&
    !activities.some(a => a.kind === 'stage.completed' || a.kind === 'stage.failed');

  const getHumanKind = (kind: ActivityKind, p: WorkflowActivity['payload']): string => {
    switch (kind) {
      case 'stage.started': return 'Stage Started';
      case 'stage.completed': return 'Stage Completed';
      case 'stage.failed': return 'Stage Failed';
      case 'step.started': return 'Step Started';
      case 'step.completed': return 'Step Completed';
      case 'text.delta': return 'Text Updated';
      case 'text.completed': return 'Text Complete';
      case 'tool.started': return `${displayText(p.tool, 'Tool')} Started`;
      case 'tool.completed': return `${displayText(p.tool, 'Tool')} Completed`;
      case 'tool.failed': return `${displayText(p.tool, 'Tool')} Failed`;
      case 'status': return `Status: ${p.status}`;
      default: return kind;
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div>
          <CardTitle className="flex items-center gap-2">
            {isRunning ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Live Activity
              </>
            ) : (
              'Activity History'
            )}
          </CardTitle>
          <CardDescription>
            Execution {executionId.slice(0, 8)}... • 
            {sseConnection === 'connected' && ' SSE connected'}
          </CardDescription>
        </div>
        <Badge variant={isRunning ? 'info' : 'secondary'}>
          {activities.length} events
        </Badge>
      </CardHeader>
      <CardContent>
        {loading && !error && activities.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground">
            <Loader2 className="h-6 w-6 mx-auto mb-2 animate-spin" />
            Loading activity history...
          </div>
        ) : error ? (
          <div className="text-center py-8 text-destructive">
            <AlertCircle className="h-6 w-6 mx-auto mb-2" />
            {error}
          </div>
        ) : (
          <div className="space-y-2 max-h-[500px] overflow-y-auto pr-2">
            {[...activities].reverse().map((activity) => (
              <div key={activity.id} className="flex items-start gap-3 p-2 rounded-lg bg-muted/50 text-sm">
                <Badge 
                  variant={activityKindBadgeVariant(activity.kind, activity.payload)} 
                  className="mt-0.5 flex-none shrink-0"
                >
                  {getHumanKind(activity.kind, activity.payload)}
                </Badge>
                <div className="flex-1 min-w-0">
                  <span className="font-mono text-xs text-muted-foreground mr-2">
                    {formatTimestamp(activity.timestamp)}
                  </span>
                  <span className="truncate">
                    {activity.kind === 'tool.started' || activity.kind === 'tool.completed' || activity.kind === 'tool.failed'
                      ? displayText(activity.payload.tool, 'Tool')
                      : activity.kind === 'text.delta'
                        ? displayText(activity.payload.text, 'Text updated...').slice(0, 60)
                        : activity.kind === 'status'
                          ? `Status: ${(activity.payload.status!)}`
                          : getHumanKind(activity.kind, activity.payload)
                    }
                  </span>
                </div>
              </div>
            ))}
            {activities.length === 0 && !loading && (
              <div className="text-center py-8 text-muted-foreground">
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

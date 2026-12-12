import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { AlertCircle, Activity, ArrowRight, Database, LayoutDashboard, RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import type {
  DiscoveryRun,
  ExecutionAnalytics,
  HealthResponse,
  Task,
  TaskState,
  TaskThroughputAnalytics,
} from '../api/types';
import {
  ACTIVE_STATES,
  ALL_TASK_STATES,
  BACKLOG_STATES,
  TASK_FETCH_LIMIT,
} from '../api/task-groups';
import { cn } from '../theme/hooks';

/**
 * Overview reads four authoritative sources, all through existing endpoints:
 *   - GET /api/analytics/tasks      → all-time state snapshot + window throughput
 *   - GET /api/analytics/executions → workflow execution totals for the window
 *   - GET /api/tasks                → recent task rows
 *   - GET /api/executions           → discovery runs (a different domain from
 *                                     workflow executions, so it is labelled separately)
 *
 * Every number on the page is labelled with the window it covers. Counters that
 * could not be loaded render as "—" instead of 0, because 0 looks like a real
 * measurement of an empty store.
 */
const DAY_MS = 86_400_000;
const ANALYSIS_WINDOW_DAYS = 7;

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' | 'info';

const taskStateColors: Record<TaskState, BadgeVariant> = {
  DISCOVERED: 'info',
  BACKLOG: 'info',
  READY: 'info',
  IN_PROGRESS: 'warning',
  REVIEW: 'info',
  VERIFYING: 'secondary',
  BLOCKED: 'destructive',
  FAILED: 'destructive',
  DONE: 'success',
};

const ALL_STATES = ALL_TASK_STATES;

// State groups come from api/task-groups.ts so Overview and Backlog count the
// same disjoint partition of the lifecycle.

interface Snapshot {
  fetchedAt: number;
  tasks: Task[];
  taskTotal: number;
  tasksComplete: boolean;
  throughput: TaskThroughputAnalytics | null;
  executions: ExecutionAnalytics | null;
  runs: DiscoveryRun[];
  health: HealthResponse | null;
  errors: string[];
}

function stateCount(snapshot: Record<string, number> | null, states: readonly TaskState[]): number | null {
  if (snapshot === null) return null;
  return states.reduce((sum, state) => sum + (snapshot[state] ?? 0), 0);
}

function formatDuration(ms: number | null): string {
  if (ms === null || ms < 0) return '—';
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function formatRate(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`;
}

function formatCount(value: number | null): string {
  return value === null ? '—' : String(value);
}

/**
 * The headline has to match the data inside the card. A health response that
 * reaches the server but reports a disconnected database is degraded, not
 * operational, and calling it "All Systems Operational" contradicts the
 * "Disconnected" badge three lines below it.
 */
function healthHeadline(health: HealthResponse | null, initialLoading: boolean): string {
  if (initialLoading) return 'Checking system health…';
  if (health === null) return 'System health unavailable';
  return health.healthy ? 'All Systems Operational' : 'System Degraded';
}

function runDuration(run: DiscoveryRun): string {
  if (run.finishedAt === null || run.finishedAt === undefined) {
    // A run that has not finished has no duration; reporting "0s" would be a
    // fabricated measurement.
    return run.status === 'running' ? 'in progress' : 'no end time recorded';
  }
  return formatDuration(run.finishedAt - run.startedAt);
}

export function OverviewPage() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);

    // One refresh cycle fills every card, so no card can show values from a
    // different point in time than another.
    const to = new Date();
    const from = new Date(to.getTime() - ANALYSIS_WINDOW_DAYS * DAY_MS);
    const range = { from: from.toISOString(), to: to.toISOString() };

    const [tasksResult, throughputResult, executionsResult, runsResult, healthResult] = await Promise.allSettled([
      api.tasks.list({ limit: TASK_FETCH_LIMIT, offset: 0 }),
      api.analytics.tasks(range),
      api.analytics.executions(range),
      api.executions.list(),
      api.health.get(),
    ]);

    const errors: string[] = [];
    const recordError = (result: PromiseRejectedResult, fallback: string) => {
      errors.push(
        result.reason instanceof Error ? `${fallback}: ${result.reason.message}` : `${fallback}: request failed`,
      );
    };

    const tasks = tasksResult.status === 'fulfilled' ? tasksResult.value : null;
    if (tasksResult.status === 'rejected') recordError(tasksResult, 'Task list unavailable');

    const throughput = throughputResult.status === 'fulfilled' ? throughputResult.value : null;
    if (throughputResult.status === 'rejected') recordError(throughputResult, 'Task counts unavailable');

    const executions = executionsResult.status === 'fulfilled' ? executionsResult.value : null;
    if (executionsResult.status === 'rejected') recordError(executionsResult, 'Workflow execution metrics unavailable');

    const runs = runsResult.status === 'fulfilled' ? runsResult.value : [];
    if (runsResult.status === 'rejected') recordError(runsResult, 'Discovery runs unavailable');

    const health = healthResult.status === 'fulfilled' ? healthResult.value : null;
    if (healthResult.status === 'rejected') recordError(healthResult, 'System health unavailable');

    setSnapshot({
      fetchedAt: Date.now(),
      tasks: tasks?.items ?? [],
      taskTotal: tasks?.total ?? 0,
      tasksComplete: tasks ? tasks.items.length >= tasks.total : false,
      throughput,
      executions,
      runs,
      health,
      errors,
    });
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const statusSnapshot = snapshot?.throughput?.totals.currentStatusSnapshot ?? null;
  const totalTasks = snapshot?.throughput?.totals.allTasks ?? null;
  const throughputTotals = snapshot?.throughput?.totals ?? null;
  const throughputLimitations = snapshot?.throughput?.limitations ?? [];
  const initialLoading = loading && snapshot === null;
  const inBacklog = stateCount(statusSnapshot, BACKLOG_STATES);
  const inProgress = stateCount(statusSnapshot, ACTIVE_STATES);
  const blocked = stateCount(statusSnapshot, ['BLOCKED']);
  const failed = stateCount(statusSnapshot, ['FAILED']);
  const completed = stateCount(statusSnapshot, ['DONE']);

  const recentTasks = [...(snapshot?.tasks ?? [])].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  ).slice(0, 5);

  const executionTotals = snapshot?.executions?.totals ?? null;

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold tracking-tight bg-background">Overview</h1>
          <p className="text-muted-foreground mt-1">
            Task pipeline status, workflow executions and system health
          </p>
        </div>
        <div className="flex items-center gap-2">
          {snapshot && (
            <span className="text-xs text-muted-foreground" data-testid="overview-updated">
              Updated {new Date(snapshot.fetchedAt).toLocaleTimeString()}
            </span>
          )}
          <Button variant="outline" onClick={() => void load()} aria-label="Refresh overview data">
            <RefreshCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
          <Link to="/backlog">
            <Button>
              View All Tasks
              <ArrowRight className="ml-2 h-4 w-4" />
            </Button>
          </Link>
        </div>
      </div>

      {snapshot && snapshot.errors.length > 0 && (
        <div
          className="rounded-lg border border-yellow-500/50 bg-yellow-500/10 p-4 text-sm"
          data-testid="overview-partial"
          role="status"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4" />
              <span>{snapshot.errors.join(' · ')}</span>
            </div>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        </div>
      )}

      {/* Health Status Card */}
      <Card data-testid="overview-health">
        <CardHeader>
          <CardDescription>System Health</CardDescription>
          <CardTitle className="flex items-center gap-2">
            <Activity className="h-5 w-5" />
            {healthHeadline(snapshot?.health ?? null, initialLoading)}
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-3">
          {snapshot?.health === null ? (
            <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
              The health endpoint could not be reached, so no health value is shown.
            </div>
          ) : (
            <>
              <div className="rounded-lg bg-muted/50 p-4">
                <div className="text-sm text-muted-foreground">Database</div>
                <div className="mt-1 flex items-center gap-2">
                  <Badge variant={snapshot?.health?.databaseConnected ? 'success' : 'destructive'}>
                    {snapshot?.health?.databaseConnected ? 'Connected' : 'Disconnected'}
                  </Badge>
                </div>
              </div>
              <div className="rounded-lg bg-muted/50 p-4">
                <div className="text-sm text-muted-foreground">Migrations applied</div>
                <div className="mt-1 text-2xl font-bold">{formatCount(snapshot?.health?.migrationCount ?? null)}</div>
              </div>
              <div className="rounded-lg bg-muted/50 p-4">
                <div className="text-sm text-muted-foreground">Last health check</div>
                <div className="mt-1 text-sm font-medium">
                  {snapshot?.fetchedAt ? new Date(snapshot.fetchedAt).toLocaleString() : '—'}
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Stats Grid — all-time task state counts */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-6" data-testid="overview-stats">
        <StatCard
          title="Total tasks"
          value={formatCount(totalTasks)}
          icon={<LayoutDashboard className="h-4 w-4" />}
          caption="all time"
        />
        <StatCard
          title="In backlog"
          value={formatCount(inBacklog)}
          icon={<Database className="h-4 w-4" />}
          caption="Discovered + Backlog + Ready"
        />
        <StatCard
          title="In progress"
          value={formatCount(inProgress)}
          icon={<Activity className="h-4 w-4" />}
          variant="warning"
          caption="In Progress + Review + Verifying"
        />
        <StatCard
          title="Blocked"
          value={formatCount(blocked)}
          icon={<AlertCircle className="h-4 w-4" />}
          caption="needs attention"
        />
        <StatCard
          title="Failed"
          value={formatCount(failed)}
          icon={<AlertCircle className="h-4 w-4" />}
          variant="destructive"
          caption="last transition failed"
        />
        <StatCard
          title="Completed"
          value={formatCount(completed)}
          icon={<Activity className="h-4 w-4" />}
          variant="success"
          caption="state DONE"
        />
      </div>

      {/* State breakdown — the same snapshot, split per state */}
      <Card data-testid="overview-state-breakdown">
        <CardHeader>
          <CardDescription>Workflow state breakdown</CardDescription>
          <CardTitle>Tasks per state</CardTitle>
        </CardHeader>
        <CardContent>
          {statusSnapshot === null ? (
            <p className="text-sm text-muted-foreground">
              Task state counts are unavailable, so no per-state numbers are shown.
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {ALL_STATES.map((state) => (
                <span key={state} className="flex items-center gap-2" data-testid={`overview-state-${state.toLowerCase().replace(/_/g, '-')}`}>
                  <Badge variant={taskStateColors[state]}>{state.replace(/_/g, ' ')}</Badge>
                  <span className="text-sm font-medium">{statusSnapshot[state] ?? 0}</span>
                </span>
              ))}
              <span className="text-xs text-muted-foreground ml-auto">
                States add up to {ALL_STATES.reduce((sum, state) => sum + (statusSnapshot[state] ?? 0), 0)} of{' '}
                {formatCount(totalTasks)} tasks
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Main Content Grid */}
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2" data-testid="overview-recent-tasks">
          <CardHeader>
            <CardDescription>Recent tasks</CardDescription>
            <CardTitle>Latest activity</CardTitle>
          </CardHeader>
          <CardContent>
            {loading && !snapshot ? (
              <div className="space-y-4">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="animate-pulse space-y-2">
                    <div className="h-4 w-3/4 bg-muted rounded" />
                    <div className="h-3 w-1/2 bg-muted rounded" />
                  </div>
                ))}
              </div>
            ) : recentTasks.length === 0 ? (
              <EmptyState message="No tasks yet" description="Create your first task to get started" />
            ) : (
              <div className="space-y-3">
                {recentTasks.map((task) => (
                  <TaskRow key={task.id} task={task} />
                ))}
              </div>
            )}
            {snapshot && !snapshot.tasksComplete && snapshot.tasks.length > 0 && (
              <p className="text-xs text-muted-foreground mt-3" data-testid="overview-task-truncation">
                Only the first {snapshot.tasks.length} of {snapshot.taskTotal} tasks were returned by the task
                endpoint, so this list may not include the newest ones.
              </p>
            )}
          </CardContent>
        </Card>

        <Card data-testid="overview-executions">
          <CardHeader>
            <CardDescription>Workflow executions · last {ANALYSIS_WINDOW_DAYS} days</CardDescription>
            <CardTitle>Execution summary</CardTitle>
          </CardHeader>
          <CardContent>
            {loading && !snapshot ? (
              <div className="space-y-4">
                {[1, 2].map((i) => (
                  <div key={i} className="animate-pulse space-y-2">
                    <div className="h-4 w-3/4 bg-muted rounded" />
                    <div className="h-3 w-1/2 bg-muted rounded" />
                  </div>
                ))}
              </div>
            ) : executionTotals === null ? (
              <p className="text-sm text-muted-foreground">
                Workflow execution metrics could not be loaded, so no execution counts are shown.
              </p>
            ) : executionTotals.total === 0 ? (
              <EmptyState
                message="No executions in this window"
                description="Start a workflow run to populate execution history."
                action={
                  <Link to="/executions">
                    <Button variant="outline">View Executions</Button>
                  </Link>
                }
              />
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div data-testid="overview-exec-total">
                    <div className="text-xs text-muted-foreground">Total runs</div>
                    <div className="font-semibold">{executionTotals.total}</div>
                  </div>
                  <div data-testid="overview-exec-running">
                    <div className="text-xs text-muted-foreground">Running now</div>
                    <div className="font-semibold">{executionTotals.running}</div>
                  </div>
                  <div data-testid="overview-exec-completed">
                    <div className="text-xs text-muted-foreground">Completed</div>
                    <div className="font-semibold">{executionTotals.completed}</div>
                  </div>
                  <div data-testid="overview-exec-failed">
                    <div className="text-xs text-muted-foreground">Failed</div>
                    <div className="font-semibold">{executionTotals.failed}</div>
                  </div>
                  <div data-testid="overview-exec-cancelled">
                    <div className="text-xs text-muted-foreground">Cancelled</div>
                    <div className="font-semibold">{executionTotals.cancelled}</div>
                  </div>
                  <div data-testid="overview-exec-success-rate">
                    <div className="text-xs text-muted-foreground">Success rate</div>
                    <div className="font-semibold">{formatRate(executionTotals.successRate)}</div>
                  </div>
                  <div data-testid="overview-exec-avg-duration">
                    <div className="text-xs text-muted-foreground">Average duration</div>
                    <div className="font-semibold">{formatDuration(executionTotals.averageDurationMs)}</div>
                  </div>
                  <div data-testid="overview-exec-retried">
                    <div className="text-xs text-muted-foreground">Runs with retries</div>
                    <div className="font-semibold">{executionTotals.retriedExecutions}</div>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  Success rate is computed over finished runs only ({executionTotals.finishedExecutions} finished of{' '}
                  {executionTotals.total}); running executions have no outcome yet.
                </p>
                <Link to="/executions">
                  <Button variant="outline" size="sm">
                    <ArrowRight className="mr-2 h-4 w-4" />
                    Execution history
                  </Button>
                </Link>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Discovery runs: a separate domain from workflow executions */}
      <Card data-testid="overview-discovery-runs">
        <CardHeader>
          <CardDescription>Discovery runs (separate from workflow executions)</CardDescription>
          <CardTitle>Recent discovery runs</CardTitle>
        </CardHeader>
        <CardContent>
          {initialLoading ? (
            <div className="space-y-3">
              {[1, 2].map((i) => (
                <div key={i} className="animate-pulse space-y-2">
                  <div className="h-4 w-3/4 bg-muted rounded" />
                  <div className="h-3 w-1/2 bg-muted rounded" />
                </div>
              ))}
            </div>
          ) : snapshot === null || snapshot.runs.length === 0 ? (
            <EmptyState
              message="No discovery runs recorded"
              description="Run a discovery cycle to see proposal and acceptance counts here."
            />
          ) : (
            <div className="space-y-3">
              {snapshot.runs.slice(0, 5).map((run) => (
                <div key={run.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
                  <div className="min-w-0">
                    <div className="font-medium">{run.id}</div>
                    <div className="text-xs text-muted-foreground">
                      {run.areasCompleted}/{run.areasTotal} areas
                      {run.rawProposals > 0 ? ` · ${run.accepted} accepted, ${run.rejected} rejected` : ''}
                      {run.error ? ` · ${run.error}` : ''}
                    </div>
                    <div className="text-xs text-muted-foreground mt-1">
                      started {new Date(run.startedAt).toLocaleString()}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge
                      variant={
                        run.status === 'completed'
                          ? 'success'
                          : run.status === 'failed'
                            ? 'destructive'
                            : run.status === 'running'
                              ? 'warning'
                              : 'secondary'
                      }
                    >
                      {run.status}
                    </Badge>
                    <span className="text-xs text-muted-foreground">{runDuration(run)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Throughput card: window-scoped task flow */}
      <Card data-testid="overview-throughput">
        <CardHeader>
          <CardDescription>Task throughput · last {ANALYSIS_WINDOW_DAYS} days</CardDescription>
          <CardTitle>Flow in the selected window</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-4">
          {initialLoading ? (
            <div className="space-y-3 md:col-span-4">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="animate-pulse h-4 w-1/2 bg-muted rounded" />
              ))}
            </div>
          ) : throughputTotals === null ? (
            <p className="text-sm text-muted-foreground">
              Throughput metrics are unavailable, so no window figures are shown.
            </p>
          ) : (
            <>
              <div className="rounded-lg bg-muted/50 p-4" data-testid="overview-created-in-window">
                <div className="text-sm text-muted-foreground">Created in window</div>
                <div className="mt-1 text-2xl font-bold">
                  {formatCount(throughputTotals.createdInRange)}
                </div>
              </div>
              <div className="rounded-lg bg-muted/50 p-4" data-testid="overview-completed-in-window">
                <div className="text-sm text-muted-foreground">Completed in window</div>
                <div className="mt-1 text-2xl font-bold">
                  {formatCount(throughputTotals.completedInRange)}
                </div>
              </div>
              <div className="rounded-lg bg-muted/50 p-4" data-testid="overview-avg-completion">
                <div className="text-sm text-muted-foreground">Average completion time</div>
                <div className="mt-1 text-2xl font-bold">
                  {formatDuration(throughputTotals.averageCompletionDurationMs)}
                </div>
              </div>
              <div className="rounded-lg bg-muted/50 p-4" data-testid="overview-open-tasks">
                <div className="text-sm text-muted-foreground">Open tasks right now</div>
                <div className="mt-1 text-2xl font-bold">{formatCount(throughputTotals.backlogNow)}</div>
              </div>
              {throughputLimitations.length > 0 && (
                <p className="text-xs text-muted-foreground md:col-span-4" data-testid="overview-limitations">
                  {throughputLimitations.join(' ')}
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

interface StatCardProps {
  title: string;
  value: number | string;
  icon: React.ReactNode;
  caption?: string;
  variant?: 'default' | 'warning' | 'success' | 'destructive';
}

function StatCard({ title, value, icon, caption, variant = 'default' }: StatCardProps) {
  const variantClasses = {
    default: 'bg-background',
    warning: 'bg-yellow-500/10 text-yellow-500 dark:bg-yellow-500/20',
    success: 'bg-green-500/10 text-green-500 dark:bg-green-500/20',
    destructive: 'bg-red-500/10 text-red-500 dark:bg-red-500/20',
  } as const;

  return (
    <Card data-testid={`overview-stat-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}>
      <CardContent className="pt-6">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm text-muted-foreground">{title}</p>
            <p className="text-2xl font-bold mt-1">{value}</p>
            {caption && <p className="text-xs text-muted-foreground mt-1">{caption}</p>}
          </div>
          <div className={cn('rounded-lg p-3', variantClasses[variant])}>
            {icon}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function TaskRow({ task }: { task: Task }) {
  const state = task.state as TaskState;

  return (
    <div
      className="flex items-center justify-between rounded-lg border p-3 hover:bg-accent/30 transition-colors cursor-pointer"
      data-testid="overview-recent-task"
    >
      <div className="flex-1 min-w-0">
        <div className="font-medium truncate">{task.title}</div>
        <div className="text-xs text-muted-foreground">
          created {new Date(task.createdAt).toLocaleString()}
        </div>
      </div>
      <Badge variant={taskStateColors[state] ?? 'secondary'} className="ml-4">
        {state.replace(/_/g, ' ')}
      </Badge>
    </div>
  );
}

function EmptyState({
  message,
  description,
  action,
}: {
  message: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-8 text-center">
      <div className="rounded-full bg-muted p-4 mb-4">
        <LayoutDashboard className="h-8 w-8 text-muted-foreground" />
      </div>
      <p className="font-medium">{message}</p>
      {description && <p className="text-sm text-muted-foreground mt-1">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

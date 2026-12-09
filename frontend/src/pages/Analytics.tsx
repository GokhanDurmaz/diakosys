import { useCallback, useEffect, useState } from 'react';
import ReactECharts from 'echarts-for-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { AlertCircle, Loader2 } from 'lucide-react';
import { api } from '../api/client';
import { useTheme } from '../theme/ThemeProvider';
import type {
  ExecutionAnalytics,
  TaskThroughputAnalytics,
  AgentPerformanceAnalytics,
} from '../api/types';

type RangePreset = '24h' | '7d' | '30d' | 'custom';

interface DateRange {
  from: string;
  to: string;
  interval: 'hour' | 'day';
  preset: RangePreset;
}

const DAY_MS = 86_400_000;

function presetRange(preset: RangePreset, customFrom: string, customTo: string): DateRange {
  const now = Date.now();
  if (preset === '24h') {
    return { from: new Date(now - DAY_MS).toISOString(), to: new Date(now).toISOString(), interval: 'hour', preset };
  }
  if (preset === '7d') {
    return { from: new Date(now - 7 * DAY_MS).toISOString(), to: new Date(now).toISOString(), interval: 'day', preset };
  }
  if (preset === '30d') {
    return { from: new Date(now - 30 * DAY_MS).toISOString(), to: new Date(now).toISOString(), interval: 'day', preset };
  }
  // Custom range: date inputs are interpreted as UTC boundaries. The `to`
  // day is inclusive, so we extend it to 23:59:59.999Z (the API range is
  // half-open [from, to)).
  const from = customFrom ? new Date(`${customFrom}T00:00:00Z`).toISOString() : new Date(now - 30 * DAY_MS).toISOString();
  const to = customTo ? new Date(`${customTo}T23:59:59.999Z`).toISOString() : new Date(now).toISOString();
  return { from, to, interval: 'day', preset };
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
  if (rate === null) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

function shortDate(iso: string, withTime: boolean): string {
  const date = new Date(iso);
  if (withTime) {
    return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' });
  }
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * Chart colours are read from the active CSS theme variables so the charts
 * stay legible in both the dark and light themes instead of hardcoding
 * light-mode ink. The `theme` argument supplies matching fallbacks when the
 * CSS variables cannot be read.
 */
function chartTheme(theme: 'dark' | 'light'): { ink: string; muted: string; grid: string } {
  const fallback = theme === 'dark'
    ? { ink: '#f3f4f6', muted: '#9ca3af', grid: '#374151' }
    : { ink: '#111827', muted: '#6b7280', grid: '#d1d5db' };
  const root = typeof window === 'undefined' ? null : window.document.documentElement;
  const read = (name: string, value: string): string => {
    if (!root) return value;
    const raw = getComputedStyle(root).getPropertyValue(name).trim();
    return raw ? `hsl(${raw})` : value;
  };
  return {
    ink: read('--foreground', fallback.ink),
    muted: read('--muted-foreground', fallback.muted),
    grid: read('--border', fallback.grid),
  };
}

function durationSeries(trend: Array<{ averageDurationMs: number | null }>): Array<number | null> {
  // Average durations are reported in ms; the axis is in seconds for legibility.
  return trend.map((point) => (point.averageDurationMs === null ? null : Math.round(point.averageDurationMs / 100) / 10));
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border bg-card p-4" data-testid={`analytics-stat-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`}>
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold mt-1">{value}</div>
      {hint && <div className="text-xs text-muted-foreground mt-1">{hint}</div>}
    </div>
  );
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 flex items-center justify-between gap-4">
      <div className="flex items-center gap-2 text-sm text-destructive">
        <AlertCircle className="h-4 w-4" />
        <span>{message}</span>
      </div>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function LoadingState({ label }: { label: string }) {
  return (
    <div className="rounded-lg border bg-muted/50 p-6 flex items-center justify-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      Loading {label}…
    </div>
  );
}

function EmptyState({ label }: { label: string }) {
  return (
    <div className="rounded-lg border bg-muted/50 p-6 text-center text-sm text-muted-foreground">
      {label}
    </div>
  );
}

export function AnalyticsPage() {
  const { resolvedTheme } = useTheme();
  const [preset, setPreset] = useState<RangePreset>('30d');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [range, setRange] = useState<DateRange>(() => presetRange('30d', '', ''));

  const [executions, setExecutions] = useState<ExecutionAnalytics | null>(null);
  const [executionsError, setExecutionsError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<TaskThroughputAnalytics | null>(null);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentPerformanceAnalytics | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (dateRange: DateRange) => {
    setLoading(true);
    const params = { from: dateRange.from, to: dateRange.to, interval: dateRange.interval };
    const [execResult, taskResult, agentResult] = await Promise.allSettled([
      api.analytics.executions(params),
      api.analytics.tasks(params),
      api.analytics.agents(params),
    ]);
    if (execResult.status === 'fulfilled') {
      setExecutions(execResult.value);
      setExecutionsError(null);
    } else {
      setExecutions(null);
      setExecutionsError(execResult.reason instanceof Error ? execResult.reason.message : 'Failed to load execution metrics');
    }
    if (taskResult.status === 'fulfilled') {
      setTasks(taskResult.value);
      setTasksError(null);
    } else {
      setTasks(null);
      setTasksError(taskResult.reason instanceof Error ? taskResult.reason.message : 'Failed to load task throughput');
    }
    if (agentResult.status === 'fulfilled') {
      setAgents(agentResult.value);
      setAgentsError(null);
    } else {
      setAgents(null);
      setAgentsError(agentResult.reason instanceof Error ? agentResult.reason.message : 'Failed to load agent performance');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load(range);
  }, [range, load]);

  const applyPreset = (next: RangePreset) => {
    const nextRange = presetRange(next, customFrom, customTo);
    setPreset(next);
    setRange(nextRange);
  };

  const applyCustom = () => {
    const nextRange = presetRange('custom', customFrom, customTo);
    setPreset('custom');
    setRange(nextRange);
  };

  const theme = chartTheme(resolvedTheme);

  const executionChartOption = executions
    ? {
        backgroundColor: 'transparent',
        grid: { left: 48, right: 48, top: 24, bottom: 40 },
        xAxis: {
          type: 'category',
          data: executions.trend.map((point) => shortDate(point.bucketStart, executions.interval === 'hour')),
          axisLabel: { fontSize: 11, color: theme.muted },
          axisLine: { lineStyle: { color: theme.grid } },
        },
        yAxis: [
          {
            type: 'value',
            minInterval: 1,
            name: 'Executions',
            nameTextStyle: { color: theme.muted, fontSize: 11 },
            axisLabel: { fontSize: 11, color: theme.muted },
            splitLine: { lineStyle: { color: theme.grid } },
          },
          {
            type: 'value',
            name: 'Avg duration (s)',
            nameTextStyle: { color: theme.muted, fontSize: 11 },
            axisLabel: { fontSize: 11, color: theme.muted },
            splitLine: { show: false },
          },
        ],
        tooltip: { trigger: 'axis' },
        legend: { data: ['Completed', 'Failed', 'Cancelled', 'Avg duration'], bottom: 0, textStyle: { color: theme.ink } },
        series: [
          { name: 'Completed', type: 'bar', stack: 'exec', data: executions.trend.map((p) => p.completed), color: '#16a34a' },
          { name: 'Failed', type: 'bar', stack: 'exec', data: executions.trend.map((p) => p.failed), color: '#dc2626' },
          { name: 'Cancelled', type: 'bar', stack: 'exec', data: executions.trend.map((p) => p.cancelled), color: '#6b7280' },
          {
            name: 'Avg duration',
            type: 'line',
            yAxisIndex: 1,
            data: durationSeries(executions.trend),
            color: '#2563eb',
            connectNulls: false,
          },
        ],
      }
    : null;

  const taskChartOption = tasks
    ? {
        backgroundColor: 'transparent',
        grid: { left: 40, right: 16, top: 24, bottom: 40 },
        xAxis: {
          type: 'category',
          data: tasks.trend.map((point) => shortDate(point.bucketStart, tasks.interval === 'hour')),
          axisLabel: { fontSize: 11, color: theme.muted },
          axisLine: { lineStyle: { color: theme.grid } },
        },
        yAxis: {
          type: 'value',
          minInterval: 1,
          axisLabel: { fontSize: 11, color: theme.muted },
          splitLine: { lineStyle: { color: theme.grid } },
        },
        tooltip: { trigger: 'axis' },
        legend: { data: ['Created', 'Completed', 'Backlog'], bottom: 0, textStyle: { color: theme.ink } },
        series: [
          { name: 'Created', type: 'bar', data: tasks.trend.map((p) => p.created), color: '#2563eb' },
          { name: 'Completed', type: 'bar', data: tasks.trend.map((p) => p.completed), color: '#16a34a' },
          { name: 'Backlog', type: 'line', data: tasks.trend.map((p) => p.backlogAtBucketEnd), color: '#f59e0b' },
        ],
      }
    : null;

  // Stacked agent activity: the busiest agents, one series per agent.
  const agentPalette = ['#2563eb', '#16a34a', '#f59e0b', '#8b5cf6', '#0891b2', '#dc2626'];
  const agentChartOption =
    agents && agents.agents.length > 0
      ? {
          backgroundColor: 'transparent',
          grid: { left: 40, right: 16, top: 24, bottom: 40 },
          xAxis: {
            type: 'category',
            data: agents.agents[0]?.activity.map((point) => shortDate(point.bucketStart, agents.interval === 'hour')) ?? [],
            axisLabel: { fontSize: 11, color: theme.muted },
            axisLine: { lineStyle: { color: theme.grid } },
          },
          yAxis: {
            type: 'value',
            minInterval: 1,
            name: 'Stage executions',
            nameTextStyle: { color: theme.muted, fontSize: 11 },
            axisLabel: { fontSize: 11, color: theme.muted },
            splitLine: { lineStyle: { color: theme.grid } },
          },
          tooltip: { trigger: 'axis' },
          legend: {
            data: agents.agents.slice(0, agentPalette.length).map((agent) => agent.agentId),
            bottom: 0,
            textStyle: { color: theme.ink },
          },
          series: agents.agents.slice(0, agentPalette.length).map((agent, index) => ({
            name: agent.agentId,
            type: 'bar',
            stack: 'agent',
            data: agent.activity.map((point) => point.stages),
            color: agentPalette[index],
          })),
        }
      : null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Analytics</h1>
        <p className="text-muted-foreground mt-1">
          Execution metrics, task throughput and agent performance from persisted lifecycle data.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Date range filter">
        <Button variant={preset === '24h' ? 'default' : 'outline'} size="sm" onClick={() => applyPreset('24h')}>
          Last 24h
        </Button>
        <Button variant={preset === '7d' ? 'default' : 'outline'} size="sm" onClick={() => applyPreset('7d')}>
          Last 7 days
        </Button>
        <Button variant={preset === '30d' ? 'default' : 'outline'} size="sm" onClick={() => applyPreset('30d')}>
          Last 30 days
        </Button>
        <label className="text-sm text-muted-foreground">
          From
          <input
            type="date"
            value={customFrom}
            onChange={(event) => setCustomFrom(event.target.value)}
            className="ml-1 rounded-md border bg-background px-2 py-1"
            aria-label="Custom range start date (UTC)"
          />
        </label>
        <label className="text-sm text-muted-foreground">
          To
          <input
            type="date"
            value={customTo}
            onChange={(event) => setCustomTo(event.target.value)}
            className="ml-1 rounded-md border bg-background px-2 py-1"
            aria-label="Custom range end date (UTC)"
          />
        </label>
        <Button variant="outline" size="sm" onClick={applyCustom}>
          Apply
        </Button>
        <span className="text-xs text-muted-foreground">
          Range: {new Date(range.from).toLocaleString()} — {new Date(range.to).toLocaleString()} (boundaries stored in UTC)
        </span>
      </div>

      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="executions">Executions</TabsTrigger>
          <TabsTrigger value="tasks">Task Throughput</TabsTrigger>
          <TabsTrigger value="agents">Agents</TabsTrigger>
        </TabsList>

        <TabsContent value="overview">
          <div className="grid gap-4">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <StatCard
                label="Executions"
                value={loading ? '…' : executions ? String(executions.totals.total) : '—'}
                hint={executions ? `${executions.totals.running} running` : undefined}
              />
              <StatCard
                label="Success rate"
                value={loading ? '…' : executions ? formatRate(executions.totals.successRate) : '—'}
                hint={executions ? `${executions.totals.completed} completed / ${executions.totals.finishedExecutions} finished` : undefined}
              />
              <StatCard
                label="Avg execution duration"
                value={loading ? '…' : executions ? formatDuration(executions.totals.averageDurationMs) : '—'}
                hint={executions ? `${executions.totals.retriedExecutions} executions retried (${executions.totals.totalRetryAttempts} attempts)` : undefined}
              />
              <StatCard
                label="Backlog now"
                value={loading ? '…' : tasks ? String(tasks.totals.backlogNow) : '—'}
                hint={tasks ? `${tasks.totals.createdInRange} created in range` : undefined}
              />
            </div>

            {executionsError && <ErrorState message={`Executions: ${executionsError}`} onRetry={() => void load(range)} />}
            {tasksError && <ErrorState message={`Tasks: ${tasksError}`} onRetry={() => void load(range)} />}

            {loading ? (
              <LoadingState label="analytics" />
            ) : (
              <Card>
                <CardHeader>
                  <CardTitle>Execution trend</CardTitle>
                  <CardDescription>Executions per bucket by outcome ({executions?.interval ?? 'day'})</CardDescription>
                </CardHeader>
                <CardContent>
                  {executions && !executionsError ? (
                    executions.totals.total === 0 ? (
                      <EmptyState label="No executions recorded in this range." />
                    ) : (
                      <div data-testid="analytics-execution-chart">
                        <ReactECharts
                          option={executionChartOption ?? {}}
                          notMerge
                          style={{ height: 260 }}
                          aria-label={`Bar chart of executions per ${executions.interval} in the selected range`}
                        />
                      </div>
                    )
                  ) : null}
                </CardContent>
              </Card>
            )}
          </div>
        </TabsContent>

        <TabsContent value="executions">
          <div className="grid gap-4">
            {loading ? (
              <LoadingState label="execution metrics" />
            ) : executionsError ? (
              <ErrorState message={executionsError} onRetry={() => void load(range)} />
            ) : executions && executions.totals.total === 0 ? (
              <EmptyState label="No executions recorded in this range." />
            ) : executions ? (
              <>
                <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
                  <StatCard label="Total" value={String(executions.totals.total)} />
                  <StatCard label="Running" value={String(executions.totals.running)} />
                  <StatCard label="Completed" value={String(executions.totals.completed)} />
                  <StatCard label="Failed" value={String(executions.totals.failed)} />
                  <StatCard label="Cancelled" value={String(executions.totals.cancelled)} />
                  <StatCard
                    label="Success rate"
                    value={formatRate(executions.totals.successRate)}
                    hint="Success/failure rates use finished executions as the denominator."
                  />
                </div>
                <Card>
                  <CardHeader>
                    <CardTitle>Duration & retries</CardTitle>
                    <CardDescription>
                      Stage retries stay inside a single execution; they are not counted as extra executions.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="grid grid-cols-2 md:grid-cols-3 gap-3">
                    <StatCard label="Average duration" value={formatDuration(executions.totals.averageDurationMs)} />
                    <StatCard label="Executions with retries" value={String(executions.totals.retriedExecutions)} />
                    <StatCard label="Total retry attempts" value={String(executions.totals.totalRetryAttempts)} />
                  </CardContent>
                </Card>
              </>
            ) : null}
          </div>
        </TabsContent>

        <TabsContent value="tasks">
          <div className="grid gap-4">
            {loading ? (
              <LoadingState label="task throughput" />
            ) : tasksError ? (
              <ErrorState message={tasksError} onRetry={() => void load(range)} />
            ) : tasks ? (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <StatCard label="Tasks (all time)" value={String(tasks.totals.allTasks)} />
                  <StatCard label="Created in range" value={String(tasks.totals.createdInRange)} />
                  <StatCard label="Completed in range" value={String(tasks.totals.completedInRange)} />
                  <StatCard
                    label="Avg completion duration"
                    value={formatDuration(tasks.totals.averageCompletionDurationMs)}
                    hint="Measured from creation to the first DONE transition event."
                  />
                </div>
                <Card>
                  <CardHeader>
                    <CardTitle>Throughput & backlog trend</CardTitle>
                    <CardDescription>Created/completed per bucket; backlog is cumulative at each bucket end.</CardDescription>
                  </CardHeader>
                  <CardContent>
                    {tasks.trend.every((point) => point.created === 0 && point.completed === 0) ? (
                      <EmptyState label="No task transitions recorded in this range." />
                    ) : (
                      <div data-testid="analytics-task-chart">
                        <ReactECharts
                          option={taskChartOption ?? {}}
                          notMerge
                          style={{ height: 260 }}
                          aria-label="Chart of task creation, completion and backlog over the selected range"
                        />
                      </div>
                    )}
                  </CardContent>
                </Card>
                {tasks.limitations.length > 0 && (
                  <div className="rounded-lg border bg-muted/50 p-4 text-sm text-muted-foreground">
                    <strong>Data limitation:</strong> {tasks.limitations.join(' ')}
                  </div>
                )}
                <Card>
                  <CardHeader>
                    <CardTitle>Current status snapshot</CardTitle>
                    <CardDescription>Live counts by status — a snapshot, not historical data.</CardDescription>
                  </CardHeader>
                  <CardContent className="flex flex-wrap gap-2">
                    {Object.entries(tasks.totals.currentStatusSnapshot).map(([status, count]) => (
                      <Badge key={status} variant="secondary">
                        {status}: {count}
                      </Badge>
                    ))}
                  </CardContent>
                </Card>
              </>
            ) : null}
          </div>
        </TabsContent>

        <TabsContent value="agents">
          <div className="grid gap-4">
            {loading ? (
              <LoadingState label="agent performance" />
            ) : agentsError ? (
              <ErrorState message={agentsError} onRetry={() => void load(range)} />
            ) : agents ? (
              <>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                  <StatCard label="Stage executions in range" value={String(agents.totals.stagesInRange)} />
                  <StatCard label="Agents observed" value={String(agents.agents.length)} />
                  <StatCard label="Stages without agent assignment" value={String(agents.totals.stagesWithoutAgentAssignment)} />
                </div>
                {agents.agents.length === 0 ? (
                  <EmptyState label="No agent-attributed stage executions in this range." />
                ) : (
                  <Card>
                    <CardHeader>
                      <CardTitle>Agent performance</CardTitle>
                      <CardDescription>{agents.note}</CardDescription>
                    </CardHeader>
                    <CardContent>
                      <table className="w-full text-sm" aria-label="Agent performance table">
                        <thead>
                          <tr className="text-left text-muted-foreground">
                            <th className="py-2">Agent</th>
                            <th className="py-2">Stages</th>
                            <th className="py-2">Success</th>
                            <th className="py-2">Failed</th>
                            <th className="py-2">Success rate</th>
                            <th className="py-2">Avg duration</th>
                          </tr>
                        </thead>
                        <tbody>
                          {agents.agents.map((agent) => (
                            <tr key={agent.agentId} className="border-t">
                              <td className="py-2 font-medium">{agent.agentId}</td>
                              <td className="py-2">{agent.stageCount}</td>
                              <td className="py-2">{agent.successCount}</td>
                              <td className="py-2">{agent.failedCount}</td>
                              <td className="py-2">{formatRate(agent.successRate)}</td>
                              <td className="py-2">{formatDuration(agent.averageDurationMs)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <p className="text-xs text-muted-foreground mt-3">
                        “—” means the metric cannot be computed yet (no finished stages for that agent).
                      </p>
                    </CardContent>
                  </Card>
                )}
                {agents.agents.length === 0 ? null : (
                  <Card>
                    <CardHeader>
                      <CardTitle>Agent activity over time</CardTitle>
                      <CardDescription>
                        Stage executions per {agents.interval}, attributed to each agent in the stage assignment list.
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      {agents.agents.every((agent) => agent.stageCount === 0) ? (
                        <EmptyState label="No stage activity recorded in this range." />
                      ) : (
                        <div data-testid="analytics-agent-chart">
                          <ReactECharts
                            option={agentChartOption ?? {}}
                            notMerge
                            style={{ height: 260 }}
                            aria-label="Chart of stage executions per agent over the selected range"
                          />
                        </div>
                      )}
                    </CardContent>
                  </Card>
                )}
                {agents.agents.some((agent) => agent.errorDistribution.length > 0) && (
                  <Card>
                    <CardHeader>
                      <CardTitle>Stage error distribution</CardTitle>
                      <CardDescription>
                        Failed stage errors, redacted for secrets. Only agents with recorded failures are listed.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="grid gap-3">
                      {agents.agents
                        .filter((agent) => agent.errorDistribution.length > 0)
                        .map((agent) => (
                          <div key={agent.agentId} className="rounded-lg border p-3">
                            <div className="text-sm font-medium">{agent.agentId}</div>
                            <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
                              {agent.errorDistribution.map((entry) => (
                                <li key={entry.error}>
                                  {entry.error} <span className="font-medium">({entry.count})</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ))}
                    </CardContent>
                  </Card>
                )}
              </>
            ) : null}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

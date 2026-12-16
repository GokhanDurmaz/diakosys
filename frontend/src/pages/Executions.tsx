import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import {
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Loader2,
  Play,
  RotateCcw,
  RotateCw,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import type { Workflow, WorkflowExecution, WorkflowExecutionStage } from '../api/types';

/**
 * The backend caps stage retries at 3 attempts per execution
 * (workflow_executions.retry_attempts) and answers the 4th retry with HTTP 429,
 * so the affordance must be disabled before the request is sent.
 */
const MAX_RETRY_ATTEMPTS = 3;

type StatusFilter = 'all' | 'running' | 'completed' | 'failed' | 'cancelled';
type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' | 'info';

interface ExecutionRow {
  execution: WorkflowExecution;
  workflowName: string;
}

function executionStatusVariant(status: WorkflowExecution['status']): BadgeVariant {
  switch (status) {
    case 'running':
      return 'info';
    case 'completed':
      return 'success';
    case 'failed':
      return 'destructive';
    default:
      return 'secondary';
  }
}

function stageStatusVariant(status: WorkflowExecutionStage['status']): BadgeVariant {
  switch (status) {
    case 'success':
      return 'success';
    case 'failed':
      return 'destructive';
    case 'running':
      return 'info';
    default:
      return 'secondary';
  }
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

function formatDateTime(timestamp: number | null | undefined): string {
  if (timestamp === null || timestamp === undefined) return '—';
  return new Date(timestamp).toLocaleString();
}

function stageSummary(execution: WorkflowExecution): string {
  const stages = execution.stages;
  const succeeded = stages.filter((stage) => stage.status === 'success').length;
  const failed = stages.filter((stage) => stage.status === 'failed').length;
  const running = stages.filter((stage) => stage.status === 'running').length;
  const parts = [`${succeeded}/${execution.totalStages} stages completed`];
  if (failed > 0) parts.push(`${failed} failed`);
  if (running > 0) parts.push(`${running} running`);
  return parts.join(' · ');
}

function durationOf(stage: WorkflowExecutionStage): string {
  if (!stage.startedAt) return '—';
  // A stage that has not finished yet has no duration to report.
  if (!stage.completedAt) return formatDuration(Date.now() - stage.startedAt);
  return formatDuration(stage.completedAt - stage.startedAt);
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 flex items-center justify-between gap-4"
      data-testid="executions-error"
      role="alert"
    >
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

function LoadingState() {
  return (
    <div
      className="rounded-lg border bg-muted/50 p-6 flex items-center justify-center gap-2 text-sm text-muted-foreground"
      data-testid="executions-loading"
      role="status"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
      Loading execution history…
    </div>
  );
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="rounded-lg border bg-muted/50 p-8 text-center" data-testid="executions-empty">
      <Play className="mx-auto h-10 w-10 text-muted-foreground mb-3" />
      <h3 className="font-medium text-lg mb-1">{title}</h3>
      <p className="text-sm text-muted-foreground max-w-md">{description}</p>
    </div>
  );
}

function ExecutionDetail({
  execution,
  onReload,
}: {
  execution: ExecutionRow['execution'];
  onReload: () => Promise<void>;
}) {
  const [retryingStage, setRetryingStage] = useState<number | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);

  const retryAttempts = execution.retryAttempts ?? 0;
  const budgetExhausted = retryAttempts >= MAX_RETRY_ATTEMPTS;
  // The retry endpoint only accepts executions in a terminal-but-recoverable
  // state (failed or cancelled), so the affordance must match that contract.
  const retryable = execution.status === 'failed' || execution.status === 'cancelled';

  const retryStage = async (stageIndex: number) => {
    setRetryError(null);
    setRetryingStage(stageIndex);
    try {
      const result = await api.workflowExecutions.retryStage({
        workflowId: execution.workflowId,
        executionId: execution.id,
        stageIndex,
      });
      if (result.statusCode !== 200) {
        setRetryError(result.error ?? result.message ?? `Retry for stage ${stageIndex + 1} failed`);
      } else {
        // The retry runs through the coordinator launcher, so the persisted
        // stage and execution status only settle after the request returns.
        await onReload();
      }
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : `Retry for stage ${stageIndex + 1} failed`);
    } finally {
      setRetryingStage(null);
    }
  };

  return (
    <div className="mt-3 space-y-2" data-testid="execution-detail">
      {execution.error && (
        <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive">
          {execution.error}
        </div>
      )}

      {retryError && (
        <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive" role="alert">
          {retryError}
        </div>
      )}

      {execution.stages.length === 0 ? (
        <p className="text-sm text-muted-foreground">No stages were recorded for this execution.</p>
      ) : (
        <ul className="space-y-2">
          {execution.stages.map((stage) => (
            <li
              key={stage.stageIndex}
              className="flex flex-wrap items-center gap-3 rounded-lg border p-3"
              data-testid="execution-stage"
            >
              <Badge variant={stageStatusVariant(stage.status)} className="shrink-0">
                {stage.status}
              </Badge>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium">Stage {stage.stageIndex + 1}</div>
                <div className="text-xs text-muted-foreground">
                  Agent: {stage.agentAssignments?.[0] ?? 'unassigned'} · Duration: {durationOf(stage)}
                  {stage.retryHistory && stage.retryHistory.length > 0
                    ? ` · Retry history: ${stage.retryHistory.length}`
                    : ''}
                </div>
                {stage.modelSnapshot && (
                  <div className="text-xs text-muted-foreground" data-testid="execution-stage-model">
                    Model: {stage.modelSnapshot.providerName}/{stage.modelSnapshot.providerModelId}
                  </div>
                )}
                {stage.error && (
                  <div className="text-xs text-destructive mt-1">{stage.error}</div>
                )}
              </div>
              {stage.status === 'failed' && retryable && (
                budgetExhausted ? (
                  <span className="text-xs text-destructive" role="status" data-testid="execution-retry-budget">
                    Retry budget exhausted ({retryAttempts}/{MAX_RETRY_ATTEMPTS})
                  </span>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void retryStage(stage.stageIndex)}
                    disabled={retryingStage === stage.stageIndex}
                    aria-label={`Retry stage ${stage.stageIndex + 1} of execution ${execution.id}`}
                  >
                    {retryingStage === stage.stageIndex ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RotateCcw className="h-4 w-4" />
                    )}
                    Retry
                  </Button>
                )
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ExecutionsPage() {
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [rows, setRows] = useState<ExecutionRow[]>([]);
  const [partialErrors, setPartialErrors] = useState<string[]>([]);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [workflowFilter, setWorkflowFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setActionErrors({});
    try {
      const workflowList = await api.workflows.list();
      const settled = await Promise.allSettled(
        workflowList.map((workflow) => api.workflowExecutions.list(workflow.id)),
      );

      const executions: ExecutionRow[] = [];
      const failures: string[] = [];
      settled.forEach((result, index) => {
        const workflow = workflowList[index];
        if (result.status === 'fulfilled') {
          for (const execution of result.value) {
            executions.push({ execution, workflowName: workflow.name });
          }
        } else {
          failures.push(
            `${workflow.name}: ${result.reason instanceof Error ? result.reason.message : 'failed to load executions'}`,
          );
        }
      });

      executions.sort((a, b) => (b.execution.startedAt ?? 0) - (a.execution.startedAt ?? 0));
      setWorkflows(workflowList);
      setRows(executions);
      setPartialErrors(failures);
    } catch (err) {
      setRows([]);
      setPartialErrors([]);
      setError(err instanceof Error ? err.message : 'Failed to load execution history');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleDetail = (id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const cancelExecution = async (execution: WorkflowExecution) => {
    try {
      const updated = await api.workflowExecutions.cancel(execution.workflowId, execution.id);
      setActionErrors((current) => {
        if (!current[execution.id]) return current;
        const next = { ...current };
        delete next[execution.id];
        return next;
      });
      setRows((current) =>
        current.map((row) =>
          row.execution.id === updated.id ? { ...row, execution: updated } : row,
        ),
      );
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Failed to cancel execution';
      setActionErrors((current) => ({ ...current, [execution.id]: message }));
    }
  };

  const visibleRows = rows.filter((row) => {
    if (statusFilter !== 'all' && row.execution.status !== statusFilter) return false;
    if (workflowFilter !== 'all' && row.execution.workflowId !== workflowFilter) return false;
    if (query.trim()) {
      const needle = query.trim().toLowerCase();
      const haystack = `${row.execution.id} ${row.workflowName}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });

  // Counts follow the active filters so the summary always describes what is on
  // screen, not the whole store.
  const counts = {
    total: visibleRows.length,
    running: visibleRows.filter((row) => row.execution.status === 'running').length,
    completed: visibleRows.filter((row) => row.execution.status === 'completed').length,
    failed: visibleRows.filter((row) => row.execution.status === 'failed').length,
    cancelled: visibleRows.filter((row) => row.execution.status === 'cancelled').length,
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Executions</h1>
          <p className="text-muted-foreground mt-1">Workflow execution history and stage detail</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => void load()} aria-label="Refresh execution history">
            <RotateCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
          <Link to="/overview">
            <Button variant="outline">
              <ArrowLeft className="mr-2 h-4 w-4" />
              Back to Overview
            </Button>
          </Link>
        </div>
      </div>

      {loading && <LoadingState />}
      {!loading && error && <ErrorState message={error} onRetry={() => void load()} />}

      {!loading && !error && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-testid="executions-summary">
          {[
            ['Total executions', counts.total],
            ['Running', counts.running],
            ['Completed', counts.completed],
            ['Failed', counts.failed],
            ['Cancelled', counts.cancelled],
          ].map(([label, value]) => (
            <div
              key={label}
              className="rounded-lg border bg-card p-4"
              data-testid={`executions-stat-${String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
            >
              <div className="text-sm text-muted-foreground">{label}</div>
              <div className="text-2xl font-semibold mt-1">{value}</div>
            </div>
          ))}
        </div>
      )}

      {!loading && !error && partialErrors.length > 0 && (
        <div
          className="rounded-lg border border-yellow-500/50 bg-yellow-500/10 p-4 text-sm"
          data-testid="executions-partial"
          role="status"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4" />
            <span>
              Partial results: {partialErrors.length} workflow(s) could not be loaded —
              {partialErrors.join('; ')}
            </span>
          </div>
        </div>
      )}

      {!loading && !error && rows.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Filters</CardTitle>
            <CardDescription>Filter the persisted execution history</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-3">
            <label className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Status</span>
              <select
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
                aria-label="Filter executions by status"
                className="rounded-md border bg-background px-3 py-2 text-sm"
              >
                <option value="all">All statuses</option>
                <option value="running">Running</option>
                <option value="completed">Completed</option>
                <option value="failed">Failed</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </label>

            <label className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Workflow</span>
              <select
                value={workflowFilter}
                onChange={(event) => setWorkflowFilter(event.target.value)}
                aria-label="Filter executions by workflow"
                className="rounded-md border bg-background px-3 py-2 text-sm"
              >
                <option value="all">All workflows</option>
                {workflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {workflow.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-2 flex-1 min-w-[220px]">
              <span className="text-sm text-muted-foreground">Search</span>
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label="Search executions by id or workflow name"
                placeholder="Execution id or workflow name"
                className="rounded-md border bg-background px-3 py-2 text-sm flex-1"
              />
            </label>
          </CardContent>
        </Card>
      )}

      {!loading && !error && rows.length === 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Execution history</CardTitle>
            <CardDescription>No workflow executions recorded yet</CardDescription>
          </CardHeader>
          <CardContent>
            <EmptyState
              title="No executions yet"
              description="Start a workflow run to record executions, stages and agent activity here."
            />
            <div className="mt-4">
              <Link to="/workflow">
                <Button variant="outline">
                  <Play className="mr-2 h-4 w-4" />
                  Go to Workflows
                </Button>
              </Link>
            </div>
          </CardContent>
        </Card>
      )}

      {!loading && !error && rows.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Execution history</CardTitle>
            <CardDescription>
              {visibleRows.length} of {rows.length} executions shown, newest first
              {/* The executions endpoint returns the 20 most recent runs per workflow. */}
              <span className="text-muted-foreground"> (up to 20 per workflow)</span>
            </CardDescription>
          </CardHeader>
          <CardContent>
            {visibleRows.length === 0 ? (
              <div className="rounded-lg border bg-muted/50 p-6 text-center text-sm text-muted-foreground" data-testid="executions-filter-empty">
                No executions match the current filters.
              </div>
            ) : (
              <ul className="space-y-3" data-testid="execution-list">
                {visibleRows.map((row) => {
                  const execution = row.execution;
                  const isOpen = expanded.has(execution.id);
                  return (
                    <li className="rounded-lg border p-4" data-testid="execution-item" data-execution-id={execution.id} key={execution.id}>
                      <div className="flex flex-wrap items-start gap-3">
                        <Badge variant={executionStatusVariant(execution.status)} className="shrink-0" data-testid="execution-status">
                          {execution.status}
                        </Badge>
                        <div className="flex-1 min-w-0">
                          <div className="font-medium">{row.workflowName}</div>
                          <div className="text-xs text-muted-foreground mt-1">
                            {execution.id} · started {formatDateTime(execution.startedAt)} ·{' '}
                            {execution.completedAt
                              ? `finished ${formatDateTime(execution.completedAt)} (${formatDuration(execution.completedAt - (execution.startedAt ?? 0))})`
                              : 'in progress'}
                            {execution.retryAttempts ? ` · retries ${execution.retryAttempts}/${MAX_RETRY_ATTEMPTS}` : ''}
                          </div>
                          <div className="text-xs text-muted-foreground mt-1">{stageSummary(execution)}</div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {execution.status === 'running' && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => void cancelExecution(execution)}
                              aria-label={`Cancel execution ${execution.id}`}
                            >
                              Cancel
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => toggleDetail(execution.id)}
                            aria-expanded={isOpen}
                            aria-controls={`execution-detail-${execution.id}`}
                          >
                            {isOpen ? (
                              <>
                                <ChevronUp className="mr-1 h-4 w-4" />
                                Hide stages
                              </>
                            ) : (
                              <>
                                <ChevronDown className="mr-1 h-4 w-4" />
                                Show stages
                              </>
                            )}
                          </Button>
                        </div>
                      </div>
                      {actionErrors[execution.id] && (
                        <div
                          className="mt-2 rounded-lg border border-destructive/50 bg-destructive/10 p-2 text-sm text-destructive"
                          role="alert"
                          data-testid="execution-action-error"
                        >
                          {actionErrors[execution.id]}
                        </div>
                      )}
                      {isOpen && (
                        <div id={`execution-detail-${execution.id}`}>
                          <ExecutionDetail execution={execution} onReload={load} />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { AlertCircle, Bot, Loader2, RotateCw } from 'lucide-react';
import { api, ApiError } from '../api/client';
import type { Agent, AgentPerformanceEntry, Workflow } from '../api/types';
import { displayText } from '../utils/display';

/**
 * The agent catalog is live: it comes from the OpenCode runtime through
 * `/api/agents`, which answers 503 when the catalog cannot be reached.
 * Capability and usage are derived from data the backend already persists —
 * workflow stage assignments and execution stages — so this page never invents
 * agent metadata.
 */
const DAY_MS = 86_400_000;
const PERFORMANCE_WINDOW_DAYS = 30;
type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' | 'info';
type ModeFilter = 'all' | 'assignable' | 'subagent';

interface UsageEntry {
  workflowName: string;
  stageName: string;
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

function formatSuccessRate(rate: number | null): string {
  if (rate === null) return '—';
  return `${Math.round(rate * 100)}%`;
}

/** Mirrors the workflow editor: stages dispatch primary/all agents only. */
function isAssignable(agent: Agent): boolean {
  return agent.hidden !== true && agent.mode !== 'subagent';
}

function modeLabel(agent: Agent): string {
  return agent.mode ?? 'unknown';
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 flex items-center justify-between gap-4"
      data-testid="agents-error"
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
      data-testid="agents-loading"
      role="status"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
      Loading the agent catalog…
    </div>
  );
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="rounded-lg border bg-muted/50 p-8 text-center" data-testid="agents-empty">
      <Bot className="mx-auto h-10 w-10 text-muted-foreground mb-3" />
      <h3 className="font-medium text-lg mb-1">{title}</h3>
      <p className="text-sm text-muted-foreground max-w-md">{description}</p>
    </div>
  );
}

function AgentCard({
  agent,
  usage,
  performance,
}: {
  agent: Agent;
  usage: UsageEntry[];
  performance: AgentPerformanceEntry | undefined;
}) {
  const assignable = isAssignable(agent);
  const activityBadge: BadgeVariant = performance && performance.stageCount > 0 ? 'success' : 'secondary';
  const activityLabel =
    performance && performance.stageCount > 0
      ? `${performance.stageCount} stage run(s) in the last ${PERFORMANCE_WINDOW_DAYS} days`
      : 'No recorded runs in the last 30 days';

  return (
    <Card data-testid="agent-card" data-agent-id={agent.id}>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>{agent.name}</CardTitle>
          <Badge variant={assignable ? 'info' : 'secondary'} data-testid="agent-mode">
            {modeLabel(agent)}
          </Badge>
          <Badge variant={activityBadge} data-testid="agent-status">
            {activityLabel}
          </Badge>
        </div>
        <CardDescription>
          {displayText(agent.description, 'No description provided by the catalog.')}
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-3">
        <div className="text-xs text-muted-foreground" data-testid="agent-id">
          id: {agent.id}
        </div>

        <div className="text-xs text-muted-foreground">
          {assignable
            ? 'Assignable to workflow stages.'
            : 'Subagent mode: cannot be dispatched by a workflow stage.'}
        </div>

        {usage.length > 0 ? (
          <div className="text-sm" data-testid="agent-usage">
            <span className="font-medium">Used by {usage.length} stage(s)</span>
            <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
              {usage.map((entry, index) => (
                <li key={`${entry.workflowName}-${entry.stageName}-${index}`}>
                  {entry.workflowName} → {entry.stageName}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="text-sm text-muted-foreground" data-testid="agent-usage">
            Not assigned to any workflow stage.
          </div>
        )}

        {performance ? (
          <div className="flex flex-wrap gap-3 text-xs" data-testid="agent-performance">
            <span>Success rate: {formatSuccessRate(performance.successRate)}</span>
            <span>Failures: {performance.failedCount}</span>
            <span>Pending: {performance.pendingCount}</span>
            <span>Average duration: {formatDuration(performance.averageDurationMs)}</span>
            {performance.errorDistribution.length > 0 && (
              <span className="text-muted-foreground">
                Top error: {performance.errorDistribution[0].error} ({performance.errorDistribution[0].count})
              </span>
            )}
          </div>
        ) : (
          <div className="text-xs text-muted-foreground" data-testid="agent-performance">
            No execution stages for this agent in the analysis window.
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function AgentsPage() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [performance, setPerformance] = useState<AgentPerformanceEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [performanceError, setPerformanceError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [query, setQuery] = useState('');
  const [modeFilter, setModeFilter] = useState<ModeFilter>('all');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUsageError(null);
    setPerformanceError(null);

    // The catalog is the primary source; usage and performance are derived
    // context that must never hide the catalog when one of them fails.
    try {
      setAgents(await api.agents.list());
    } catch (err) {
      setAgents([]);
      setError(err instanceof ApiError ? err.message : 'Failed to load the agent catalog');
    }

    try {
      setWorkflows(await api.workflows.list());
    } catch (err) {
      setWorkflows([]);
      setUsageError(err instanceof ApiError ? err.message : 'Workflow usage could not be loaded');
    }

    try {
      const result = await api.analytics.agents({
        from: new Date(Date.now() - PERFORMANCE_WINDOW_DAYS * DAY_MS).toISOString(),
        to: new Date().toISOString(),
      });
      setPerformance(result.agents);
    } catch (err) {
      setPerformance([]);
      setPerformanceError(err instanceof ApiError ? err.message : 'Agent performance data is unavailable');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const usageByAgent = new Map<string, UsageEntry[]>();
  for (const workflow of workflows) {
    for (const stage of workflow.stages ?? []) {
      for (const agentId of stage.agentAssignments ?? []) {
        const list = usageByAgent.get(agentId) ?? [];
        list.push({ workflowName: workflow.name, stageName: stage.name });
        usageByAgent.set(agentId, list);
      }
    }
  }

  const performanceByAgent = new Map<string, AgentPerformanceEntry>();
  for (const entry of performance) {
    performanceByAgent.set(entry.agentId, entry);
  }

  const visibleAgents = agents.filter((agent) => {
    if (modeFilter === 'assignable' && !isAssignable(agent)) return false;
    if (modeFilter === 'subagent' && agent.mode !== 'subagent') return false;
    if (query.trim()) {
      const needle = query.trim().toLowerCase();
      if (!`${agent.id} ${agent.name} ${agent.description ?? ''}`.toLowerCase().includes(needle)) return false;
    }
    return true;
  });

  const counts = {
    total: visibleAgents.length,
    assignable: visibleAgents.filter(isAssignable).length,
    subagents: visibleAgents.filter((agent) => agent.mode === 'subagent').length,
    active: visibleAgents.filter((agent) => (performanceByAgent.get(agent.id)?.stageCount ?? 0) > 0).length,
  };

  // A derived source can fail on its own without hiding the catalog. An empty
  // message is not an error, so it is filtered out here instead of at render
  // time.
  const partialErrors = [usageError, performanceError].filter(
    (message): message is string => Boolean(message),
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Agents</h1>
          <p className="text-muted-foreground mt-1">Live agent catalog, capabilities and workflow usage</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => void load()} aria-label="Refresh agent catalog">
            <RotateCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
          <Link to="/analytics">
            <Button variant="outline">Agent trends</Button>
          </Link>
        </div>
      </div>

      {loading && <LoadingState />}
      {!loading && error && <ErrorState message={error} onRetry={() => void load()} />}

      {!loading && !error && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="agents-summary">
          {[
            ['Total agents', counts.total],
            ['Assignable', counts.assignable],
            ['Subagents', counts.subagents],
            ['Active in 30 days', counts.active],
          ].map(([label, value]) => (
            <div
              key={label}
              className="rounded-lg border bg-card p-4"
              data-testid={`agents-stat-${String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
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
          data-testid="agents-partial"
          role="status"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4" />
            <span>
              Derived data unavailable: {partialErrors.join('; ')}
            </span>
          </div>
        </div>
      )}

      {/* Model management is persisted configuration, not runtime state: it
          lives in Settings, so the catalog page links there instead of
          embedding the registry. */}
      <Card>
        <CardHeader>
          <CardTitle>Model providers &amp; assignments</CardTitle>
          <CardDescription>
            Provider endpoints, encrypted keys, discovered models and per-agent model assignments
            are configured under Settings — Agent &amp; Model Providers
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Link to="/settings/providers">
            <Button variant="outline">Open in Settings</Button>
          </Link>
        </CardContent>
      </Card>

      {!loading && !error && agents.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Filters</CardTitle>
            <CardDescription>Search the catalog by name, id or description</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-3">
            <label className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Mode</span>
              <select
                value={modeFilter}
                onChange={(event) => setModeFilter(event.target.value as ModeFilter)}
                aria-label="Filter agents by mode"
                className="rounded-md border bg-background px-3 py-2 text-sm"
              >
                <option value="all">All modes</option>
                <option value="assignable">Assignable to stages</option>
                <option value="subagent">Subagents only</option>
              </select>
            </label>

            <label className="flex items-center gap-2 flex-1 min-w-[220px]">
              <span className="text-sm text-muted-foreground">Search</span>
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label="Search agents by name, id or description"
                placeholder="Agent name, id or capability"
                className="rounded-md border bg-background px-3 py-2 text-sm flex-1"
              />
            </label>
          </CardContent>
        </Card>
      )}

      {!loading && !error && agents.length === 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Agent catalog</CardTitle>
            <CardDescription>No agents reported by the configured runtime</CardDescription>
          </CardHeader>
          <CardContent>
            <EmptyState
              title="No agents available"
              description="The agent catalog responded without any agents. Check the OpenCode configuration and retry."
            />
            <div className="mt-4">
              <Link to="/workflow">
                <Button variant="outline">Go to Workflows</Button>
              </Link>
            </div>
          </CardContent>
        </Card>
      )}

      {!loading && !error && agents.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Agent catalog</CardTitle>
            <CardDescription>
              {visibleAgents.length} of {agents.length} agents shown
            </CardDescription>
          </CardHeader>
          <CardContent>
            {visibleAgents.length === 0 ? (
              <div
                className="rounded-lg border bg-muted/50 p-6 text-center text-sm text-muted-foreground"
                data-testid="agents-filter-empty"
              >
                No agents match the current filters.
              </div>
            ) : (
              <div className="grid gap-3 md:grid-cols-2">
                {visibleAgents.map((agent) => (
                  <AgentCard
                    key={agent.id}
                    agent={agent}
                    usage={usageByAgent.get(agent.id) ?? []}
                    performance={performanceByAgent.get(agent.id)}
                  />
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

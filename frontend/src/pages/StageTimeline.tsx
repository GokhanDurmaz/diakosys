import { useState, useEffect } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Loader2, Play, AlertCircle, RotateCcw } from 'lucide-react';
import type { WorkflowExecution } from '../api/types';
import { api } from '../api/client';

type StatusVariant = 'default' | 'success' | 'destructive' | 'info' | 'secondary';

/**
 * The backend caps stage retries at 3 attempts per execution
 * (workflow_executions.retry_attempts). The budget is execution-wide, so the
 * UI must read it from the execution record, never from a stage's retryHistory.
 */
const MAX_RETRY_ATTEMPTS = 3;

function stageBadgeVariant(status: string): StatusVariant {
  switch (status) {
    case 'success': return 'success';
    case 'failed': return 'destructive';
    case 'running': return 'info';
    default: return 'secondary';
  }
}

export function StageTimeline({
  executionId,
  workflowId,
}: {
  executionId: string;
  workflowId: string;
}) {
  const [executions, setExecutions] = useState<WorkflowExecution[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryingStage, setRetryingStage] = useState<number | null>(null);

  useEffect(() => {
    if (!workflowId) {
      setLoading(false);
      return;
    }

    void loadExecutions();
  }, [workflowId]);

  async function loadExecutions() {
    try {
      setLoading(true);
      setError(null);
      const data = await api.workflowExecutions.list(workflowId);
      // Sort by start time ascending
      const sorted = [...data].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
      setExecutions(sorted);
    } catch (err) {
      console.error('Failed to load executions:', err);
      setError(err instanceof Error ? err.message : 'Failed to load executions');
    } finally {
      setLoading(false);
    }
  }

  async function handleRetryStage(stageIndex: number) {
    if (!workflowId || !executionId) {
      alert('Missing workflow or execution ID - cannot retry');
      return;
    }

    // Validate against the current data, not a stale cache, so a stage that is
    // no longer failed cannot be retried from an outdated timeline.
    const targetStage = latestExecution?.stages.find((s) => s.stageIndex === stageIndex);
    if (!targetStage) {
      alert(`Stage ${stageIndex + 1} not found`);
      return;
    }
    if (targetStage.status !== 'failed') {
      alert(`Cannot retry Stage ${stageIndex + 1}: current status is "${targetStage.status}", not "failed"`);
      return;
    }

    // The retry budget is execution-wide: the backend rejects the 4th retry
    // attempt with HTTP 429. Stop before sending a request that would fail.
    if ((latestExecution?.retryAttempts ?? 0) >= MAX_RETRY_ATTEMPTS) {
      alert(`Retry budget exhausted (${latestExecution?.retryAttempts ?? 0}/${MAX_RETRY_ATTEMPTS}) for this execution`);
      return;
    }

    // A retry already in flight for this stage must not be started twice.
    if (retryingStage === stageIndex) {
      return;
    }

    setRetryingStage(stageIndex);
    try {
      const response = await api.workflowExecutions.retryStage({ workflowId, executionId, stageIndex });
      if (response.statusCode === 200) {
        // Reload executions to show updated state
        await loadExecutions();
      } else {
        console.error(`Retry failed for stage ${stageIndex}:`, response.error || 'Unknown error');
        alert(`Retry failed: ${response.error || 'Unknown error'}`);
      }
    } catch (err) {
      console.error(`Failed to retry stage ${stageIndex}:`, err);
      alert(`Failed to retry stage: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRetryingStage(null);
    }
  }

  const latestExecution = executions.length > 0 ? executions[executions.length - 1] : null;
  const isRunning = latestExecution?.status === 'running';
  // Execution-wide budget, straight from workflow_executions.retry_attempts.
  const retryAttemptsUsed = latestExecution?.retryAttempts ?? 0;
  const retryBudgetExhausted = retryAttemptsUsed >= MAX_RETRY_ATTEMPTS;

  return (
    <div className="space-y-4">
      {/* Execution Overview */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Play className="h-4 w-4" />
                Execution Progress
              </CardTitle>
              <CardDescription>
                {latestExecution ? (
                  <>
                    Stage {latestExecution.currentStage || 0} of {latestExecution.stages.length} completed
                  </>
                ) : (
                  'No execution in progress'
                )}
              </CardDescription>
            </div>
            <Badge variant={isRunning ? 'info' : 'secondary'}>
              {isRunning ? 'Running' : 'Idle'}
            </Badge>
          </div>
        </CardHeader>
        <CardContent>
          {!loading && !error && !latestExecution ? (
            <div className="text-center py-8 text-muted-foreground">
              No active execution
            </div>
          ) : error ? (
            <div className="text-center py-8 text-destructive">
              <AlertCircle className="h-6 w-6 mx-auto mb-2" />
              {error}
            </div>
          ) : (
            <div className="space-y-2">
              {isRunning ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Execution in progress...
                </div>
              ) : latestExecution?.status === 'failed' ? (
                <div className="text-sm text-destructive">
                  Execution failed
                </div>
              ) : latestExecution?.status === 'completed' ? (
                <div className="text-sm text-success">
                  Execution completed successfully
                </div>
              ) : (
                <div className="text-sm text-muted-foreground">
                  {latestExecution?.status || 'Unknown status'}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Stage Timeline */}
      <Card>
        <CardHeader>
          <CardTitle>Stage Timeline</CardTitle>
          <CardDescription>
            {latestExecution ? `Execution ${executionId.slice(0, 8)}...` : 'Select an execution to view stages'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!latestExecution ? (
            <div className="text-center py-8 text-muted-foreground">
              Select or start an execution to see stage timeline
            </div>
          ) : (
            <div className="space-y-2">
              {latestExecution.stages.length === 0 && (
                <div className="text-center py-4 text-sm text-muted-foreground">
                  No stages in this execution
                </div>
              )}
              {latestExecution.stages.map((stage) => {
                return (
                  <div
                    key={stage.stageIndex}
                    className={`flex items-center gap-3 p-3 rounded-lg border ${
                      stage.status === 'running'
                        ? 'bg-blue-50 dark:bg-blue-950/20 border-blue-200 dark:border-blue-800'
                        : ''
                    }`}
                  >
                    <Badge variant={stageBadgeVariant(stage.status)} className="shrink-0">
                      {stage.status}
                    </Badge>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">Stage {stage.stageIndex + 1}</div>
                      <div className="text-xs text-muted-foreground">
                        Agent: {stage.agentAssignments?.[0] || 'N/A'}
                      </div>
                    </div>
                    {stage.status === 'failed' && (
                      <>
                        <div className="text-xs text-muted-foreground whitespace-nowrap mr-auto">
                          Stage attempt: {(stage.retryHistory?.length || 0) + 1}
                        </div>
                        {stage.retryHistory && stage.retryHistory.length > 0 && (
                          <div className="text-xs text-destructive whitespace-nowrap mr-auto">
                            Last: {stage.retryHistory[stage.retryHistory.length - 1].error}
                          </div>
                        )}
                        {retryBudgetExhausted ? (
                          <div className="text-xs text-destructive whitespace-nowrap mr-auto" role="status">
                            Retry budget exhausted ({retryAttemptsUsed}/{MAX_RETRY_ATTEMPTS})
                          </div>
                        ) : (
                          <div className="text-xs text-muted-foreground whitespace-nowrap mr-auto">
                            Retry budget: {retryAttemptsUsed}/{MAX_RETRY_ATTEMPTS} used
                          </div>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => { void handleRetryStage(stage.stageIndex); }}
                          disabled={retryBudgetExhausted || retryingStage === stage.stageIndex}
                          aria-label={`Retry stage ${stage.stageIndex + 1}`}
                          className="h-8 w-8 p-0 flex items-center justify-center"
                        >
                          {retryingStage === stage.stageIndex ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <RotateCcw className="h-4 w-4" />
                          )}
                        </Button>
                      </>
                    )}
                    <div className="text-xs text-muted-foreground whitespace-nowrap">
                      {stage.startedAt ? new Date(stage.startedAt).toLocaleTimeString() : ''}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

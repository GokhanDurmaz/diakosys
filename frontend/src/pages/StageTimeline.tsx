import { useState, useEffect } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Loader2, Play, AlertCircle } from 'lucide-react';
import type { WorkflowExecution } from '../api/types';
import { api } from '../api/client';

type StatusVariant = 'default' | 'success' | 'destructive' | 'info' | 'secondary';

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

  useEffect(() => {
    if (!workflowId) {
      setLoading(false);
      return;
    }

    loadExecutions();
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
      setError(err instanceof Error ? err.message : 'Failed to load executions');
    } finally {
      setLoading(false);
    }
  }

  const latestExecution = executions.length > 0 ? executions[executions.length - 1] : null;
  const isRunning = latestExecution?.status === 'running';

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
              {latestExecution.stages.map((stage) => (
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
                  <div className="text-xs text-muted-foreground whitespace-nowrap">
                    {stage.startedAt ? new Date(stage.startedAt).toLocaleTimeString() : ''}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

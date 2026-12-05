import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '../components/ui/dialog';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../components/ui/tabs';
import { Button } from '../components/ui/button';
import { X, Play, Terminal, GitGraph } from 'lucide-react';
import { ActivityMonitor } from './ActivityMonitor';
import { StageTimeline } from './StageTimeline';
import type { WorkflowExecution } from '../api/types';

export function WorkflowMonitorDialog({
  open,
  onOpenChange,
  executionId,
  workflowId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  executionId: string | null;
  workflowId: string;
}) {
  const [activeTab, setActiveTab] = useState<'overview' | 'timeline' | 'activity'>('overview');
  const [latestExec, setLatestExec] = useState<WorkflowExecution | null>(null);

  useEffect(() => {
    if (open && workflowId) {
      // Fetch latest execution when dialog opens
      fetchLatestExecution();
    }
  }, [open, workflowId]);

  async function fetchLatestExecution() {
    try {
      const data = await import('../api/client').then(m => m.api.workflowExecutions.list(workflowId));
      const sorted = [...data].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
      setLatestExec(sorted[sorted.length - 1] || null);
    } catch {
      // Ignore errors
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-hidden flex flex-col">
        <DialogHeader className="flex-shrink-0">
          <div className="flex items-center justify-between">
            <div>
              <DialogTitle className="flex items-center gap-2">
                <GitGraph className="h-5 w-5" />
                Workflow Monitor
              </DialogTitle>
              <DialogDescription>
                Execution: {executionId ? executionId.slice(0, 8) + '...' : 'No active execution'}
              </DialogDescription>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              <X className="h-4 w-4" />
            </Button>
          </div>
          <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as any)} className="mt-4">
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="overview">Overview</TabsTrigger>
              <TabsTrigger value="timeline">Timeline</TabsTrigger>
              <TabsTrigger value="activity">Activity</TabsTrigger>
            </TabsList>
          </Tabs>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto pt-4 pb-2">
          <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as any)} className="mt-4">
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="overview">Overview</TabsTrigger>
              <TabsTrigger value="timeline">Timeline</TabsTrigger>
              <TabsTrigger value="activity">Activity</TabsTrigger>
            </TabsList>
            <TabsContent value="overview" className="space-y-4 mt-2">
              {!latestExec ? (
                <div className="text-center py-12 text-muted-foreground">
                  <Play className="h-12 w-12 mx-auto mb-4 opacity-30" />
                  <h3 className="text-lg font-medium mb-2">No Active Execution</h3>
                  <p className="text-sm">Start a workflow execution to see real-time monitoring.</p>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="rounded-lg border bg-card p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <h4 className="font-medium">Execution {latestExec.id.slice(0, 8)}...</h4>
                        <p className="text-xs text-muted-foreground">
                          Workflow: {workflowId.slice(0, 8)}...
                        </p>
                      </div>
                      <span className={`px-2 py-1 rounded-full text-xs ${
                        latestExec.status === 'running' ? 'bg-blue-500/20 text-blue-600 dark:text-blue-400' :
                        latestExec.status === 'completed' ? 'bg-green-500/20 text-green-600 dark:text-green-400' :
                        latestExec.status === 'failed' ? 'bg-red-500/20 text-red-600 dark:text-red-400' :
                        'bg-gray-500/20 text-gray-600 dark:text-gray-400'
                      }`}>
                        {latestExec.status}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-sm">
                      <div>
                        <span className="text-muted-foreground">Stages:</span>{' '}
                        {latestExec.currentStage + 1}/{latestExec.totalStages}
                      </div>
                      <div>
                        <span className="text-muted-foreground">Started:</span>{' '}
                        {latestExec.startedAt ? new Date(latestExec.startedAt).toLocaleString() : '-'}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </TabsContent>

            <TabsContent value="timeline" className="space-y-4 mt-2">
              <StageTimeline executionId={executionId || ''} workflowId={workflowId} />
            </TabsContent>

            <TabsContent value="activity" className="space-y-4 mt-2">
              {executionId ? (
                <ActivityMonitor executionId={executionId} workflowId={workflowId} />
              ) : (
                <div className="text-center py-12 text-muted-foreground">
                  <Terminal className="h-12 w-12 mx-auto mb-4 opacity-30" />
                  <h3 className="text-lg font-medium mb-2">No Activity Available</h3>
                  <p className="text-sm">Start a workflow execution to see agent activity.</p>
                </div>
              )}
            </TabsContent>
          </Tabs>
        </div>

        <DialogFooter className="flex-shrink-0 pt-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

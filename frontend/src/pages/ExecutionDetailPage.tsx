import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft, Loader2, Play } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { api, ApiError } from '../api/client';
import type { DiscoveryRun } from '../api/types';

function statusVariant(status: string): 'default' | 'secondary' | 'destructive' | 'success' | 'info' {
  switch (status) {
    case 'completed':
      return 'success';
    case 'failed':
      return 'destructive';
    case 'running':
      return 'info';
    default:
      return 'secondary';
  }
}

export function ExecutionDetailPage() {
  const { executionId } = useParams();
  const navigate = useNavigate();
  const [run, setRun] = useState<DiscoveryRun | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!executionId) {
      setLoading(false);
      setError('No execution id was provided.');
      return;
    }

    setLoading(true);
    setError(null);

    api.executions
      .get(executionId)
      .then((result) => setRun(result as DiscoveryRun))
      .catch((err) => {
        if (err instanceof ApiError && err.statusCode === 404) {
          setError(`Execution ${executionId} was not found.`);
        } else {
          setError(err instanceof Error ? err.message : 'Failed to load execution detail');
        }
      })
      .finally(() => setLoading(false));
  }, [executionId]);

  return (
    <div className="space-y-4" data-testid="execution-detail-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Execution {executionId ?? ''}</h1>
          <p className="text-muted-foreground mt-1">Discovery run detail</p>
        </div>
        <Button variant="outline" onClick={() => navigate('/executions')} aria-label="Back to executions">
          <ArrowLeft className="mr-2 h-4 w-4" />
          Back to executions
        </Button>
      </div>

      {loading ? (
        <div className="rounded-lg border bg-muted/50 p-8 flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          Loading execution detail…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-destructive" role="alert">
          <AlertCircle className="h-5 w-5" />
          <p>{error}</p>
        </div>
      ) : run ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Play className="h-4 w-4" />
              {run.id}
            </CardTitle>
            <CardDescription>
              Status: {run.status}
              {run.model ? ` · model ${run.model}` : ''}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Badge variant={statusVariant(run.status)}>{run.status}</Badge>
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <div>
                <dt className="text-muted-foreground">Areas completed</dt>
                <dd>{run.areasCompleted} / {run.areasTotal}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Proposals</dt>
                <dd>{run.rawProposals} raw · {run.accepted} accepted · {run.rejected} rejected</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Started</dt>
                <dd>{run.startedAt ? new Date(run.startedAt).toLocaleString() : '—'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Finished</dt>
                <dd>{run.finishedAt ? new Date(run.finishedAt).toLocaleString() : '—'}</dd>
              </div>
            </dl>
            {run.error && (
              <p className="text-sm text-destructive">{run.error}</p>
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, X } from 'lucide-react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { COLUMN_LABELS, COMPLETED_STATE, COMPLETABLE_STATES } from '../../api/task-groups';
import { useCompleteTask } from '../../api/hooks';
import type { Task, TaskHistoryEvent } from '../../api/types';
import { displayText } from '../../utils/display';
import { taskWorkflowOrigin } from '../../utils/task-origin';

interface TaskDrawerProps {
  task: Task | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  /** Called with the completed task so the page can update the board and history. */
  onCompleted: (task: Task) => void;
}

function formatTimestamp(value: number | string): string {
  const date = new Date(typeof value === 'number' ? value : Number(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function labelForState(state: string | null): string {
  if (!state) return '';
  return COLUMN_LABELS[state as Task['state']] ?? state;
}

/** The transition event that closed the task, if one was recorded. */
function completionEvent(events: TaskHistoryEvent[]): TaskHistoryEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].toState === COMPLETED_STATE) return events[index];
  }
  return undefined;
}

/**
 * Right-hand detail panel for one task. It is opened by clicking a card on the
 * board, by pressing Enter on a focused card, or through the ?task= query
 * parameter so a search result or a notification can link straight to a task.
 *
 * Completion is explicit here: closing a task requires a result note, which the
 * client checks and the server checks again before the task is stored as DONE.
 */
export function TaskDrawer({ task, loading, error, onClose, onCompleted }: TaskDrawerProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState<string | null>(null);
  const [completing, setCompleting] = useState(false);
  const completeTask = useCompleteTask();

  // Focus the close control when the panel opens so Escape and Tab behave.
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  const events = task?.events ?? [];
  const isCompleted = task?.state === COMPLETED_STATE;
  const canComplete = task !== null && COMPLETABLE_STATES.includes(task.state);
  // Workflow origin (#68): null for manual tasks and rows without valid
  // metadata, so the origin section simply does not render for them.
  const origin = taskWorkflowOrigin(task);

  const submitCompletion = async (event: React.FormEvent) => {
    event.preventDefault();
    if (task === null) return;

    const trimmed = note.trim();
    if (trimmed === '') {
      setNoteError('A result note is required: describe what the task achieved.');
      return;
    }

    setNoteError(null);
    setCompleting(true);
    try {
      const completed = await completeTask.mutateAsync({ id: task.id, note: trimmed });
      setNote('');
      onCompleted(completed);
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : 'Failed to complete the task');
    } finally {
      setCompleting(false);
    }
  };

  return (
    <div
      className="fixed top-14 right-0 bottom-0 z-40 w-full sm:w-[380px] border-l bg-background shadow-lg overflow-y-auto"
      data-testid="task-drawer"
      role="dialog"
      aria-label={`Task details: ${task?.title ?? ''}`}
    >
      <div className="flex items-center justify-between gap-2 p-4 border-b">
        <h2 className="text-lg font-semibold truncate">{task?.title ?? 'Task details'}</h2>
        <Button
          variant="ghost"
          size="icon"
          onClick={onClose}
          aria-label="Close task details"
          data-testid="task-drawer-close"
          ref={closeRef}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      {error && (
        <p className="p-4 text-sm text-destructive" data-testid="task-drawer-error" role="alert">
          {error}
        </p>
      )}

      {loading && !task && (
        <p className="p-4 text-sm text-muted-foreground" data-testid="task-drawer-loading">
          Loading task details…
        </p>
      )}

      {task && (
        <div className="p-4 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" data-testid="task-drawer-state">
              {labelForState(task.state)}
            </Badge>
            <Badge variant="secondary">Priority {task.priority}</Badge>
            <span className="text-xs text-muted-foreground" data-testid="task-drawer-created">
              Created {formatTimestamp(task.createdAt)}
            </span>
            <span className="text-xs text-muted-foreground">Updated {formatTimestamp(task.updatedAt)}</span>
          </div>

          <p className="text-sm" data-testid="task-drawer-description">
            {displayText(task.description, 'No description yet.')}
          </p>

          {/* Workflow origin (#68): links the task back to the execution that
               created it. Only rendered when the task carries valid origin
               metadata; nothing is fabricated for manual tasks. */}
          {origin !== null && (
            <div className="rounded-md border p-3 space-y-1" data-testid="task-drawer-origin">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
                Workflow origin
              </h3>
              <p className="text-sm" data-testid="task-origin-detail">
                {origin.workflowName ?? 'Workflow'}
                {origin.stageName !== undefined ? ` · ${origin.stageName}` : ''}
              </p>
              {/* The Workflow Monitor is the view of a workflow execution, so
                   the link deep-links into it for the originating execution
                   (Workflow.tsx opens the Monitor from these query params). */}
              <Link
                to={
                  origin.workflowId === undefined
                    ? '/workflow'
                    : `/workflow?workflowId=${encodeURIComponent(origin.workflowId)}&executionId=${encodeURIComponent(origin.executionId)}`
                }
                className="text-sm text-primary underline underline-offset-4"
                data-testid="task-origin-execution-link"
              >
                Open execution {origin.executionId}
              </Link>
            </div>
          )}

          {/* Completion: either the recorded result, or the form that captures one. */}
          {isCompleted ? (
            <div className="rounded-md border p-3" data-testid="completion-record">
              <div className="flex items-center gap-2 mb-1">
                <CheckCircle2 className="h-4 w-4 text-green-500" />
                <span className="text-sm font-semibold">Completed</span>
              </div>
              <p className="text-sm" data-testid="completion-note-value">
                {task.completionNote ?? 'No result note was recorded for this task.'}
              </p>
              {completionEvent(events) && (
                <p className="text-xs text-muted-foreground mt-1">
                  Closed {formatTimestamp(completionEvent(events)!.createdAt)}
                </p>
              )}
            </div>
          ) : canComplete ? (
            <form onSubmit={(event) => { void submitCompletion(event); }} className="space-y-2">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
                Complete this task
              </h3>
              <label className="sr-only" htmlFor="completion-note">
                Result note
              </label>
              <textarea
                id="completion-note"
                data-testid="completion-note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="What was achieved? Required before the task can be closed."
                className="w-full min-h-[80px] rounded-md border border-input bg-background p-2 text-sm"
              />
              {noteError && (
                <p className="text-sm text-destructive" data-testid="completion-error" role="alert">
                  {noteError}
                </p>
              )}
              <Button
                type="submit"
                data-testid="complete-task"
                disabled={completing || completeTask.isPending}
              >
                {completing ? 'Completing…' : 'Complete task'}
              </Button>
            </form>
          ) : (
            <p className="text-sm text-muted-foreground" data-testid="completion-unavailable">
              A task in {labelForState(task.state)} cannot be completed yet: it has to enter the
              pipeline first.
            </p>
          )}

          <div>
            <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground mb-2">
              History
            </h3>
            {events.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="task-drawer-history-empty">
                No recorded events for this task.
              </p>
            ) : (
              <ul className="space-y-2">
                {events.map((event: TaskHistoryEvent, index: number) => (
                  <li
                    key={`${event.seq ?? index}`}
                    className="rounded-md border p-2 text-sm"
                    data-testid="task-drawer-event"
                  >
                    <span className="font-medium">{event.eventType}</span>
                    {event.fromState && event.toState
                      ? `: ${labelForState(event.fromState)} → ${labelForState(event.toState)}`
                      : ''}
                    {event.detail && (
                      <p className="text-xs text-muted-foreground mt-1">{event.detail}</p>
                    )}
                    <span className="text-xs text-muted-foreground">
                      {formatTimestamp(event.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

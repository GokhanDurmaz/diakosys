import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { COLUMN_LABELS } from '../../api/task-groups';
import type { Task, TaskHistoryEvent } from '../../api/types';

interface TaskDrawerProps {
  task: Task | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
}

function formatTimestamp(value: number | string): string {
  const date = new Date(typeof value === 'number' ? value : Number(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function labelForState(state: string | null): string {
  if (!state) return '';
  return COLUMN_LABELS[state as Task['state']] ?? state;
}

/**
 * Right-hand detail panel for one task. It is opened by clicking a card on the
 * board, by pressing Enter on a focused card, or through the ?task= query
 * parameter so a search result or a notification can link straight to a task.
 */
export function TaskDrawer({ task, loading, error, onClose }: TaskDrawerProps) {
  const closeRef = useRef<HTMLButtonElement>(null);

  // Focus the close control when the panel opens so Escape and Tab behave.
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  const events = task?.events ?? [];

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
            {task.description || 'No description yet.'}
          </p>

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

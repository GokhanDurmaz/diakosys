import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTasks, useCreateTask, useUpdateTask, useDeleteTask } from '../api/hooks';
import type { Task, TaskState, QueryParams } from '../api/types';
import {
  BOARD_STATES,
  COLUMN_LABELS,
  COMPLETED_STATE,
  COMPLETED_HISTORY_LIMIT,
  TASK_FETCH_LIMIT,
} from '../api/task-groups';
import { liveEvents } from '../api/live-events';
import { api } from '../api/client';
import { textOr } from '../utils/display';
import { originLabel, taskWorkflowOrigin } from '../utils/task-origin';
import { TaskDrawer } from '../components/kanban/task-drawer';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Badge } from '../components/ui/badge';
import { Plus, RefreshCw, AlertCircle } from 'lucide-react';
import { cn } from '../theme/hooks';

// The board only holds the states a task can still move through. Completed
// tasks are listed in the history section below instead of as a column. The
// ordering and labels come from api/task-groups.ts so every page partitions the
// lifecycle the same way.
const TASK_COLUMN_ORDER = BOARD_STATES;

/**
 * Auto-scroll tuning for the horizontal board.
 *
 * AUTO_SCROLL_EDGE is the band, in pixels, next to a board edge inside which a
 * dragged card drives the board. Speed grows linearly from MIN_SPEED at the
 * outer boundary of that band to MAX_SPEED at the edge itself, so the board
 * accelerates as the pointer pushes further into the edge instead of jumping in
 * fixed steps.
 */
const AUTO_SCROLL_EDGE = 90;
const AUTO_SCROLL_MIN_SPEED = 140;
const AUTO_SCROLL_MAX_SPEED = 620;

export function BacklogPage() {
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [localTasks, setLocalTasks] = useState<Task[]>([]);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskPriority, setNewTaskPriority] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [boardScrollsSideways, setBoardScrollsSideways] = useState(false);
  const [activeColumn, setActiveColumn] = useState<TaskState | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();

  /**
   * Horizontal auto-scroll while dragging.
   *
   * `direction` is the direction the pointer is pushing the board, `intensity`
   * is how close the pointer is to that edge (0 at the boundary of the
   * activation zone, 1 at the very edge), and `boardLeft`/`boardRight` are
   * cached at drag start so the animation loop never has to measure the board
   * again.
   */
  const boardRef = useRef<HTMLDivElement>(null);
  /**
   * The status the the strip navigated to most recently. The strip keeps it
   * highlighted while that column is still fully on screen, so a click does not
   * immediately flip the highlight to a neighbouring column.
   */
  const focusedColumnRef = useRef<TaskState | null>(null);
  const autoScrollRef = useRef<{
    raf: number | null;
    direction: number;
    intensity: number;
    pointerX: number;
    boardLeft: number;
    boardRight: number;
    lastFrame: number;
  }>({
    raf: null,
    direction: 0,
    intensity: 0,
    pointerX: 0,
    boardLeft: 0,
    boardRight: 0,
    lastFrame: 0,
  });
  const scrollSyncFrameRef = useRef<number | null>(null);

  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(searchParams.get('task'));
  const [drawerTask, setDrawerTask] = useState<Task | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  const isProcessingUpdateRef = useRef<Set<string>>(new Set());

  const {
    data: tasksData,
    isLoading: loadingTasks,
    refetch: refetchTasks,
  } = useTasks({ limit: TASK_FETCH_LIMIT, offset: 0 });
  const createTask = useCreateTask();
  const updateTask = useUpdateTask();
  const deleteTask = useDeleteTask();

  // Completed-task history: a paginated, searchable view over the DONE rows.
  // The tasks stay in the store; they are only removed from the active board.
  const [historySearch, setHistorySearch] = useState('');
  const [historyOffset, setHistoryOffset] = useState(0);
  const historyParams: QueryParams = {
    state: COMPLETED_STATE,
    limit: COMPLETED_HISTORY_LIMIT,
    offset: historyOffset,
  };
  if (historySearch.trim() !== '') {
    historyParams.q = historySearch.trim();
  }
  const { data: historyData, isLoading: loadingHistory } = useTasks(historyParams);

  const openTask = (taskId: string) => {
    setDrawerTaskId(taskId);
    searchParams.set('task', taskId);
    setSearchParams(searchParams);
  };

  const closeTask = () => {
    setDrawerTaskId(null);
    searchParams.delete('task');
    setSearchParams(searchParams);
  };

  // The detail panel loads the single task from the API: the board list carries
  // no event history, and the detail view needs it.
  useEffect(() => {
    if (!drawerTaskId) {
      setDrawerTask(null);
      setDrawerError(null);
      return;
    }

    setDrawerLoading(true);
    setDrawerError(null);
    api.tasks
      .get(drawerTaskId)
      .then((task) => setDrawerTask(task))
      .catch((error: Error) => setDrawerError(error.message || 'Failed to load task details'))
      .finally(() => setDrawerLoading(false));
  }, [drawerTaskId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drawerTaskId) closeTask();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [drawerTaskId]);

  useEffect(() => {
    if (tasksData) {
      setLocalTasks(tasksData.items.map((task: Task) => ({
        ...task,
        state: task.state,
      })));
    }
  }, [tasksData]);

  // Real-time task synchronization through the shared SSE provider. The
  // provider owns the single connection; the page only reacts to task events.
  useEffect(() => {
    const unsubscribe = liveEvents.subscribe((event) => {
      // Only react to task-related events
      if (event.eventType === 'task.created' ||
          event.eventType === 'task.transitioned' ||
          event.eventType === 'task.deleted') {

        if (!isProcessingUpdateRef.current.has(event.aggregateId)) {
          setLocalTasks(prevTasks => {
            let changed = false;
            const updatedTasks = prevTasks.map(task => {
              if (task.id === event.aggregateId) {
                changed = true;
                if (event.eventType === 'task.created') {
                  return { ...task, state: (event.payload.initialStatus as TaskState) };
                } else if (event.eventType === 'task.deleted') {
                  return null;
                } else if (event.eventType === 'task.transitioned') {
                  return { ...task, state: event.payload.toState as TaskState, updatedAt: new Date().toISOString() };
                }
              }
              return task;
            }).filter((t): t is Task => !!t);

            if (event.eventType === 'task.created' && !prevTasks.find(t => t.id === event.aggregateId)) {
              changed = true;
              updatedTasks.push({
                id: event.aggregateId,
                title: textOr(event.payload.title),
                description: textOr(event.payload.description),
                priority: Number(event.payload.priority ?? 0),
                state: event.payload.initialStatus as TaskState,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                events: [],
              });
            }

            return changed ? updatedTasks : prevTasks;
          });
        }
      }
    });

    return () => {
      unsubscribe();
      isProcessingUpdateRef.current.clear();
    };
  }, []);

  /**
   * Stop the auto-scroll loop and clear every drag-related resource: the frame
   * handle, the zone state and the marker attribute tests read.
   */
  function stopAutoScroll(): void {
    const state = autoScrollRef.current;
    if (state.raf !== null) {
      cancelAnimationFrame(state.raf);
      state.raf = null;
    }
    state.direction = 0;
    state.intensity = 0;
    state.lastFrame = 0;
    boardRef.current?.removeAttribute('data-auto-scroll');
  }

  /**
   * Scroll the board while the pointer stays inside an edge band. The delta is
   * derived from the frame time, so the movement is frame-rate independent and
   * never a fixed pixel jump. Only two cached numbers and the container's own
   * scroll position are read per frame.
   */
  function startAutoScroll(): void {
    const state = autoScrollRef.current;
    if (state.raf !== null) return;

    const step = (frame: number) => {
      const current = autoScrollRef.current;
      const board = boardRef.current;

      if (!board || current.direction === 0) {
        stopAutoScroll();
        return;
      }

      // The pointer left the board: stop rather than scroll on stale position.
      if (current.pointerX < current.boardLeft || current.pointerX > current.boardRight) {
        stopAutoScroll();
        return;
      }

      const seconds = current.lastFrame > 0
        ? Math.min((frame - current.lastFrame) / 1000, 0.1)
        : 0.016;
      current.lastFrame = frame;

      const speed = AUTO_SCROLL_MIN_SPEED + current.intensity * (AUTO_SCROLL_MAX_SPEED - AUTO_SCROLL_MIN_SPEED);
      const maxScroll = board.scrollWidth - board.clientWidth;
      const next = Math.max(0, Math.min(maxScroll, board.scrollLeft + current.direction * speed * seconds));
      if (next !== board.scrollLeft) board.scrollLeft = next;

      current.raf = requestAnimationFrame(step);
    };

    state.raf = requestAnimationFrame(step);
  }

  /**
   * Decide from the current pointer position whether the board should scroll and
   * how fast. Called from the drag's own `dragover` stream, so it reuses the
   * existing HTML5 drag lifecycle instead of installing a second drag system.
   */
  function updateAutoScrollZone(pointerX: number): void {
    const board = boardRef.current;
    if (!board) return;

    const rect = board.getBoundingClientRect();
    const state = autoScrollRef.current;
    state.boardLeft = rect.left;
    state.boardRight = rect.right;
    state.pointerX = pointerX;

    const distanceFromLeft = pointerX - rect.left;
    const distanceFromRight = rect.right - pointerX;

    if (distanceFromLeft >= AUTO_SCROLL_EDGE && distanceFromRight >= AUTO_SCROLL_EDGE) {
      stopAutoScroll();
      return;
    }

    const towardsLeft = distanceFromLeft <= distanceFromRight;
    const distance = towardsLeft ? distanceFromLeft : distanceFromRight;

    state.direction = towardsLeft ? -1 : 1;
    state.intensity = Math.min(1, Math.max(0, (AUTO_SCROLL_EDGE - distance) / AUTO_SCROLL_EDGE));
    board.setAttribute('data-auto-scroll', towardsLeft ? 'left' : 'right');
    startAutoScroll();
  }

  /**
   * The status strip is the entry point for a column that is off screen: it
   * moves the board's own scroll position, so the strip and the board can never
   * disagree.
   */
  function focusColumn(state: TaskState): void {
    const board = boardRef.current;
    if (!board) return;

    const column = board.querySelector(`[data-testid="kanban-column"][data-state="${state}"]`);
    if (!column) return;

    focusedColumnRef.current = state;

    if (boardScrollsSideways) {
      const boardRect = board.getBoundingClientRect();
      const columnRect = column.getBoundingClientRect();
      const maxScroll = board.scrollWidth - board.clientWidth;
      const target = board.scrollLeft + (columnRect.left - boardRect.left);
      board.scrollLeft = Math.max(0, Math.min(maxScroll, target));
    } else {
      // Below 768px the columns stack vertically, so the page scroll is the
      // one that has to move.
      column.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    setActiveColumn(state);
  }

  /**
   * Which strip item matches the board's current scroll position.
   *
   * Several status columns are on screen at once, so the rule has to be explicit:
   *   1. the column the strip navigated to, while it is still fully on screen;
   *   2. otherwise the first status column that is fully inside the viewport;
   *   3. otherwise the column with the largest visible slice.
   *
   * Above 768px the board scrolls sideways and its own viewport is the visible
   * region. Below it the columns stack vertically, so the page scroll decides
   * which column the user is looking at. The same rule applies either way.
   */
  function syncActiveColumn(): void {
    const board = boardRef.current;
    if (!board) return;

    const sideways = board.scrollWidth > board.clientWidth + 1;
    const boardRect = board.getBoundingClientRect();

    const visible: { state: TaskState; overlap: number; fullyVisible: boolean }[] = [];

    for (const state of TASK_COLUMN_ORDER) {
      const column = board.querySelector(`[data-testid="kanban-column"][data-state="${state}"]`);
      if (!column) continue;

      const rect = column.getBoundingClientRect();
      const low = sideways ? rect.left : rect.top;
      const high = sideways ? rect.right : rect.bottom;
      const viewLow = sideways ? boardRect.left : 0;
      const viewHigh = sideways ? boardRect.right : window.innerHeight;
      const extent = sideways ? rect.width : rect.height;

      const overlap = Math.min(high, viewHigh) - Math.max(low, viewLow);
      if (overlap <= 0) continue;

      visible.push({ state, overlap, fullyVisible: overlap >= extent - 1 });
    }

    if (visible.length === 0) {
      setActiveColumn(null);
      return;
    }

    const anchored = visible.find((column) => column.state === focusedColumnRef.current && column.fullyVisible);
    if (anchored) {
      setActiveColumn(anchored.state);
      return;
    }

    const fullyVisible = visible.find((column) => column.fullyVisible);
    if (fullyVisible) {
      setActiveColumn(fullyVisible.state);
      return;
    }

    let widest = visible[0];
    for (const column of visible) {
      if (column.overlap > widest.overlap) widest = column;
    }
    setActiveColumn(widest.state);
  }

  const handleDragStart = (e: React.DragEvent<HTMLDivElement>, taskId: string) => {
    setDraggedTaskId(taskId);
    setIsDragging(true);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', taskId);

    const board = boardRef.current;
    if (board) {
      const rect = board.getBoundingClientRect();
      autoScrollRef.current.boardLeft = rect.left;
      autoScrollRef.current.boardRight = rect.right;
      autoScrollRef.current.pointerX = e.clientX;
    }
  };

  // `dragover` bubbles from the column under the pointer up to the board, so one
  // handler on the container covers every column.
  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    updateAutoScrollZone(e.clientX);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    const state = autoScrollRef.current;
    if (e.clientX < state.boardLeft || e.clientX > state.boardRight) {
      stopAutoScroll();
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>, targetState: TaskState) => {
    e.preventDefault();
    stopAutoScroll();
    setIsDragging(false);
    setDraggedTaskId(null);

    if (!draggedTaskId) return;

    isProcessingUpdateRef.current.add(draggedTaskId);

    try {
      // Update task mutation - use .mutate() method
      updateTask.mutate?.({ id: draggedTaskId, data: { state: targetState } });
    } catch (err) {
      console.error(`Failed to transition task ${draggedTaskId}:`, err);
      alert(`Failed to move task: ${err instanceof Error ? err.message : String(err)}`);
      isProcessingUpdateRef.current.delete(draggedTaskId);
    }
  };

  const handleDragEnd = () => {
    stopAutoScroll();
    setDraggedTaskId(null);
    setIsDragging(false);
  };

  const handleCreateTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTaskTitle.trim()) return;

    // Create task mutation
    createTask.mutate?.({
      title: newTaskTitle.trim(),
      description: '',
      priority: Number(newTaskPriority),
    });

    setNewTaskTitle('');
    setNewTaskPriority(0);
  };

  const handleDeleteTask = async (taskId: string) => {
    if (!confirm('Are you sure you want to delete this task?')) return;
    try {
      await deleteTask.mutateAsync(taskId);
    } catch (err) {
      console.error('Failed to delete task:', err);
      alert(`Failed to delete task: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /**
   * A completed task leaves the board and enters the history list. The server
   * response is the source of truth for its new state and note; the mutation
   * invalidates the cached task queries so the history page refetches.
   */
  const handleCompleted = (completed: Task) => {
    setDrawerTask(completed);
    setLocalTasks((prevTasks) =>
      prevTasks.map((task) =>
        task.id === completed.id
          ? {
            ...task,
            state: completed.state,
            completionNote: completed.completionNote ?? null,
          }
          : task,
      ),
    );
    setHistoryOffset(0);
    setHistorySearch('');
  };

  // The board scrolls sideways once the columns no longer fit in the page. The
  // hint tells the user that columns exist beyond the right edge instead of
  // leaving them to assume the board is complete.
  const measureBoard = () => {
    const board = document.getElementById('kanban-board');
    if (!board) return;
    setBoardScrollsSideways(board.scrollWidth > board.clientWidth + 1);
  };

  useEffect(() => {
    if (loadingTasks) return;
    measureBoard();
  }, [loadingTasks, localTasks]);

  /**
   * The status strip follows the scroll position, it does not set it. The board
   * scroll event covers the sideways board; when the columns stack vertically the
   * page scroll is the one that moves, so both are observed. The same effect
   * tears the drag frame loop down when the page unmounts.
   */
  useEffect(() => {
    const board = boardRef.current;
    if (!board) return;

    const onScroll = () => {
      if (scrollSyncFrameRef.current !== null) return;
      scrollSyncFrameRef.current = requestAnimationFrame(() => {
        scrollSyncFrameRef.current = null;
        syncActiveColumn();
      });
    };

    board.addEventListener('scroll', onScroll);
    window.addEventListener('scroll', onScroll);
    syncActiveColumn();

    return () => {
      board.removeEventListener('scroll', onScroll);
      window.removeEventListener('scroll', onScroll);
      if (scrollSyncFrameRef.current !== null) {
        cancelAnimationFrame(scrollSyncFrameRef.current);
        scrollSyncFrameRef.current = null;
      }
      stopAutoScroll();
    };
  }, [loadingTasks, localTasks]);

  const getTasksByStatus = () => {
    const grouped: Record<TaskState, Task[]> = {} as Record<TaskState, Task[]>;
    TASK_COLUMN_ORDER.forEach((status) => {
      grouped[status] = localTasks.filter((t) => t.state === status);
    });
    return grouped;
  };

  const tasksByStatus = getTasksByStatus();

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight bg-background">Backlog</h1>
          <p className="text-muted-foreground mt-1">Manage your tasks across all workflow stages</p>
        </div>
        <div className="flex items-center gap-2">
          {/* The single live-update indicator lives in the global header. */}
          <Button variant="outline" size="sm" onClick={() => void refetchTasks()} data-testid="backlog-refresh">
            <RefreshCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
        </div>
      </div>

      {/* The board only shows the rows the task endpoint returned. When the
          store is larger than the fetched page the page says so instead of
          implying the counts are complete. */}
      {tasksData && tasksData.items.length < tasksData.total && (
        <div
          className="rounded-lg border border-yellow-500/50 bg-yellow-500/10 p-4 text-sm"
          data-testid="backlog-truncation"
          role="status"
        >
          Showing the first {tasksData.items.length} of {tasksData.total} tasks; the
          column counts cover this page only.
        </div>
      )}

      {/* Create Task Form */}
      <Card>
        <CardHeader>
          <CardTitle>Add New Task</CardTitle>
          <CardDescription>Create a new task to add to the backlog</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleCreateTask} className="flex flex-col sm:flex-row gap-3">
            <div className="flex-1">
              <Label htmlFor="task-title">Title</Label>
              <Input
                id="task-title"
                value={newTaskTitle}
                onChange={(e) => setNewTaskTitle(e.target.value)}
                placeholder="Enter task title..."
                required
              />
            </div>
            <div>
              <Label htmlFor="task-priority">Priority (0-10)</Label>
              <Input
                id="task-priority"
                type="number"
                min="0"
                max="10"
                value={newTaskPriority}
                onChange={(e) => setNewTaskPriority(parseInt(e.target.value, 10))}
              />
            </div>
            <Button type="submit" disabled={createTask.isPending || !newTaskTitle.trim()} id="btn-create-task">
              <Plus className="mr-2 h-4 w-4" />
              Create Task
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* Kanban Columns */}
      {boardScrollsSideways && (
        <p className="text-xs text-muted-foreground" data-testid="board-scroll-hint">
          {TASK_COLUMN_ORDER.length} status columns side by side; scroll the board
          sideways to reach the ones off screen.
        </p>
      )}

      {/* Status strip. The board's horizontal scrollbar sits at the bottom of a
          tall board, so this sticky row is the practical way to reach a column
          that is currently off screen. Clicking a status moves the board itself,
          which keeps the strip and the board scroll position in sync. */}
      <nav className="kanban-nav" data-testid="kanban-nav" aria-label="Kanban status navigation">
        {TASK_COLUMN_ORDER.map((status) => (
          <button
            key={status}
            type="button"
            data-testid="kanban-nav-item"
            data-state={status}
            aria-current={activeColumn === status ? 'true' : undefined}
            className={cn(
              'kanban-nav__item',
              activeColumn === status && 'kanban-nav__item--active',
            )}
            onClick={() => focusColumn(status)}
          >
            <span>{COLUMN_LABELS[status]}</span>
            <span className="kanban-nav__count">{loadingTasks ? '…' : tasksByStatus[status].length}</span>
          </button>
        ))}
      </nav>

      <div
        id="kanban-board"
        ref={boardRef}
        data-testid="kanban-board"
        className="kanban-board"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
      >
        {TASK_COLUMN_ORDER.map((status) => {
          const columnTasks = tasksByStatus[status];

          return (
            <div
              key={status}
              data-testid="kanban-column"
              data-state={status}
              aria-label={`${COLUMN_LABELS[status]} column, ${columnTasks.length} tasks`}
              onDrop={(e) => { void handleDrop(e, status); }}
              className={cn(
                'kanban-column rounded-lg border p-3 min-h-[200px] bg-card/50',
                isDragging && 'border-primary/50 bg-primary/5',
                'transition-colors duration-200'
              )}
            >
              <div className="kanban-column__header flex items-center justify-between gap-2 mb-3">
                <h3 className="font-semibold text-sm uppercase tracking-wide text-muted-foreground">
                  {COLUMN_LABELS[status]}
                </h3>
                <div className="flex items-center gap-2">
                  <Badge variant="outline" className="text-xs" data-testid="kanban-column-count">
                    {loadingTasks ? '…' : columnTasks.length}
                  </Badge>
                </div>
              </div>

              <div className="kanban-column__list">
                {/* Empty State */}
                {columnTasks.length === 0 && !loadingTasks && (
                  <div className="py-8 text-center text-sm text-muted-foreground border-2 border-dashed rounded-md">
                    No tasks
                  </div>
                )}

                {/* Loading State */}
                {loadingTasks && (
                  <div className="py-8 text-center">
                    <RefreshCw className="h-6 w-6 animate-spin mx-auto mb-2 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">Loading...</p>
                  </div>
                )}

                {/* Task Items */}
                {!loadingTasks && columnTasks.map((task) => {
                  // Workflow-origin badge (#68): only tasks whose execution
                  // metadata carries a valid origin show it; manual tasks and
                  // legacy rows render exactly as before.
                  const origin = taskWorkflowOrigin(task);
                  return (
                  <div
                    key={task.id}
                    draggable
                    data-testid="task-card"
                    data-id={task.id}
                    data-state={task.state}
                    tabIndex={0}
                    role="button"
                    aria-label={`Open details for ${task.title}`}
                    onDragStart={(e) => handleDragStart(e, task.id)}
                    onDragEnd={handleDragEnd}
                    onClick={() => openTask(task.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openTask(task.id);
                      }
                    }}
                    className={cn(
                      'rounded-md border p-3 mb-2 bg-card cursor-move shadow-sm',
                      'hover:shadow-md transition-shadow duration-200',
                      draggedTaskId === task.id && 'ring-2 ring-primary/50 opacity-70'
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-sm truncate">{task.title}</p>
                        <div className="flex items-center gap-2 mt-2">
                          <Badge variant="secondary" className="text-xs">
                            Priority {task.priority}
                          </Badge>
                          {origin !== null && (
                            <Badge
                              variant="outline"
                              className="text-xs max-w-[140px] truncate"
                              data-testid="task-origin-badge"
                              title={originLabel(origin)}
                            >
                              {originLabel(origin)}
                            </Badge>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Task Actions */}
                    <div className="flex items-center justify-between mt-3 pt-3 border-t">
                      <span className="text-xs text-muted-foreground">
                        {new Date(task.createdAt).toLocaleDateString()}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="btn-delete-task"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteTask(task.id);
                        }}
                        className="h-6 w-6 p-0 text-destructive hover:text-destructive hover:bg-destructive/10"
                        title="Delete task"
                      >
                        <AlertCircle className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Completed-task history: closed tasks are searchable and paginated,
          and they are counted by Overview as completed, never as active. */}
      <Card>
        <CardHeader>
          <CardTitle>Completed tasks</CardTitle>
          <CardDescription>
            Every closed task stays in the store with the result note it was completed with.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-col sm:flex-row gap-2">
            <Label htmlFor="completed-search">Search completed tasks</Label>
            <Input
              id="completed-search"
              data-testid="completed-search"
              value={historySearch}
              onChange={(event) => {
                setHistorySearch(event.target.value);
                setHistoryOffset(0);
              }}
              placeholder="Search by title or description"
            />
          </div>

          <p className="text-sm text-muted-foreground" data-testid="completed-total">
            {loadingHistory
              ? 'Loading completed tasks…'
              : `${historyData?.total ?? 0} completed task${historyData?.total === 1 ? '' : 's'}`}
          </p>

          {loadingHistory && (
            <p className="text-sm text-muted-foreground" data-testid="completed-loading">
              Loading…
            </p>
          )}

          {!loadingHistory && historyData?.items.length === 0 && (
            <p className="text-sm text-muted-foreground" data-testid="completed-empty">
              {historySearch.trim()
                ? `No completed tasks match “${historySearch.trim()}”.`
                : 'No tasks have been completed yet.'}
            </p>
          )}

          {!loadingHistory && historyData && historyData.items.length > 0 && (
            <ul className="space-y-2" data-testid="completed-list">
              {historyData.items.map((task) => (
                <li
                  key={task.id}
                  data-testid="completed-task"
                  data-id={task.id}
                  className="rounded-md border p-3 bg-card"
                >
                  <button
                    type="button"
                    className="font-medium text-sm"
                    onClick={() => openTask(task.id)}
                  >
                    {task.title}
                  </button>
                  <p className="text-sm text-muted-foreground mt-1" data-testid="completed-note">
                    {task.completionNote ?? 'No result note recorded.'}
                  </p>
                </li>
              ))}
            </ul>
          )}

          {historyData && historyData.total > historyData.items.length && (
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                data-testid="completed-prev"
                disabled={historyOffset === 0}
                onClick={() => setHistoryOffset((offset) => Math.max(0, offset - COMPLETED_HISTORY_LIMIT))}
              >
                Previous
              </Button>
              <span className="text-xs text-muted-foreground">
                Showing {historyData.items.length} of {historyData.total}
              </span>
              <Button
                variant="outline"
                size="sm"
                data-testid="completed-next"
                disabled={historyOffset + historyData.items.length >= historyData.total}
                onClick={() => setHistoryOffset((offset) => offset + COMPLETED_HISTORY_LIMIT)}
              >
                Next
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {drawerTaskId && (
        <TaskDrawer
          task={drawerTask}
          loading={drawerLoading}
          error={drawerError}
          onClose={closeTask}
          onCompleted={handleCompleted}
        />
      )}
    </div>
  );
}

// API Types based on Phase 0a OpenAPI specification

export interface ApiError {
  message: string;
  statusCode?: number;
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  priority: number;
  state: TaskState;
  createdAt: string;
  updatedAt: string;
  events?: Event[];
}

export type TaskState =
  | 'DISCOVERED'
  | 'BACKLOG'
  | 'READY'
  | 'IN_PROGRESS'
  | 'REVIEW'
  | 'VERIFYING'
  | 'BLOCKED'
  | 'FAILED'
  | 'DONE';

export interface Event {
  level: 'info' | 'warning' | 'error';
  operation: string;
  stage?: string;
  event: string;
  timestamp: string;
  details?: Record<string, unknown>;
}

export interface ExecutionSummary {
  id: string;
  status: string;
  tasksProcessed: number;
  duration: string;
  completedAt?: string;
}

export interface HealthResponse {
  healthy: boolean;
  databaseConnected: boolean;
  migrationCount: number;
  uptime?: string;
}

export interface PaginationParams {
  page?: number;
  limit?: number;
  state?: TaskState;
}

export interface PaginatedList<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface WorkflowStage {
  id: string;
  name: string;
  description?: string;
  instructions?: string;
  agentAssignments: string[];
  conditions?: Record<string, unknown>;
  order: number;
}

export interface Workflow {
  id: string;
  name: string;
  description: string;
  stages: WorkflowStage[];
  createdAt: number;
  updatedAt: number;
  projectDirectory?: string;
}

export interface Agent {
  id: string;
  name: string;
  description?: string;
  /** Catalog mode; workflow stages dispatch primary agents only. */
  mode?: 'primary' | 'subagent' | 'all';
  hidden?: boolean;
}

export interface WorkflowExecutionStage {
  stageIndex: number;
  status: 'pending' | 'running' | 'success' | 'failed';
  agentAssignments?: string[];
  startedAt?: number;
  completedAt?: number;
  output?: string;
  error?: string;
  retryHistory?: Array<{ attempt: number; error: string; started_at: number }>;
}

export interface WorkflowExecution {
  id: string;
  workflowId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  currentStage: number;
  totalStages: number;
  startedAt: number;
  completedAt: number | null;
  error?: string | null;
  stages: WorkflowExecutionStage[];
  /** Execution-wide retry attempts (backend caps retries at 3 per execution). */
  retryAttempts?: number;
}

export type WorkflowActivityKind =
  | 'stage.started'
  | 'stage.completed'
  | 'stage.failed'
  | 'step.started'
  | 'step.completed'
  | 'text.delta'
  | 'text.completed'
  | 'tool.started'
  | 'tool.completed'
  | 'tool.failed'
  | 'status';

export interface WorkflowActivityPayload {
  stageName?: string;
  agentId?: string;
  taskId?: string;
  step?: number;
  finish?: string;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  text?: string;
  tool?: string;
  toolCallId?: string;
  durationMs?: number;
  status?: string;
  attempt?: number;
  error?: string;
}

export interface WorkflowActivity {
  id: string;
  executionId: string;
  stageIndex: number;
  kind: WorkflowActivityKind;
  timestamp: number;
  /** Monotonic persistence order; absent on live-only events. */
  sequence?: number;
  payload: WorkflowActivityPayload;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DirectorySelection {
  cancelled: boolean;
  path?: string;
}

export interface Agent {
  id: string;
  name: string;
  description?: string;
  /** Catalog mode; workflow stages dispatch primary agents only. */
  mode?: 'primary' | 'subagent' | 'all';
  hidden?: boolean;
}

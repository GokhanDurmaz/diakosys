// API Types based on Phase 0a OpenAPI specification

import type { EventSortColumn, SortDirection } from '../utils/events-query.ts';

export interface ApiError {
  message: string;
  statusCode?: number;
}

/**
 * Values that may be sent as URL query parameters. Objects are deliberately
 * excluded: stringifying one into a query string produces unreadable output.
 */
export type QueryValue = string | number | boolean | bigint;
export type QueryParams = Record<string, QueryValue | null | undefined>;

export interface Task {
  id: string;
  title: string;
  description?: string;
  priority: number;
  state: TaskState;
  createdAt: string;
  updatedAt: string;
  /**
   * Result note recorded when the task was completed. Present only for tasks
   * closed through the completion workflow.
   */
  completionNote?: string | null;
  /**
   * Raw execution metadata the task row carries. Workflow-created tasks have
   * their origin fields here (populated at decomposition); manual tasks have
   * none. Narrow with `taskWorkflowOrigin` before rendering anything from it.
   */
  executionMetadata?: Record<string, unknown> | null;
  events?: TaskHistoryEvent[];
}

/**
 * One notification is a persisted event row. `readAt` is null while the event is
 * unread; the backend sets it when the header panel marks everything read.
 */
export interface NotificationRecord {
  id: string;
  timestamp: number;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  readAt: number | null;
  unread: boolean;
}

export interface NotificationList {
  items: NotificationRecord[];
  total: number;
  unread: number;
  limit: number;
  offset: number;
}

export interface NotificationMarkReadResult {
  marked: number;
  readAt: number;
  unread: number;
  total: number;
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

/**
 * One row of the `task_events` table, as returned by GET /api/tasks/:id.
 * `createdAt` is a millisecond timestamp, not an ISO string.
 */
export interface TaskHistoryEvent {
  seq: number;
  taskId: string;
  eventType: string;
  fromState: string | null;
  toState: string | null;
  detail: string | null;
  createdAt: number;
}

export interface ExecutionSummary {
  id: string;
  status: string;
  tasksProcessed: number;
  duration: string;
  completedAt?: string;
}

/**
 * Discovery run as returned by GET /api/executions (src/discovery.ts
 * DiscoveryRunRecord). `finishedAt` is null while a run is still active, so a
 * duration can only be computed for runs that actually finished.
 */
export interface DiscoveryRun {
  id: string;
  startedAt: number;
  finishedAt: number | null;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  areasTotal: number;
  areasCompleted: number;
  rawProposals: number;
  accepted: number;
  rejected: number;
  error: string | null;
  model: string | null;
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

/** Deterministic health states shared with the backend model registry. */
export type HealthStatus = 'healthy' | 'degraded' | 'offline' | 'unknown' | 'checking' | 'disabled';
export type HealthCheckKind = 'connectivity' | 'availability' | 'inference';

export interface ModelProvider {
  id: string;
  name: string;
  displayName: string | null;
  baseUrl: string;
  /** True when a credential is stored; the credential itself is never sent. */
  hasApiKey: boolean;
  enabled: boolean;
  status: HealthStatus;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
  lastErrorCategory: string | null;
  latencyMs: number | null;
  createdAt: number;
  updatedAt: number;
  modelCount?: number;
  assignmentCount?: number;
}

export interface RegisteredModel {
  id: string;
  providerId: string;
  providerName: string;
  providerModelId: string;
  displayName: string | null;
  enabled: boolean;
  status: HealthStatus;
  discoveredAt: number;
  lastSeenAt: number | null;
  /** Set when a provider refresh no longer listed this model. */
  disappearedAt: number | null;
  contextWindow: number | null;
  capabilities: string[] | null;
  metadata: Record<string, unknown> | null;
  latencyMs: number | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
  lastErrorCategory: string | null;
}

/** One agent's model assignment, enriched with provider/model detail views. */
export interface ModelAssignment {
  agentId: string;
  providerId: string;
  modelId: string;
  updatedAt: number;
  providerName: string;
  providerStatus: HealthStatus;
  providerBaseUrl: string;
  providerModelId: string;
  modelDisplayName: string | null;
  modelStatus: HealthStatus;
  modelEnabled: boolean;
  modelDisappearedAt: number | null;
}

export interface HealthHistoryEntry {
  id: number;
  entity: 'provider' | 'model';
  entityId: string;
  kind: HealthCheckKind;
  status: HealthStatus;
  latencyMs: number | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  error: string | null;
  errorCategory: string | null;
  checkedAt: number;
}

/** Result of a manual connectivity/inference check, safe to render. */
export interface ModelCheckOutcome {
  status: HealthStatus;
  latencyMs: number | null;
  error?: string;
  errorCategory?: string;
  modelIds?: string[];
}

export interface WorkflowExecutionStage {
  stageIndex: number;
  status: 'pending' | 'running' | 'success' | 'failed';
  agentAssignments?: string[];
  startedAt?: number;
  completedAt?: number;
  output?: string;
  error?: string;
  retryHistory?: { attempt: number; error: string; started_at: number }[];
  /**
   * Provider/model identity the stage actually ran with, snapshotted at stage
   * start by the backend. Absent on stages recorded before model management.
   */
  modelSnapshot?: {
    providerId: string | null;
    providerName: string;
    providerModelId: string;
    modelId: string | null;
  } | null;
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
  | 'status'
  | 'task.created'
  | 'task.transition';

export interface WorkflowActivityPayload {
  stageName?: string;
  agentId?: string;
  taskId?: string;
  /** Deliverable title carried by `task.created` rows. */
  title?: string;
  /** State pair carried by `task.transition` rows. */
  fromState?: string;
  toState?: string;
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

// ——— Phase 2D: Analytics & Observability ———

export interface ExecutionTrendPoint {
  bucketStart: string;
  bucketStartMs: number;
  executions: number;
  completed: number;
  failed: number;
  cancelled: number;
  averageDurationMs: number | null;
}

export interface ExecutionAnalytics {
  range: { from: string; to: string; fromMs: number; toMs: number };
  interval: string;
  totals: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    successRate: number | null;
    failureRate: number | null;
    averageDurationMs: number | null;
    finishedExecutions: number;
    retriedExecutions: number;
    totalRetryAttempts: number;
  };
  trend: ExecutionTrendPoint[];
}

export interface TaskTrendPoint {
  bucketStart: string;
  bucketStartMs: number;
  created: number;
  completed: number;
  backlogAtBucketEnd: number;
}

export interface TaskThroughputAnalytics {
  range: { from: string; to: string; fromMs: number; toMs: number };
  interval: string;
  totals: {
    allTasks: number;
    createdInRange: number;
    completedInRange: number;
    averageCompletionDurationMs: number | null;
    currentStatusSnapshot: Record<string, number>;
    backlogNow: number;
  };
  trend: TaskTrendPoint[];
  limitations: string[];
}

export interface AgentActivityPoint {
  bucketStart: string;
  bucketStartMs: number;
  stages: number;
  successes: number;
  failures: number;
  pending: number;
  averageDurationMs: number | null;
}

export interface AgentPerformanceEntry {
  agentId: string;
  stageCount: number;
  successCount: number;
  failedCount: number;
  pendingCount: number;
  successRate: number | null;
  averageDurationMs: number | null;
  errorDistribution: { error: string; count: number }[];
  activity: AgentActivityPoint[];
}

export interface AgentPerformanceAnalytics {
  range: { from: string; to: string; fromMs: number; toMs: number };
  interval: string;
  source: string;
  totals: {
    stagesInRange: number;
    stagesWithoutAgentAssignment: number;
  };
  agents: AgentPerformanceEntry[];
  note: string;
}

export interface EventLogEntry {
  sequence: number;
  id: string;
  timestamp: number;
  timestampIso: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  snippet: string;
}

export interface EventSearchResult {
  range: { from: string; to: string; fromMs: number; toMs: number };
  filters: Record<string, unknown>;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  sort: EventSortColumn;
  direction: SortDirection;
  /** Legacy cursor fields: in page mode limit equals pageSize and nextCursor is null. */
  limit: number;
  nextCursor: number | null;
  events: EventLogEntry[];
}

export interface Agent {
  id: string;
  name: string;
  description?: string;
  /** Catalog mode; workflow stages dispatch primary agents only. */
  mode?: 'primary' | 'subagent' | 'all';
  hidden?: boolean;
}

/**
 * One settings view from GET/PUT /api/settings/config. `null` means the value
 * is not saved in the configuration file — the effective value then comes from
 * the environment or the documented default shown alongside it.
 */
export interface SettingsConfigValues {
  endpoint: string | null;
  provider: string | null;
  modelId: string | null;
  modelName: string | null;
  agent: string | null;
  startupTimeoutMs: number | null;
  taskLeaseTtlMs: number | null;
  retry: { maxAttempts: number | null; baseMs: number | null; maxMs: number | null } | null;
  recoverOnStart: boolean | null;
  recoveryCheckIntervalMs: number | null;
  discoveryMaxProposals: number | null;
  discoveryMaxAreas: number | null;
}

export interface SettingsConfigResponse {
  /** Absolute path of the configuration file on the server. */
  configFile: string;
  exists: boolean;
  config: SettingsConfigValues;
  defaults: SettingsConfigValues;
}

/**
 * PUT payload: every field is optional; omitted fields keep their stored
 * value, `null` clears it. The server validates and merges atomically.
 */
export interface SettingsConfigPayload {
  endpoint?: string | null;
  provider?: string | null;
  modelId?: string | null;
  modelName?: string | null;
  agent?: string | null;
  startupTimeoutMs?: number | null;
  taskLeaseTtlMs?: number | null;
  retry?: { maxAttempts: number; baseMs: number; maxMs: number } | null;
  recoverOnStart?: boolean | null;
  recoveryCheckIntervalMs?: number | null;
  discoveryMaxProposals?: number | null;
  discoveryMaxAreas?: number | null;
}

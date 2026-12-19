import type { DatabaseSync } from "node:sqlite";
import type { SqlRow, SqlValue } from "./sql-row.ts";
import { resolveConfig } from "./config.ts";
import { withWriteTx } from "./tx.ts";
import { validateAssignments } from "./agent-catalog.ts";
import type { WorkflowValidationOptions } from "./agent-catalog.ts";
import { createWorkflowActivityTable } from "./workflow-activity.ts";

/**
 * Workflow definition for agent orchestration.
 *
 * A workflow consists of stages connected by transitions.
 * Each stage can be assigned agents and configured with execution parameters.
 */
export interface Workflow {
  id: string;
  name: string;
  description: string;
  projectDirectory?: string; // Optional project working directory for execution
  stages: WorkflowStage[];
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowStage {
  id: string;
  name: string;
  description?: string;
  instructions?: string;
  agentAssignments: string[]; // Agent IDs or names
  conditions?: Record<string, unknown>;
  order: number;
}

export type WorkflowId = string;

const WORKFLOW_TABLE_NAME = "workflows";
const STAGES_TABLE_NAME = "workflow_stages";

/**
 * JSON columns are stored as TEXT. Parsing returns `unknown` so callers must
 * narrow the value before it enters a domain type; malformed or missing data
 * falls back to the type's empty value instead of a cast.
 */
function parseJsonColumn(raw: SqlValue | undefined): unknown {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringArrayColumn(raw: SqlValue | undefined): string[] {
  const parsed = parseJsonColumn(raw);
  if (!Array.isArray(parsed)) return [];
  const values: string[] = [];
  for (const entry of parsed) {
    if (typeof entry === "string") values.push(entry);
  }
  return values;
}

function parseJsonRecordColumn(raw: SqlValue | undefined): Record<string, unknown> {
  const parsed = parseJsonColumn(raw);
  return isRecord(parsed) ? parsed : {};
}

function parseRetryHistoryColumn(
  raw: SqlValue | undefined,
): WorkflowExecutionStage["retryHistory"] {
  const parsed = parseJsonColumn(raw);
  if (!Array.isArray(parsed)) return undefined;
  const history: NonNullable<WorkflowExecutionStage["retryHistory"]> = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) continue;
    const { attempt, error, started_at: startedAt } = entry;
    if (typeof attempt !== "number" || typeof error !== "string" || typeof startedAt !== "number") {
      continue;
    }
    history.push({ attempt, error, started_at: startedAt });
  }
  return history;
}

/**
 * Map one persisted stage row to the domain shape. Both the workflow loader
 * and the execution path use this, so column names and JSON conversion stay in
 * one place.
 */
export function workflowStageFromRow(row: SqlRow): WorkflowStage {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    instructions: String(row.instructions ?? ""),
    agentAssignments: parseStringArrayColumn(row.agent_assignments),
    conditions: parseJsonRecordColumn(row.conditions),
    order: Number(row.order_index),
  };
}

/**
 * Create the workflows table.
 */
export function createWorkflowsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${WORKFLOW_TABLE_NAME} (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      project_directory TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_workflows_name ON ${WORKFLOW_TABLE_NAME}(name)
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${STAGES_TABLE_NAME} (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL REFERENCES ${WORKFLOW_TABLE_NAME}(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      instructions TEXT DEFAULT '',
      agent_assignments TEXT DEFAULT '[]',
      conditions TEXT DEFAULT '{}',
      order_index INTEGER NOT NULL,
      UNIQUE(workflow_id, order_index)
    )
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_stages_workflow ON ${STAGES_TABLE_NAME}(workflow_id)
  `);
}

/**
 * Create a new workflow.
 */
export function createWorkflow(
  db: DatabaseSync,
  workflow: Omit<Workflow, "createdAt" | "updatedAt">
): Workflow {
  const now = Date.now();

  // Generate a unique workflow ID if not provided
  const workflowId = workflow.id || `wf_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

  const stmt = db.prepare(`
    INSERT INTO ${WORKFLOW_TABLE_NAME} (id, name, description, project_directory, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  // An absent project directory is stored as '' and reported as undefined, so
  // callers never see the literal string "undefined" as a working directory.
  const projectDirectory = workflow.projectDirectory === undefined ? "" : String(workflow.projectDirectory);
  stmt.run(workflowId, workflow.name, workflow.description, projectDirectory, now, now);

  // Save stages
  saveWorkflowStages(db, workflow.id, workflow.stages);

  return {
    ...workflow,
    projectDirectory: projectDirectory || undefined,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Get a workflow by ID.
 */
export function getWorkflow(db: DatabaseSync, id: WorkflowId): Workflow | undefined {
  const workflowStmt = db.prepare(`SELECT * FROM ${WORKFLOW_TABLE_NAME} WHERE id = ?`);
  const row = workflowStmt.get(id) as SqlRow | undefined;

  if (!row) return undefined;

  // Get stages
  const stagesStmt = db.prepare(`SELECT * FROM ${STAGES_TABLE_NAME} WHERE workflow_id = ? ORDER BY order_index`);
  const stages = stagesStmt.all(id) as unknown as SqlRow[];

  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    projectDirectory: row.project_directory ? String(row.project_directory) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    stages: stages.map(workflowStageFromRow),
  };
}

/**
 * Update an existing workflow.
 */
export function updateWorkflow(
  db: DatabaseSync,
  workflow: Workflow
): Workflow {
  const stmt = db.prepare(`
    UPDATE ${WORKFLOW_TABLE_NAME}
    SET name = ?, description = ?, project_directory = ?, updated_at = ?
    WHERE id = ?
  `);

  stmt.run(workflow.name, workflow.description, String(workflow.projectDirectory ?? ''), Date.now(), workflow.id);

  // Save or update stages
  saveWorkflowStages(db, workflow.id, workflow.stages);

  return workflow;
}

/**
 * Delete a workflow and its stages.
 */
export function deleteWorkflow(db: DatabaseSync, id: WorkflowId): boolean {
  const stmt = db.prepare(`DELETE FROM ${WORKFLOW_TABLE_NAME} WHERE id = ?`);
  const result = stmt.run(id);

  // Stages will be auto-deleted due to ON DELETE CASCADE
  return result.changes > 0;
}

/**
 * List all workflows.
 */
function workflowFromRow(row: SqlRow, db: DatabaseSync): Workflow {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    projectDirectory: row.project_directory ? String(row.project_directory) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    stages: getWorkflowStagesForWorkflow(db, String(row.id)),
  };
}

/**
 * Case-insensitive substring filter over id, name, and description. Matching
 * the id lets a caller locate one exact workflow (used by the listing search
 * and by tests that must reach a workflow on any page); the trim makes an
 * all-whitespace search a no-op rather than a filter that matches nothing.
 */
function workflowSearchClause(search: string): { clause: string; params: string[] } {
  const needle = `%${search.trim()}%`;
  return {
    clause: `WHERE id LIKE ? OR name LIKE ? OR description LIKE ?`,
    params: [needle, needle, needle],
  };
}

export function listWorkflows(db: DatabaseSync, search?: string): Workflow[] {
  const trimmed = search?.trim() ?? "";
  const { clause, params } = trimmed ? workflowSearchClause(trimmed) : { clause: "", params: [] };
  const stmt = db.prepare(`SELECT * FROM ${WORKFLOW_TABLE_NAME} ${clause} ORDER BY updated_at DESC`);
  const rows = stmt.all(...params) as unknown as SqlRow[];

  return rows.map((row) => workflowFromRow(row, db));
}

export interface PageMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  offset: number;
}

/**
 * Pure pagination math, unit-tested directly. Clamps the page into
 * [1, totalPages] and the limit to >= 1, then derives the offset. An empty
 * result set reports one empty page (totalPages 1, offset 0) so callers never
 * render a zero-page control; a partially filled last page keeps its offset.
 */
export function computePageMeta(total: number, page: number, limit: number): PageMeta {
  const safeLimit = Math.max(1, Math.trunc(limit) || 1);
  const safeTotal = Math.max(0, Math.trunc(total) || 0);
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeLimit));
  const requested = Math.trunc(page) || 1;
  const safePage = Math.min(Math.max(1, requested), totalPages);
  return { total: safeTotal, page: safePage, limit: safeLimit, totalPages, offset: (safePage - 1) * safeLimit };
}

export interface PaginatedWorkflows {
  items: Workflow[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Server-side paged listing: one COUNT for the total (search-filtered), then a
 * LIMIT/OFFSET slice of the same ordered, filtered set. The envelope matches
 * the frontend `PaginatedList` shape so the page control and total stay
 * consistent with the rows actually rendered.
 */
export function listWorkflowsPaged(
  db: DatabaseSync,
  options: { page: number; limit: number; search?: string },
): PaginatedWorkflows {
  const trimmed = options.search?.trim() ?? "";
  const { clause, params } = trimmed ? workflowSearchClause(trimmed) : { clause: "", params: [] };
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS c FROM ${WORKFLOW_TABLE_NAME} ${clause}`)
    .get(...params) as { c: number };
  const meta = computePageMeta(Number(totalRow.c), options.page, options.limit);
  const rows = db
    .prepare(`SELECT * FROM ${WORKFLOW_TABLE_NAME} ${clause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
    .all(...params, meta.limit, meta.offset) as unknown as SqlRow[];

  return {
    items: rows.map((row) => workflowFromRow(row, db)),
    total: meta.total,
    page: meta.page,
    limit: meta.limit,
    totalPages: meta.totalPages,
  };
}

/**
 * Get stages for a specific workflow.
 */
function getWorkflowStagesForWorkflow(db: DatabaseSync, workflowId: string): WorkflowStage[] {
  const stmt = db.prepare(`SELECT * FROM ${STAGES_TABLE_NAME} WHERE workflow_id = ? ORDER BY order_index`);
  const stages = stmt.all(workflowId) as unknown as SqlRow[];

  return stages.map(workflowStageFromRow);
}

/**
 * Save workflow stages (insert or update).
 */
function saveWorkflowStages(db: DatabaseSync, workflowId: string, stages: WorkflowStage[]): void {
  // Clear existing stages for this workflow
  db.prepare(`DELETE FROM ${STAGES_TABLE_NAME} WHERE workflow_id = ?`).run(workflowId);

  // Insert new stages
  const insertStmt = db.prepare(`
    INSERT INTO ${STAGES_TABLE_NAME} (id, workflow_id, name, description, instructions,
                                     agent_assignments, conditions, order_index)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stages.forEach((stage) => {
    insertStmt.run(
      stage.id,
      workflowId,
      stage.name,
      stage.description ?? "",
      stage.instructions ?? "",
      JSON.stringify(stage.agentAssignments ?? []),
      stage.conditions ? JSON.stringify(stage.conditions) : "{}",
      stage.order
    );
  });
}

/**
 * Create a new workflow stage.
 */
export function createWorkflowStage(
  db: DatabaseSync,
  workflowId: string,
  stage: Omit<WorkflowStage, "id">
): WorkflowStage {
  const id = `${workflowId}_stage_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const nextOrder = getMaxStageOrder(db, workflowId) + 1;

  const stmt = db.prepare(`
    INSERT INTO ${STAGES_TABLE_NAME} (id, workflow_id, name, description, instructions,
                                     agent_assignments, conditions, order_index)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    workflowId,
    stage.name,
    stage.description ?? "",
    stage.instructions ?? "",
    JSON.stringify(stage.agentAssignments ?? []),
    stage.conditions ? JSON.stringify(stage.conditions) : "{}",
    nextOrder
  );

  return { ...stage, id };
}

/**
 * Update a workflow stage.
 */
export function updateWorkflowStage(
  db: DatabaseSync,
  stageId: string,
  stage: WorkflowStage
): boolean {
  const stmt = db.prepare(`
    UPDATE ${STAGES_TABLE_NAME}
    SET name = ?, description = ?, instructions = ?, agent_assignments = ?,
        conditions = ?, order_index = ?
    WHERE id = ?
  `);

  const result = stmt.run(
    stage.name,
    stage.description ?? "",
    stage.instructions ?? "",
    JSON.stringify(stage.agentAssignments ?? []),
    stage.conditions ? JSON.stringify(stage.conditions) : "{}",
    stage.order,
    stage.id
  );

  return result.changes > 0;
}

/**
 * Delete a workflow stage.
 */
export function deleteWorkflowStage(db: DatabaseSync, stageId: string): boolean {
  const stmt = db.prepare(`DELETE FROM ${STAGES_TABLE_NAME} WHERE id = ?`);
  const result = stmt.run(stageId);
  return result.changes > 0;
}

function getMaxStageOrder(db: DatabaseSync, workflowId: string): number {
  const stmt = db.prepare(`SELECT MAX(order_index) as max_order FROM ${STAGES_TABLE_NAME} WHERE workflow_id = ?`);
  const row = stmt.get(workflowId) as SqlRow | undefined;
  return Number(row?.max_order ?? 0);
}

/**
 * Validate workflow definition before saving.
 */
export function validateWorkflow(
  workflow: Workflow,
  options?: WorkflowValidationOptions,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  // Check name
  if (!workflow.name || workflow.name.trim() === "") {
    errors.push("Workflow name is required");
  }

  // Check stages
  if (!workflow.stages || workflow.stages.length === 0) {
    errors.push("At least one stage is required");
  } else {
    // Check for duplicate order indices
    const orders = new Set<number>();
    workflow.stages.forEach((stage, index) => {
      if (orders.has(stage.order)) {
        errors.push(`Duplicate order index ${stage.order} in stage "${stage.name}"`);
      }
      orders.add(stage.order);

      if (!stage.name || stage.name.trim() === "") {
        errors.push(`Stage at position ${index + 1} has no name`);
      }
    });

    // Assignment validation needs a catalog; structural validation stays
    // independent so incomplete drafts can still be created and updated.
    if (options?.knownAgents !== undefined) {
      const validationErrors = validateAssignments(workflow.stages, options.knownAgents, options.dispatch);
      errors.push(...validationErrors);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Validate partial workflow data (for API input).
 */
export function validateWorkflowInput(
  body: { name?: string; stages?: unknown[]; id?: string },
  options?: WorkflowValidationOptions,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  // Check id - required for creation
  if (!body.id || typeof body.id !== 'string' || body.id.trim() === "") {
    errors.push("Workflow id is required");
  }

  // Check name
  if (!body.name || body.name.trim() === "") {
    errors.push("Workflow name is required");
  }

  // Check stages
  if (!body.stages || body.stages.length === 0) {
    errors.push("At least one stage is required");
  } else {
    // Check for duplicate order indices
    const orders = new Set<number>();
    body.stages.forEach((stage, index) => {
      if (!isRecord(stage)) {
        errors.push(`Stage at position ${index + 1} has no name`);
        return;
      }
      const order = stage.order;
      const name = typeof stage.name === "string" ? stage.name : "";
      if (typeof order === "number") {
        if (order !== 0 && orders.has(order)) {
          errors.push(`Duplicate order index ${order} in stage "${name}"`);
        }
        orders.add(order);
      }

      if (!name || name.trim() === "") {
        errors.push(`Stage at position ${index + 1} has no name`);
      }
    });

    // Assignment validation needs a catalog; structural validation stays
    // independent so incomplete drafts can still be created and updated.
    if (options?.knownAgents !== undefined) {
      const stagesForValidation = body.stages.flatMap((stage) =>
        isRecord(stage)
          ? [{
              name: typeof stage.name === "string" ? stage.name : "",
              agentAssignments: stage.agentAssignments,
            }]
          : [],
      );
      const validationErrors = validateAssignments(stagesForValidation, options.knownAgents, options.dispatch);
      errors.push(...validationErrors);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Discover available agents from configuration.
 *
 * This is a legacy function kept for compatibility but should not be used
 * for validation — use the adapter's listAgents() and validateAssignments() instead.
 */
export async function discoverAvailableAgents(): Promise<{
  success: boolean;
  agents: { id: string; name: string; description?: string }[] | null;
  error?: string;
}> {
  try {
    // resolveConfig is async and throws when no endpoint can be resolved; the
    // previous version checked the un-awaited Promise, which is always truthy
    // and always has a `then` property.
    await resolveConfig();

    // Return empty — this function is deprecated in favor of the live catalog
    // The real catalog comes from the adapter via listAgents()
    return {
      success: true,
      agents: [],
    };
  } catch (err) {
    console.error("[Workflow] Agent discovery failed:", err);
    return {
      success: false,
      agents: null,
      error: err instanceof Error ? err.message : "Failed to discover agents",
    };
  }
}

/**
 * Workflow execution tracking for orchestration.
 */
export interface WorkflowExecutionStage {
  id: string;
  stageIndex: number;
  status: 'pending' | 'running' | 'success' | 'failed';
  agentAssignments?: string[];
  startedAt?: number;
  completedAt?: number;
  output?: string;
  error?: string;
  retryHistory?: { attempt: number; error: string; started_at: number }[];
  /**
   * Provider/model identity actually used by this stage, captured at stage
   * start as plain JSON so history stays truthful after providers change.
   */
  modelSnapshot?: ModelSnapshot | null;
}

/**
 * Identity snapshot of the model configuration a stage ran with. For default
 * (globally configured) models there is no registry row, so `providerId` and
 * `modelId` are null and only the wire identity is recorded.
 */
export interface ModelSnapshot {
  providerId: string | null;
  providerName: string;
  providerModelId: string;
  modelId: string | null;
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
  retryAttempts?: number;
}

/**
 * Create workflow execution tracking tables.
 *
 * New databases get the full schema. Existing databases are upgraded in place
 * with idempotent `ALTER TABLE ... ADD COLUMN` statements (same pattern as the
 * task-lease migration in db.ts), so no data is lost and no table is rebuilt.
 */
export function createExecutionTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_executions (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'completed', 'failed', 'cancelled')),
      current_stage INTEGER NOT NULL DEFAULT 0,
      total_stages INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      updated_at INTEGER DEFAULT 0,
      error TEXT,
      executor_owner TEXT,
      executor_lease_expires_at INTEGER,
      exec_gen INTEGER NOT NULL DEFAULT 0,
      retry_attempts INTEGER NOT NULL DEFAULT 0
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_stages (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL REFERENCES workflow_executions(id) ON DELETE CASCADE,
      stage_index INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'success', 'failed')),
      agent_assignments TEXT DEFAULT '[]',
      started_at INTEGER,
      completed_at INTEGER,
      updated_at INTEGER DEFAULT 0,
      output TEXT,
      error TEXT,
      retry_history TEXT DEFAULT '[]'
    )
  `);

  // Table to track which task corresponds to each workflow stage
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_stage_tasks (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL REFERENCES workflow_executions(id) ON DELETE CASCADE,
      stage_index INTEGER NOT NULL,
      task_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);

  // Decomposition mapping (Issue #66): the deliverable tasks decomposed from
  // each stage's instructions. One stage owns many deliverables; the unique
  // (execution, stage, task) index makes duplicate creation impossible at the
  // DB level, so retries and reruns are idempotent by constraint, not only by
  // code path. Dependencies are stored as a JSON ordinal array (never inferred).
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_decomposition_tasks (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL REFERENCES workflow_executions(id) ON DELETE CASCADE,
      stage_index INTEGER NOT NULL,
      task_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      title TEXT NOT NULL,
      dependencies TEXT NOT NULL DEFAULT '[]',
      fallback INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )
  `);

  // Upgrade pre-existing databases that were created before these columns.
  ensureExecutionColumn(db, "workflow_executions", "error", "error TEXT");
  ensureExecutionColumn(db, "workflow_executions", "executor_owner", "executor_owner TEXT");
  ensureExecutionColumn(db, "workflow_executions", "executor_lease_expires_at", "executor_lease_expires_at INTEGER");
  ensureExecutionColumn(db, "workflow_executions", "exec_gen", "exec_gen INTEGER NOT NULL DEFAULT 0");
  ensureExecutionColumn(db, "execution_stages", "output", "output TEXT");
  ensureExecutionColumn(db, "execution_stages", "error", "error TEXT");
  ensureExecutionColumn(db, "workflow_executions", "retry_attempts", "retry_attempts INTEGER NOT NULL DEFAULT 0");
  ensureExecutionColumn(db, "execution_stages", "retry_history", "retry_history TEXT DEFAULT '[]'");
  ensureExecutionColumn(db, "execution_stages", "model_snapshot", "model_snapshot TEXT");

  db.exec(`CREATE INDEX IF NOT EXISTS idx_executions_workflow ON workflow_executions(workflow_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_executions_status ON workflow_executions(status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_execution_stages_exec ON execution_stages(execution_id, stage_index)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_execution_stages_started ON execution_stages(started_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_stage_tasks_exec ON workflow_stage_tasks(execution_id, stage_index)`);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_decomposition_tasks_unique ON workflow_decomposition_tasks(execution_id, stage_index, task_id)`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_decomposition_tasks_exec ON workflow_decomposition_tasks(execution_id, stage_index)`);

  // Anchor idempotency as a DB constraint: exactly one task per
  // (execution_id, stage_index). Databases created before this constraint may
  // contain duplicate mappings; destroying data is not acceptable, so the
  // unique index is skipped with a diagnostic until the duplicates are gone.
  // The guard re-runs on every startup, so a cleaned-up database heals itself.
  const duplicateStageMappings = db
    .prepare(
      `SELECT execution_id, stage_index, COUNT(*) AS c
       FROM workflow_stage_tasks
       GROUP BY execution_id, stage_index
       HAVING COUNT(*) > 1`,
    )
    .all() as SqlRow[];
  if (duplicateStageMappings.length > 0) {
    console.error(
      `[WorkflowSchema] ${String(duplicateStageMappings.length)} duplicate workflow_stage_tasks mappings found; ` +
        `skipping the unique index to preserve existing data`,
    );
  } else {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_stage_tasks_unique ON workflow_stage_tasks(execution_id, stage_index)`);
  }

  // Activity is persisted per execution and cascades with it. The helper is
  // idempotent, so existing databases gain the table without data loss.
  createWorkflowActivityTable(db);
}

/** Add a column only when it is missing; `table` and `ddl` are internal constants. */
function ensureExecutionColumn(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

/**
 * Load the persisted stage rows for an execution.
 *
 * Legacy databases can contain more than one row for a stage index; the latest
 * row wins so the API never shows a stale pending row beside a real result.
 */
export function getExecutionStages(db: DatabaseSync, executionId: string): WorkflowExecutionStage[] {
  const rows = db
    .prepare(
      `SELECT stage_index, status, agent_assignments, started_at, completed_at,
              output, error, id, retry_history, model_snapshot
       FROM execution_stages WHERE execution_id = ? ORDER BY stage_index, rowid`,
    )
    .all(executionId) as SqlRow[];

  const byIndex = new Map<number, SqlRow>();
  for (const row of rows) byIndex.set(Number(row.stage_index), row);

  return [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([stageIndex, row]) => ({
      id: String(row.id),
      stageIndex,
      status: row.status as WorkflowExecutionStage['status'],
      agentAssignments: row.agent_assignments
        ? parseStringArrayColumn(row.agent_assignments)
        : undefined,
      startedAt:
        row.started_at === null || row.started_at === undefined ? undefined : Number(row.started_at),
      completedAt:
        row.completed_at === null || row.completed_at === undefined
          ? undefined
          : Number(row.completed_at),
      output: row.output === null || row.output === undefined ? undefined : String(row.output),
      error: row.error === null || row.error === undefined ? undefined : String(row.error),
      retryHistory: parseRetryHistoryColumn(row.retry_history),
      modelSnapshot: parseModelSnapshotColumn(row.model_snapshot),
    }));
}

/** Parse the persisted stage model snapshot; absent or malformed reads as none. */
export function parseModelSnapshotColumn(value: unknown): ModelSnapshot | null {
  const record = parseJsonRecordColumn(value as SqlValue | undefined);
  const providerName = typeof record.providerName === "string" ? record.providerName : "";
  const providerModelId = typeof record.providerModelId === "string" ? record.providerModelId : "";
  if (providerName === "" || providerModelId === "") return null;
  return {
    providerId: typeof record.providerId === "string" ? record.providerId : null,
    providerName,
    providerModelId,
    modelId: typeof record.modelId === "string" ? record.modelId : null,
  };
}

function executionFromRow(db: DatabaseSync, row: SqlRow): WorkflowExecution {
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    status: row.status as WorkflowExecution['status'],
    currentStage: Number(row.current_stage),
    totalStages: Number(row.total_stages),
    startedAt: Number(row.started_at),
    completedAt:
      row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    retryAttempts:
      row.retry_attempts === null || row.retry_attempts === undefined
        ? 0
        : Number(row.retry_attempts),
    stages: getExecutionStages(db, String(row.id)),
  };
}

/**
 * Insert an execution and a pending row for every stage.
 *
 * Callers that need atomicity wrap this in {@link withWriteTx}; the public
 * `createExecution` does so for standalone use.
 */
function insertExecution(db: DatabaseSync, workflow: Workflow): WorkflowExecution {
  const id = `exec_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const startedAt = Date.now();

  db.prepare(
    `INSERT INTO workflow_executions
       (id, workflow_id, status, current_stage, total_stages, started_at, completed_at)
     VALUES (?, ?, 'running', 0, ?, ?, NULL)`,
  ).run(id, workflow.id, workflow.stages.length, startedAt);

  const stageStmt = db.prepare(
    `INSERT INTO execution_stages
       (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at)
     VALUES (?, ?, ?, 'pending', ?, ?, NULL)`,
  );
  const sortedStages = [...workflow.stages].sort((a, b) => a.order - b.order);
  sortedStages.forEach((stage, index) => {
    stageStmt.run(
      `es_${startedAt}_${index}_${Math.random().toString(36).slice(2, 10)}`,
      id,
      index,
      JSON.stringify(stage.agentAssignments ?? []),
      startedAt,
    );
  });

  return executionFromRow(
    db,
    db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(id) as SqlRow,
  );
}

/**
 * Create a workflow execution record with an observable pending row per stage.
 */
export function createExecution(db: DatabaseSync, workflow: Workflow): WorkflowExecution {
  return withWriteTx(db, () => insertExecution(db, workflow));
}

/**
 * Create an execution unless the workflow already has one running.
 *
 * The check and the insert share one `BEGIN IMMEDIATE` transaction, so two
 * simultaneous HTTP requests cannot create duplicate active executions.
 */
export function createOrGetActiveExecution(
  db: DatabaseSync,
  workflow: Workflow,
): { execution: WorkflowExecution; created: boolean } {
  return withWriteTx(db, () => {
    const row = db
      .prepare(
        `SELECT * FROM workflow_executions
         WHERE workflow_id = ? AND status = 'running'
         ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      )
      .get(workflow.id) as SqlRow | undefined;
    if (row !== undefined) {
      return { execution: executionFromRow(db, row), created: false };
    }
    return { execution: insertExecution(db, workflow), created: true };
  });
}

/**
 * Update an execution record.
 */
export function updateExecution(db: DatabaseSync, exec: WorkflowExecution): void {
  const stmt = db.prepare(`UPDATE workflow_executions SET status = ?, current_stage = ?, updated_at = ? WHERE id = ?`);
  stmt.run(exec.status, exec.currentStage, Date.now(), exec.id);
}

/**
 * Record a stage completion.
 */
export function recordStageResult(db: DatabaseSync, executionId: string, stageIndex: number, result: { status: 'success' | 'failed'; error?: string }): void {
  const completedAt = Date.now();

  const insertStmt = db.prepare(`INSERT INTO execution_stages (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insertStmt.run(
    `es_${completedAt}_${Math.random().toString(36).slice(2, 10)}`,
    executionId,
    stageIndex,
    result.status,
    JSON.stringify([]),
    completedAt,
    completedAt,
  );

  const deleteStmt = db.prepare(`DELETE FROM execution_stages WHERE execution_id = ? AND stage_index = ? AND status = 'pending'`);
  deleteStmt.run(executionId, stageIndex);
}

/**
 * Get execution by ID, including persisted stage outputs and errors.
 */
export function getExecution(db: DatabaseSync, id: string): WorkflowExecution | null {
  const row = db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(id) as
    | SqlRow
    | undefined;
  if (!row) return null;
  return executionFromRow(db, row);
}

/**
 * List active executions (running or failed), newest first.
 */
export function listActiveExecutions(db: DatabaseSync): WorkflowExecution[] {
  const rows = db
    .prepare(
      `SELECT * FROM workflow_executions WHERE status IN ('running', 'failed')
       ORDER BY started_at DESC, rowid DESC`,
    )
    .all() as SqlRow[];
  return rows.map((row) => executionFromRow(db, row));
}

/**
 * List the most recent executions for one workflow, newest first.
 */
export function listExecutionsForWorkflow(
  db: DatabaseSync,
  workflowId: string,
  limit = 20,
): WorkflowExecution[] {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  const rows = db
    .prepare(
      `SELECT * FROM workflow_executions WHERE workflow_id = ?
       ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    )
    .all(workflowId, safeLimit) as SqlRow[];
  return rows.map((row) => executionFromRow(db, row));
}

/**
 * Cancel a running execution. Terminal states are never overwritten.
 */
export function cancelExecution(db: DatabaseSync, id: string): boolean {
  const now = Date.now();
  const result = db
    .prepare(
      `UPDATE workflow_executions
       SET status = 'cancelled', error = NULL, completed_at = ?, updated_at = ?,
           executor_owner = NULL, executor_lease_expires_at = 0
       WHERE id = ? AND status = 'running'`,
    )
    .run(now, now, id);
  return Number(result.changes) > 0;
}

/**
 * Delete an execution and its stages.
 */
export function deleteExecution(db: DatabaseSync, id: string): boolean {
  const stagesStmt = db.prepare(`DELETE FROM execution_stages WHERE execution_id = ?`);
  stagesStmt.run(id);

  const execStmt = db.prepare(`DELETE FROM workflow_executions WHERE id = ?`);
  const result = execStmt.run(id);
  return result.changes > 0;
}

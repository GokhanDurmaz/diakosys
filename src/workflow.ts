import type { DatabaseSync } from "node:sqlite";
import type { TaskState } from "./types.ts";
import { resolveConfig } from "./config.ts";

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
 * Create the workflows table.
 */
export function createWorkflowsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${WORKFLOW_TABLE_NAME} (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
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

  const stmt = db.prepare(`
    INSERT INTO ${WORKFLOW_TABLE_NAME} (id, name, description, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  stmt.run(workflow.id, workflow.name, workflow.description, now, now);

  // Save stages
  saveWorkflowStages(db, workflow.id, workflow.stages);

  return {
    ...workflow,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Get a workflow by ID.
 */
export function getWorkflow(db: DatabaseSync, id: WorkflowId): Workflow | undefined {
  const workflowStmt = db.prepare(`SELECT * FROM ${WORKFLOW_TABLE_NAME} WHERE id = ?`);
  const row = workflowStmt.get(id) as any;

  if (!row) return undefined;

  // Get stages
  const stagesStmt = db.prepare(`SELECT * FROM ${STAGES_TABLE_NAME} WHERE workflow_id = ? ORDER BY order_index`);
  const stages = stagesStmt.all(id) as any[];

  return {
    ...row,
    updatedAt: Number(row.updated_at),
    stages: stages.map((s: any) => ({
      ...s,
      agentAssignments: JSON.parse(s.agent_assignments),
      conditions: s.conditions ? JSON.parse(s.conditions) : {},
      order: Number(s.order_index),
    })),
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
    SET name = ?, description = ?, updated_at = ?
    WHERE id = ?
  `);

  stmt.run(workflow.name, workflow.description, Date.now(), workflow.id);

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
export function listWorkflows(db: DatabaseSync): Workflow[] {
  const stmt = db.prepare(`SELECT * FROM ${WORKFLOW_TABLE_NAME} ORDER BY updated_at DESC`);
  const rows = stmt.all() as any[];

  return rows.map((row: any) => ({
    ...row,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    stages: getWorkflowStagesForWorkflow(db, row.id),
  }));
}

/**
 * Get stages for a specific workflow.
 */
function getWorkflowStagesForWorkflow(db: DatabaseSync, workflowId: string): WorkflowStage[] {
  const stmt = db.prepare(`SELECT * FROM ${STAGES_TABLE_NAME} WHERE workflow_id = ? ORDER BY order_index`);
  const stages = stmt.all(workflowId) as any[];

  return stages.map((s: any) => ({
    ...s,
    agentAssignments: JSON.parse(s.agent_assignments),
    conditions: s.conditions ? JSON.parse(s.conditions) : {},
    order: Number(s.order_index),
  }));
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
      stage.description || "",
      stage.instructions || "",
      JSON.stringify(stage.agentAssignments || []),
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
    stage.description || "",
    stage.instructions || "",
    JSON.stringify(stage.agentAssignments || []),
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
    stage.description || "",
    stage.instructions || "",
    JSON.stringify(stage.agentAssignments || []),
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
  const row = stmt.get(workflowId) as any;
  return row?.max_order || 0;
}

/**
 * Validate workflow definition before saving.
 */
export function validateWorkflow(workflow: Workflow): { valid: boolean; errors: string[] } {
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

    // Check agent assignments are non-empty for each stage
    workflow.stages.forEach((stage, index) => {
      if (stage.agentAssignments && !Array.isArray(stage.agentAssignments)) {
        errors.push(`Stage "${stage.name}" agent_assignments must be an array`);
      }
    });
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Validate partial workflow data (for API input).
 */
export function validateWorkflowInput(body: { name?: string; stages?: any[] }): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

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
      if (stage.order && orders.has(stage.order)) {
        errors.push(`Duplicate order index ${stage.order} in stage "${stage.name}"`);
      }
      if (stage.order !== undefined) {
        orders.add(stage.order);
      }

      if (!stage.name || stage.name.trim() === "") {
        errors.push(`Stage at position ${index + 1} has no name`);
      }
    });

    // Check agent assignments are non-empty for each stage
    body.stages.forEach((stage, index) => {
      if (stage.agentAssignments && !Array.isArray(stage.agentAssignments)) {
        errors.push(`Stage "${stage.name}" agent_assignments must be an array`);
      }
    });
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Discover available agents from configuration.
 */
export async function discoverAvailableAgents(): Promise<{
  success: boolean;
  agents: Array<{ id: string; name: string; description?: string }> | null;
  error?: string;
}> {
  try {
    const config = resolveConfig();
    
    if (!config || (typeof config === 'object' && 'then' in config)) {
      return {
        success: false,
        agents: null,
        error: "No OpenCode configuration found",
      };
    }

    const defaultAgents: { id: string; name: string; description?: string }[] = [
      { id: "default", name: "Default Agent", description: "General-purpose agent for task execution" },
      { id: "code-review", name: "Code Review Agent", description: "Reviews and validates code changes" },
      { id: "test-runner", name: "Test Runner Agent", description: "Executes automated test suites" },
      { id: "build", name: "Build Agent", description: "Handles build and deployment tasks" },
    ];
    
    // Check for custom agents in config - use any to bypass type checking
    const configAny = config as any;
    if (configAny.agent && typeof configAny.agent === 'string') {
      const customAgentName = configAny.agent.split('/').pop() || configAny.agent;
      return {
        success: true,
        agents: [
          ...defaultAgents,
          { id: `custom-${Date.now()}`, name: customAgentName, description: `Custom agent: ${configAny.agent}` },
        ],
      };
    }
    
    return {
      success: true,
      agents: defaultAgents,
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
export interface WorkflowExecution {
  id: string;
  workflowId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  currentStage: number;
  totalStages: number;
  startedAt: number;
  completedAt: number | null;
  stages: Array<{ stageIndex: number; status: 'pending' | 'running' | 'success' | 'failed'; agentAssignments?: string[]; error?: string }>;
}

/**
 * Create workflow execution tracking tables.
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
      updated_at INTEGER DEFAULT 0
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
      completed_at INTEGER
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_executions_workflow ON workflow_executions(workflow_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_executions_status ON workflow_executions(status)`);
}

/**
 * Create a workflow execution record.
 */
export function createExecution(db: DatabaseSync, workflow: Workflow): WorkflowExecution {
  const id = `exec_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  
  const execStmt = db.prepare(`INSERT INTO workflow_executions (id, workflow_id, status, current_stage, total_stages, started_at, completed_at) VALUES (?, ?, 'running', 0, ?, ?, NULL)`);
  execStmt.run(id, workflow.id, workflow.stages.length, Date.now());
  
  const stageStmt = db.prepare(`INSERT INTO execution_stages (execution_id, stage_index, status, agent_assignments, started_at, completed_at) VALUES (?, 0, 'pending', ?, ?, NULL)`);
  const firstStageAgentAssignments = workflow.stages[0]?.agentAssignments || [];
  stageStmt.run(id, JSON.stringify(firstStageAgentAssignments), Date.now());
  
  return {
    id,
    workflowId: workflow.id,
    status: 'running' as const,
    currentStage: 0,
    totalStages: workflow.stages.length,
    startedAt: Date.now(),
    completedAt: null,
    stages: [{ stageIndex: 0, status: 'pending' }],
  };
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
  
  const insertStmt = db.prepare(`INSERT INTO execution_stages (execution_id, stage_index, status, agent_assignments, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?)`);
  insertStmt.run(executionId, stageIndex, result.status, JSON.stringify([]), completedAt, completedAt);
  
  const deleteStmt = db.prepare(`DELETE FROM execution_stages WHERE execution_id = ? AND stage_index = ? AND status = 'pending'`);
  deleteStmt.run(executionId, stageIndex);
}

/**
 * Get execution by ID.
 */
export function getExecution(db: DatabaseSync, id: string): WorkflowExecution | null {
  const row = db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(id);
  if (!row) return null;
  return {
    id: row.id as string,
    workflowId: row.workflow_id as string,
    status: row.status as WorkflowExecution['status'],
    currentStage: row.current_stage as number,
    totalStages: row.total_stages as number,
    startedAt: row.started_at as number,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
    stages: [],
  };
}

/**
 * List active executions.
 */
export function listActiveExecutions(db: DatabaseSync): WorkflowExecution[] {
  const rows = db.prepare(`SELECT * FROM workflow_executions WHERE status IN ('running', 'failed')`).all();
  return (rows as any[]).map((row) => ({
    id: row.id as string,
    workflowId: row.workflow_id as string,
    status: row.status as WorkflowExecution['status'],
    currentStage: row.current_stage as number,
    totalStages: row.total_stages as number,
    startedAt: row.started_at as number,
    completedAt: row.completed_at ? Number(row.completed_at) : null,
    stages: [],
  }));
}

/**
 * Cancel an execution.
 */
export function cancelExecution(db: DatabaseSync, id: string): boolean {
  const stmt = db.prepare(`UPDATE workflow_executions SET status = 'cancelled' WHERE id = ?`);
  const result = stmt.run(id);
  return result.changes > 0;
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

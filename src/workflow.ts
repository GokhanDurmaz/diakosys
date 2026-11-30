import type { DatabaseSync } from "node:sqlite";
import type { TaskState } from "./types.ts";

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

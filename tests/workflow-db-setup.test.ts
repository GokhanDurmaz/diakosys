import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase, closeDatabase, applyMigrations } from "../src/db.ts";
import { createWorkflowsTable, createExecutionTables } from "../src/workflow.ts";
import type { SqlRow } from "../src/sql-row.ts";

/**
 * Minimal isolated database setup test.
 *
 * Root cause of the previous `SQLITE_ERROR: incomplete input`: the test INSERT
 * statements omitted the `VALUES (...)` clause entirely (for example
 * `INSERT INTO workflows (id, name, ...)` with no VALUES). SQLite reports that
 * truncated statement as "incomplete input". It is not a Node.js limitation and
 * not a template-literal interpolation problem.
 *
 * This test proves the repository's real initialization path plus correctly
 * parameterized SQL works end to end.
 */
void test("database setup: real migrations and workflow tables accept parameterized inserts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-db-setup-"));
  const dbPath = path.join(dir, "setup.db");
  const db = openDatabase(dbPath);
  try {
    // Reuse the real initialization helpers — no parallel schema.
    applyMigrations(db);
    createWorkflowsTable(db);
    createExecutionTables(db);

    const now = Date.now();

    // Correct parameterized INSERT: columns AND VALUES placeholders.
    db.prepare(
      `INSERT INTO workflows (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    ).run("wf_setup", "Setup Workflow", "proves parameterized SQL works", now, now);

    db.prepare(
      `INSERT INTO workflow_stages (id, workflow_id, name, description, instructions, agent_assignments, conditions, order_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("stage_setup", "wf_setup", "Stage One", "", "do work", JSON.stringify(["agent-a"]), "{}", 0);

    db.prepare(
      `INSERT INTO workflow_executions (id, workflow_id, status, current_stage, total_stages, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("exec_setup", "wf_setup", "running", 0, 1, now, now);

    db.prepare(
      `INSERT INTO execution_stages (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("es_setup", "exec_setup", 0, "pending", JSON.stringify(["agent-a"]), now, null);

    const wf = db.prepare(`SELECT * FROM workflows WHERE id = ?`).get("wf_setup") as SqlRow | undefined;
    const stage = db.prepare(`SELECT * FROM workflow_stages WHERE id = ?`).get("stage_setup") as SqlRow | undefined;
    const exec = db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get("exec_setup") as SqlRow | undefined;
    const es = db.prepare(`SELECT * FROM execution_stages WHERE id = ?`).get("es_setup") as SqlRow | undefined;

    assert.ok(wf && stage && exec && es, "the seeded rows are present");
    assert.equal(wf.name, "Setup Workflow");
    assert.equal(stage.agent_assignments, JSON.stringify(["agent-a"]));
    assert.equal(exec.status, "running");
    assert.equal(es.status, "pending");

    // Prove the previous failure mode is specifically the missing VALUES clause.
    assert.throws(
      () => db.prepare(`INSERT INTO workflows (id, name, description, created_at, updated_at)`),
      (err: unknown) => String(err).includes("incomplete input"),
      "a statement without VALUES must reproduce 'incomplete input'",
    );
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

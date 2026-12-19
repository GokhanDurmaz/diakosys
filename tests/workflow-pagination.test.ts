/**
 * Workflow listing pagination tests.
 *
 * - Unit: computePageMeta pagination math (boundaries, clamping, empty and
 *   partially filled result sets).
 * - DB: listWorkflowsPaged / listWorkflows search (totals, slices, search).
 * - API: GET /api/workflows is backward compatible (bare array without paging
 *   params) and answers the paged envelope with page/limit; total count, search
 *   combined with pagination, create/delete consistency, and the persisted
 *   creation timestamp (an update never rewrites createdAt).
 *
 * The API tests start the real server with stub adapter factories and an
 * isolated HOME/temp DB, so the real user configuration is never read and no
 * live adapter is built.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApiServer } from "../src/server/api.ts";
import { openDatabase, closeDatabase } from "../src/db.ts";
import {
  createWorkflowsTable,
  createExecutionTables,
  createWorkflow,
  listWorkflows,
  listWorkflowsPaged,
  computePageMeta,
  type Workflow,
  type WorkflowStage,
} from "../src/workflow.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";

// --- isolated env (same contract as the agents-api tests) -------------------

const GUARDED_ENV = [
  "HOME",
  "DIAKOSYS_ENDPOINT",
  "DIAKOSYS_ORCHESTRATOR_PROVIDER",
  "DIAKOSYS_ORCHESTRATOR_MODEL_ID",
  "DIAKOSYS_ORCHESTRATOR_MODEL",
  "DIAKOSYS_AUTO_DISCOVERY",
  "DIAKOSYS_ORCHESTRATOR_DB",
] as const;

async function withIsolatedEnv<T>(
  run: (apply: (values: Partial<Record<(typeof GUARDED_ENV)[number], string | undefined>>) => void) => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const name of GUARDED_ENV) saved.set(name, process.env[name]);
  const apply: Parameters<typeof run>[0] = (values) => {
    for (const name of GUARDED_ENV) {
      if (!(name in values)) continue;
      const value = values[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  try {
    return await run(apply);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function stage(index: number): WorkflowStage {
  return { id: `st_${index}`, name: `Stage ${index}`, description: "", instructions: "", agentAssignments: [], order: 0 };
}

// --- unit: pagination math --------------------------------------------------

void test("computePageMeta: normal pages, partial last page, and exact multiples", () => {
  const p1 = computePageMeta(25, 1, 10);
  assert.equal(p1.totalPages, 3);
  assert.equal(p1.page, 1);
  assert.equal(p1.offset, 0);

  const p3 = computePageMeta(25, 3, 10);
  assert.equal(p3.totalPages, 3);
  assert.equal(p3.page, 3);
  assert.equal(p3.offset, 20, "partial last page starts at 20 (5 items remain)");

  const exact = computePageMeta(20, 2, 10);
  assert.equal(exact.totalPages, 2);
  assert.equal(exact.offset, 10);
});

void test("computePageMeta: clamps page and limit into valid ranges", () => {
  const tooHigh = computePageMeta(25, 99, 10);
  assert.equal(tooHigh.page, 3, "page beyond the last page clamps to the last page");

  const tooLow = computePageMeta(25, 0, 10);
  assert.equal(tooLow.page, 1, "page below 1 clamps to the first page");

  const negative = computePageMeta(25, -5, 10);
  assert.equal(negative.page, 1);

  const zeroLimit = computePageMeta(25, 1, 0);
  assert.equal(zeroLimit.limit, 1, "a non-positive limit clamps to 1");

  const negativeLimit = computePageMeta(5, 1, -3);
  assert.equal(negativeLimit.limit, 1);
});

void test("computePageMeta: empty result set is one empty page", () => {
  const empty = computePageMeta(0, 1, 10);
  assert.equal(empty.total, 0);
  assert.equal(empty.totalPages, 1, "an empty listing still reports one page so controls stay valid");
  assert.equal(empty.page, 1);
  assert.equal(empty.offset, 0);
});

// --- DB: paged listing and search -------------------------------------------

void test("listWorkflowsPaged slices, totals, and search-filtered counts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-paged-"));
  const db = openDatabase(path.join(dir, "wf.db"));
  try {
    createWorkflowsTable(db);
    createExecutionTables(db);
    for (let i = 0; i < 25; i += 1) {
      createWorkflow(db, {
        id: `wf_page_${i}`,
        name: `Workflow ${i}`,
        description: `Description ${i}`,
        stages: [stage(i)],
      });
    }

    const page1 = listWorkflowsPaged(db, { page: 1, limit: 10 });
    assert.equal(page1.items.length, 10);
    assert.equal(page1.total, 25);
    assert.equal(page1.totalPages, 3);
    assert.equal(page1.page, 1);
    assert.equal(page1.limit, 10);

    const page3 = listWorkflowsPaged(db, { page: 3, limit: 10 });
    assert.equal(page3.items.length, 5, "the last page is partially filled");
    assert.equal(page3.total, 25);

    const page2ids = listWorkflowsPaged(db, { page: 2, limit: 10 }).items.map((w) => w.id);
    const page1ids = page1.items.map((w) => w.id);
    assert.equal(new Set([...page1ids, ...page2ids]).size, 20, "pages do not overlap");

    // Search filters the total and the slice together.
    const search = listWorkflowsPaged(db, { page: 1, limit: 10, search: "Workflow 1" });
    assert.equal(search.total, 11, "'Workflow 1' matches Workflow 1 and Workflow 10..19");
    assert.ok(search.items.every((w) => w.name.includes("Workflow 1")), "every result matches the search");

    const searchByPage2 = listWorkflowsPaged(db, { page: 2, limit: 10, search: "Workflow 1" });
    assert.equal(searchByPage2.items.length, 1, "11 matches over 2 pages leaves 1 on page 2");

    const none = listWorkflowsPaged(db, { page: 1, limit: 10, search: "no-such-workflow" });
    assert.equal(none.total, 0);
    assert.equal(none.items.length, 0);
    assert.equal(none.totalPages, 1);

    // The bare listing also honors search (backward-compatible contract).
    assert.equal(listWorkflows(db, "Workflow 1").length, 11);
    assert.equal(listWorkflows(db).length, 25);
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("listWorkflows search matches the workflow id exactly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-search-id-"));
  const db = openDatabase(path.join(dir, "wf.db"));
  try {
    createWorkflowsTable(db);
    createExecutionTables(db);
    createWorkflow(db, { id: "wf_target_42", name: "Target", description: "d", stages: [stage(0)] });
    createWorkflow(db, { id: "wf_other", name: "Other", description: "d", stages: [stage(1)] });

    const byId = listWorkflows(db, "wf_target_42");
    assert.equal(byId.length, 1);
    assert.equal(byId[0]?.id, "wf_target_42");
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- API integration --------------------------------------------------------

interface PagedEnvelope {
  items: Workflow[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

void test("API: /api/workflows is backward compatible and paginates with totals", async () => {
  // Built inline so env isolation spans the request lifecycle.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-api2-"));
  const dbPath = path.join(dir, "api.db");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-home2-"));
  const seed = openDatabase(dbPath);
  try {
    createWorkflowsTable(seed);
    createExecutionTables(seed);
    for (let i = 0; i < 12; i += 1) {
      createWorkflow(seed, {
        id: `wf_api_${i}`,
        name: `API Workflow ${i}`,
        description: `Description ${i}`,
        stages: [stage(i)],
      });
    }
  } finally {
    closeDatabase(seed);
  }

  await withIsolatedEnv(async (apply) => {
    apply({
      HOME: home,
      DIAKOSYS_ORCHESTRATOR_DB: dbPath,
      DIAKOSYS_ORCHESTRATOR_MODEL: "provider/model",
      DIAKOSYS_ENDPOINT: undefined,
      DIAKOSYS_ORCHESTRATOR_PROVIDER: undefined,
      DIAKOSYS_ORCHESTRATOR_MODEL_ID: undefined,
      DIAKOSYS_AUTO_DISCOVERY: "false",
    });
    const server = await createApiServer("127.0.0.1", 0, {
      adapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
      catalogAdapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
      modelHealth: { disabled: true },
    });
    const base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    try {
      // Backward compatible: no paging params -> bare array of all workflows.
      const bare = await (await fetch(`${base}/api/workflows`)).json();
      assert.ok(Array.isArray(bare), "without paging params the route still answers a bare array");
      assert.equal(bare.length, 12);

      // Paged envelope: 12 workflows over pages of 10 -> 10 + 2.
      const page1 = (await (await fetch(`${base}/api/workflows?page=1&limit=10`)).json()) as PagedEnvelope;
      assert.equal(page1.items.length, 10);
      assert.equal(page1.total, 12);
      assert.equal(page1.page, 1);
      assert.equal(page1.limit, 10);
      assert.equal(page1.totalPages, 2);

      const page2 = (await (await fetch(`${base}/api/workflows?page=2&limit=10`)).json()) as PagedEnvelope;
      assert.equal(page2.items.length, 2, "the last page holds the remainder");
      assert.equal(page2.total, 12);
      assert.equal(page2.totalPages, 2);

      // Out-of-range page clamps to the last page (no empty page).
      const beyond = (await (await fetch(`${base}/api/workflows?page=9&limit=10`)).json()) as PagedEnvelope;
      assert.equal(beyond.page, 2, "an out-of-range page clamps to the last page");

      // Search combines with pagination. With workflows 0..11, the substring
      // "API Workflow 1" matches API Workflow 1, 10, and 11.
      const search = (await (await fetch(`${base}/api/workflows?search=API Workflow 1&limit=10`)).json()) as PagedEnvelope;
      assert.equal(search.total, 3, "'API Workflow 1' matches API Workflow 1, 10, and 11");
      assert.ok(search.items.every((w) => w.name.includes("API Workflow 1")));

      // Create: total increments and the new workflow is reachable on page 1.
      const created = await fetch(`${base}/api/workflows`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "wf_api_new",
          name: "API Workflow new",
          description: "new",
          stages: [{ id: "st_new", name: "Stage", agentAssignments: [], order: 0 }],
        }),
      });
      assert.equal(created.status, 201);
      const afterCreate = (await (await fetch(`${base}/api/workflows?page=1&limit=10`)).json()) as PagedEnvelope;
      assert.equal(afterCreate.total, 13);
      assert.ok(
        afterCreate.items.some((w) => w.id === "wf_api_new"),
        "a freshly created workflow is accessible on the first page",
      );

      // Delete: total decrements.
      const del = await fetch(`${base}/api/workflows/wf_api_new`, { method: "DELETE" });
      assert.equal(del.status, 204);
      const afterDelete = (await (await fetch(`${base}/api/workflows?page=1&limit=10`)).json()) as PagedEnvelope;
      assert.equal(afterDelete.total, 12);
      assert.ok(!afterDelete.items.some((w) => w.id === "wf_api_new"));
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

void test("API: the persisted creation timestamp survives an update", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-ts-"));
  const dbPath = path.join(dir, "api.db");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-home-ts-"));

  await withIsolatedEnv(async (apply) => {
    apply({
      HOME: home,
      DIAKOSYS_ORCHESTRATOR_DB: dbPath,
      DIAKOSYS_ORCHESTRATOR_MODEL: "provider/model",
      DIAKOSYS_ENDPOINT: undefined,
      DIAKOSYS_ORCHESTRATOR_PROVIDER: undefined,
      DIAKOSYS_ORCHESTRATOR_MODEL_ID: undefined,
      DIAKOSYS_AUTO_DISCOVERY: "false",
    });
    const server = await createApiServer("127.0.0.1", 0, {
      adapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
      catalogAdapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
      modelHealth: { disabled: true },
    });
    const base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    try {
      const before = Date.now();
      const created = (await (
        await fetch(`${base}/api/workflows`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "wf_ts",
            name: "Timestamp Workflow",
            description: "ts",
            stages: [{ id: "st_ts", name: "Stage", agentAssignments: [], order: 0 }],
          }),
        })
      ).json()) as Workflow;
      assert.ok(created.createdAt >= before, "createdAt reflects the creation moment, not a modification time");

      // Update the workflow; createdAt must stay, updatedAt may move.
      const updated = (await (
        await fetch(`${base}/api/workflows/wf_ts`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ description: "changed" }),
        })
      ).json()) as Workflow;
      assert.equal(updated.createdAt, created.createdAt, "an update never rewrites the creation timestamp");
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
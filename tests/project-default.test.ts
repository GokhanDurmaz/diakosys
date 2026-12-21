/**
 * Default-project route tests against the real Fastify API (inject).
 *
 * The projects table has always carried an `is_default` column that
 * `GET /api/projects` orders by, but nothing wrote it. `PUT
 * /api/projects/:id/default` is the only writer: exactly one project is the
 * default at a time, the list reflects the stored order, and unknown ids are
 * rejected without disturbing the existing default.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createApiServer } from "../src/server/api.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { restoreEnv } from "./helpers.ts";

const ISOLATED = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-project-default-"));

let server: FastifyInstance;
let savedEnv: Record<string, string | undefined>;
let projectDirA: string;
let projectDirB: string;

interface ProjectBody {
  id: string;
  name: string;
  path: string;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

async function createProject(name: string, dir: string): Promise<ProjectBody> {
  const response = await server.inject({
    method: "POST",
    url: "/api/projects",
    payload: { name, projectDirPath: dir },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json<ProjectBody>();
}

async function listProjects(): Promise<ProjectBody[]> {
  const response = await server.inject({ method: "GET", url: "/api/projects" });
  assert.equal(response.statusCode, 200);
  return response.json<ProjectBody[]>();
}

before(async () => {
  savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    DIAKOSYS_ORCHESTRATOR_DB: process.env.DIAKOSYS_ORCHESTRATOR_DB,
    DIAKOSYS_AUTO_DISCOVERY: process.env.DIAKOSYS_AUTO_DISCOVERY,
    HOME: process.env.HOME,
  };
  projectDirA = fs.mkdtempSync(path.join(ISOLATED, "alpha-"));
  projectDirB = fs.mkdtempSync(path.join(ISOLATED, "beta-"));
  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = path.join(ISOLATED, "projects.db");
  process.env.DIAKOSYS_AUTO_DISCOVERY = "false";
  process.env.HOME = ISOLATED;
  server = await createApiServer("127.0.0.1", 0, {
    adapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
    modelHealth: { disabled: true },
  });
});

after(async () => {
  await server.close();
  restoreEnv(savedEnv);
  fs.rmSync(ISOLATED, { recursive: true, force: true });
});

void test("setting a project as default flips exactly one flag and reorders the list", async () => {
  // Names are deliberately alphabetical in the opposite order to creation so
  // ordering proves is_default wins over name ASC.
  const beta = await createProject("Beta", projectDirB);
  const alpha = await createProject("Alpha", projectDirA);
  assert.equal(beta.isDefault, false);
  assert.equal(alpha.isDefault, false);

  const firstDefault = await server.inject({
    method: "PUT",
    url: `/api/projects/${beta.id}/default`,
  });
  assert.equal(firstDefault.statusCode, 200);
  const betaAfter = firstDefault.json<ProjectBody>();
  assert.equal(betaAfter.id, beta.id);
  assert.equal(betaAfter.name, "Beta");
  assert.equal(betaAfter.isDefault, true);
  assert.ok(betaAfter.updatedAt >= beta.createdAt);

  const ordered = await listProjects();
  assert.deepEqual(
    ordered.map((project) => [project.name, project.isDefault]),
    [
      ["Beta", true],
      ["Alpha", false],
    ],
  );

  // Moving the default clears the previous default: never two defaults.
  const secondDefault = await server.inject({
    method: "PUT",
    url: `/api/projects/${alpha.id}/default`,
  });
  assert.equal(secondDefault.statusCode, 200);
  assert.equal(secondDefault.json<ProjectBody>().isDefault, true);

  const reordered = await listProjects();
  assert.deepEqual(
    reordered.map((project) => [project.name, project.isDefault]),
    [
      ["Alpha", true],
      ["Beta", false],
    ],
  );
  assert.equal(reordered.filter((project) => project.isDefault).length, 1);
});

void test("an unknown project id returns 404 without clearing the current default", async () => {
  const before = await listProjects();
  const currentDefault = before.find((project) => project.isDefault);
  assert.ok(currentDefault, "a default exists from the previous test");

  const response = await server.inject({
    method: "PUT",
    url: "/api/projects/proj_missing/default",
  });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json<{ error: string }>().error, "Not Found");

  const after = await listProjects();
  assert.deepEqual(
    after.map((project) => [project.id, project.isDefault]),
    before.map((project) => [project.id, project.isDefault]),
  );
});

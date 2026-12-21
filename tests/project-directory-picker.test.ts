import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createApiServer } from "../src/server/api.ts";
import {
  DirectoryPickerError,
  type DirectoryPicker,
  type DirectoryPickerResult,
} from "../src/server/directory-picker.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";

type ApiServer = Awaited<ReturnType<typeof createApiServer>>;

class FakeDirectoryPicker implements DirectoryPicker {
  calls = 0;
  private readonly handler: () => DirectoryPickerResult | Promise<DirectoryPickerResult>;

  constructor(handler: () => DirectoryPickerResult | Promise<DirectoryPickerResult>) {
    this.handler = handler;
  }

  selectDirectory(): Promise<DirectoryPickerResult> {
    this.calls += 1;
    try {
      return Promise.resolve(this.handler());
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

interface Harness {
  server: ApiServer;
  baseUrl: string;
  dbPath: string;
  picker: FakeDirectoryPicker;
  directory: string;
}

async function startHarness(
  handler: () => DirectoryPickerResult | Promise<DirectoryPickerResult>,
): Promise<Harness> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-picker-api-"));
  const dbPath = path.join(directory, "api.db");
  const picker = new FakeDirectoryPicker(handler);

  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;

  const server = await createApiServer("127.0.0.1", 0, {
    directoryPicker: picker,
    adapterFactory: () => new MockOpenCodeAdapter(() => "ok"),
    recoveryCheckIntervalMs: 60_000,
  });
  const address = server.server.address() as AddressInfo;

  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    dbPath,
    picker,
    directory,
  };
}

async function closeHarness(harness: Harness): Promise<void> {
  if (harness.server.server.listening) {
    await harness.server.close();
  }
  fs.rmSync(harness.directory, { recursive: true, force: true });
}

function selectDirectory(
  harness: Harness,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${harness.baseUrl}/api/projects/select-directory`, {
    method: "POST",
    ...init,
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

void describe("POST /api/projects/select-directory", () => {
  void it("returns a selected absolute path without registering it", async () => {
    const selected = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-selected-"));
    const harness = await startHarness(() => ({
      status: "selected",
      path: selected,
    }));

    try {
      const response = await selectDirectory(harness);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        cancelled: false,
        path: selected,
      });
      assert.equal(harness.picker.calls, 1);

      const listResponse = await fetch(`${harness.baseUrl}/api/projects`);
      assert.equal(listResponse.status, 200);
      assert.deepEqual(await listResponse.json(), []);
    } finally {
      await closeHarness(harness);
      fs.rmSync(selected, { recursive: true, force: true });
    }
  });

  void it("returns a cancellation result without an error", async () => {
    const harness = await startHarness(() => ({ status: "cancelled" }));

    try {
      const response = await selectDirectory(harness);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { cancelled: true });
      assert.equal(harness.picker.calls, 1);
    } finally {
      await closeHarness(harness);
    }
  });

  for (const [code, expectedStatus] of [
    ["failed", 500],
    ["timeout", 504],
    ["unavailable", 503],
  ] as const) {
    void it(`maps a ${code} picker error to HTTP ${expectedStatus}`, async () => {
      const harness = await startHarness(() => {
        throw new DirectoryPickerError(code, `picker ${code}`);
      });

      try {
        const response = await selectDirectory(harness);
        assert.equal(response.status, expectedStatus);
        const body = (await response.json()) as {
          statusCode: number;
          message: string;
        };
        assert.equal(body.statusCode, expectedStatus);
        assert.equal(body.message, `picker ${code}`);
      } finally {
        await closeHarness(harness);
      }
    });
  }

  void it("rejects a selected directory that no longer exists", async () => {
    const missing = path.join(
      os.tmpdir(),
      `diakosys-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const harness = await startHarness(() => ({
      status: "selected",
      path: missing,
    }));

    try {
      const response = await selectDirectory(harness);
      assert.equal(response.status, 400);
      const body = (await response.json()) as { message: string };
      assert.match(body.message, /not a valid directory/);
    } finally {
      await closeHarness(harness);
    }
  });

  void it("prevents concurrent picker invocations", async () => {
    const selected = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-selected-"));
    let resolvePicker!: (result: DirectoryPickerResult) => void;
    const pending = new Promise<DirectoryPickerResult>((resolve) => {
      resolvePicker = resolve;
    });
    const harness = await startHarness(() => pending);

    try {
      const firstRequest = selectDirectory(harness);
      await waitFor(() => harness.picker.calls === 1);

      const secondResponse = await selectDirectory(harness);
      assert.equal(secondResponse.status, 409);
      const secondBody = (await secondResponse.json()) as { message: string };
      assert.match(secondBody.message, /already open/i);

      resolvePicker({ status: "selected", path: selected });

      const firstResponse = await firstRequest;
      assert.equal(firstResponse.status, 200);
      assert.deepEqual(await firstResponse.json(), {
        cancelled: false,
        path: selected,
      });
      assert.equal(harness.picker.calls, 1);
    } finally {
      await closeHarness(harness);
      fs.rmSync(selected, { recursive: true, force: true });
    }
  });

  void it("rejects non-loopback callers without opening the picker", async () => {
    const selected = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-selected-"));
    const harness = await startHarness(() => ({
      status: "selected",
      path: selected,
    }));

    try {
      const response = await harness.server.inject({
        method: "POST",
        url: "/api/projects/select-directory",
        remoteAddress: "203.0.113.9",
      });
      assert.equal(response.statusCode, 403);
      assert.equal(harness.picker.calls, 0);
    } finally {
      await closeHarness(harness);
      fs.rmSync(selected, { recursive: true, force: true });
    }
  });

  void it("rejects non-local browser origins", async () => {
    const selected = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-selected-"));
    const harness = await startHarness(() => ({
      status: "selected",
      path: selected,
    }));

    try {
      const rejected = await harness.server.inject({
        method: "POST",
        url: "/api/projects/select-directory",
        headers: { origin: "https://evil.example" },
      });
      assert.equal(rejected.statusCode, 403);
      assert.equal(harness.picker.calls, 0);

      const accepted = await harness.server.inject({
        method: "POST",
        url: "/api/projects/select-directory",
        headers: { origin: "http://localhost:5173" },
      });
      assert.equal(accepted.statusCode, 200);
      assert.equal(harness.picker.calls, 1);
    } finally {
      await closeHarness(harness);
      fs.rmSync(selected, { recursive: true, force: true });
    }
  });

  void it("rejects request parameters while allowing an empty body", async () => {
    const selected = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-selected-"));
    const harness = await startHarness(() => ({
      status: "selected",
      path: selected,
    }));

    try {
      const bodyResponse = await selectDirectory(harness, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "rm -rf /", script: "choose folder" }),
      });
      assert.equal(bodyResponse.status, 400);

      const emptyBodyResponse = await selectDirectory(harness, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(emptyBodyResponse.status, 200);

      const queryParamResponse = await fetch(
        `${harness.baseUrl}/api/projects/select-directory?command=rm`,
        { method: "POST" },
      );
      assert.equal(queryParamResponse.status, 400);
      assert.equal(harness.picker.calls, 1);
    } finally {
      await closeHarness(harness);
      fs.rmSync(selected, { recursive: true, force: true });
    }
  });

  void it("supports registering the selected absolute path through the existing API", async () => {
    const selected = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-selected-"));
    const harness = await startHarness(() => ({
      status: "selected",
      path: selected,
    }));

    try {
      const selectionResponse = await selectDirectory(harness);
      assert.equal(selectionResponse.status, 200);
      const selection = (await selectionResponse.json()) as { path: string };

      const createResponse = await fetch(`${harness.baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Picked Project",
          projectDirPath: selection.path,
        }),
      });
      assert.equal(createResponse.status, 201);
      const created = (await createResponse.json()) as {
        id: string;
        name: string;
        path: string;
      };
      assert.equal(created.name, "Picked Project");
      assert.equal(created.path, selected);

      const duplicateResponse = await fetch(`${harness.baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Duplicate",
          projectDirPath: selection.path,
        }),
      });
      assert.equal(duplicateResponse.status, 409);

      const listResponse = await fetch(`${harness.baseUrl}/api/projects`);
      const projects = (await listResponse.json()) as { id: string }[];
      assert.equal(projects.length, 1);
      assert.equal(projects[0]?.id, created.id);
    } finally {
      await closeHarness(harness);
      fs.rmSync(selected, { recursive: true, force: true });
    }
  });

  void it("updates an existing project with the validated absolute path", async () => {
    const selected = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-selected-"));
    const harness = await startHarness(() => ({ status: "cancelled" }));

    try {
      const createResponse = await fetch(`${harness.baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Original",
          projectDirPath: selected,
        }),
      });
      assert.equal(createResponse.status, 201);
      const created = (await createResponse.json()) as { id: string };

      const updateResponse = await fetch(
        `${harness.baseUrl}/api/projects/${encodeURIComponent(created.id)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Renamed",
            projectDirPath: selected,
          }),
        },
      );
      assert.equal(updateResponse.status, 200);
      const updated = (await updateResponse.json()) as {
        name: string;
        path: string;
      };
      assert.equal(updated.name, "Renamed");
      assert.equal(updated.path, selected);
    } finally {
      await closeHarness(harness);
      fs.rmSync(selected, { recursive: true, force: true });
    }
  });

  void it("refuses to delete a project referenced as a workflow directory, and deletes it once unreferenced", async () => {
    const selected = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-selected-"));
    const harness = await startHarness(() => ({ status: "cancelled" }));

    try {
      const createProjectResponse = await fetch(`${harness.baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Referenced Project", projectDirPath: selected }),
      });
      assert.equal(createProjectResponse.status, 201);
      const project = (await createProjectResponse.json()) as { id: string; name: string };

      const createWorkflowResponse = await fetch(`${harness.baseUrl}/api/workflows`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "wf_project_reference",
          name: "Uses the project",
          description: "",
          projectDirectory: selected,
          stages: [{ id: "st_1", name: "Stage", agentAssignments: [], order: 0 }],
        }),
      });
      assert.equal(createWorkflowResponse.status, 201);

      // A workflow stores the directory path, not the registry id; deletion
      // must refuse while that path is referenced.
      const blocked = await fetch(
        `${harness.baseUrl}/api/projects/${encodeURIComponent(project.id)}`,
        { method: "DELETE" },
      );
      assert.equal(blocked.status, 409);
      const blockedBody = (await blocked.json()) as { message: string };
      assert.match(blockedBody.message, /referenced by existing workflows/);
      assert.match(blockedBody.message, new RegExp(project.name));

      const stillListed = (await (await fetch(`${harness.baseUrl}/api/projects`)).json()) as { id: string }[];
      assert.deepEqual(stillListed.map((row) => row.id), [project.id]);

      const deleteWorkflow = await fetch(`${harness.baseUrl}/api/workflows/wf_project_reference`, {
        method: "DELETE",
      });
      assert.equal(deleteWorkflow.status, 204);

      const deleted = await fetch(
        `${harness.baseUrl}/api/projects/${encodeURIComponent(project.id)}`,
        { method: "DELETE" },
      );
      assert.equal(deleted.status, 204);
      assert.deepEqual(await (await fetch(`${harness.baseUrl}/api/projects`)).json(), []);

      const missing = await fetch(
        `${harness.baseUrl}/api/projects/${encodeURIComponent(project.id)}`,
        { method: "DELETE" },
      );
      assert.equal(missing.status, 404);
    } finally {
      await closeHarness(harness);
      fs.rmSync(selected, { recursive: true, force: true });
    }
  });

  void it("keeps registration validation for missing paths and relative traversal", async () => {
    const harness = await startHarness(() => ({ status: "cancelled" }));

    try {
      const missingResponse = await fetch(`${harness.baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Missing",
          projectDirPath: path.join(
            os.tmpdir(),
            `diakosys-does-not-exist-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          ),
        }),
      });
      assert.equal(missingResponse.status, 400);

      const traversalResponse = await fetch(`${harness.baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Traversal",
          projectDirPath: "../escape",
        }),
      });
      assert.equal(traversalResponse.status, 403);
    } finally {
      await closeHarness(harness);
    }
  });
});

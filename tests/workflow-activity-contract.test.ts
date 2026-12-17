/**
 * Contract tests for the Workflow Monitor activity feed transport.
 *
 * The frontend activity timeline (frontend/src/pages/ActivityMonitor.tsx)
 * consumes two contracts that this file pins:
 *
 * 1. The live `workflow.activity` event published on the bus is FLAT: the
 *    whitelisted activity payload fields are spread next to `activityId`,
 *    `executionId`, `stageIndex`, `kind`, `at` and `sequence`
 *    (src/workflow-activity.ts publishActivity). There is no nested `payload`
 *    object inside it — a nested shape would make every live row render empty.
 * 2. GET /api/events?executionId=… delivers only events whose aggregateId is
 *    that execution, so the Monitor never renders another execution's rows.
 *
 * Both are exercised against the real Fastify server with a scripted adapter
 * that emits a deterministic activity stream during its prompt.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "../src/server/api.ts";
import { eventBus } from "../src/events.ts";
import type { EventEnvelope } from "../src/events.ts";
import { UnknownAgentError } from "../src/errors.ts";
import type {
  AgentDescriptor,
  OpenCodeActivity,
  OpenCodeAdapter,
  OpenCodePromptResult,
} from "../src/opencode.ts";
import { asJsonObject, stringField, type JsonObject } from "./helpers.ts";

const SCRIPTED_AGENT: AgentDescriptor = {
  id: "agent-a",
  name: "Agent A",
  description: "Default workflow agent",
  mode: "all",
  hidden: false,
};

/**
 * Execution adapter with a deterministic activity stream. Every prompt emits
 * the same sequence, so contract assertions never depend on timing.
 */
class ScriptedActivityAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options = { projectDirectory: "", model: "" };
  readonly agents: AgentDescriptor[] = [SCRIPTED_AGENT];

  probe(): Promise<string> {
    return Promise.resolve("mock:localhost:4096");
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(true);
  }

  listAgents(): Promise<AgentDescriptor[]> {
    return Promise.resolve([...this.agents]);
  }

  getAgent(agentId: string): Promise<AgentDescriptor> {
    const agent = this.agents.find((candidate) => candidate.id === agentId);
    if (agent === undefined) return Promise.reject(new UnknownAgentError(agentId));
    return Promise.resolve(agent);
  }

  /** The executor runs stages with freshSession, so a session must exist. */
  beginSession(): Promise<string> {
    return Promise.resolve("ses_scripted");
  }

  prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
    onActivity?: (activity: OpenCodeActivity) => void;
  }): Promise<OpenCodePromptResult> {
    const emit = input.onActivity;
    if (emit !== undefined) {
      emit({ type: "step.started", step: 1 });
      emit({ type: "tool.started", tool: "bash", toolCallId: "call_1" });
      emit({ type: "text.delta", text: "scripted agent output" });
      emit({ type: "tool.completed", tool: "bash", toolCallId: "call_1", durationMs: 15 });
      emit({ type: "text.completed" });
      emit({ type: "step.completed", step: 1, finish: "stop" });
    }
    return Promise.resolve({
      sessionId: "ses_scripted",
      finish: "stop",
      role: "assistant",
      text: "scripted agent output",
      raw: { info: { finish: "stop", role: "assistant" }, parts: [] },
    });
  }

  abort(): Promise<void> {
    return Promise.resolve();
  }

  activeSessionId(): string | undefined {
    return undefined;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

interface Harness {
  baseUrl: string;
  dbPath: string;
  close: () => Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-activity-contract-"));
  const dbPath = path.join(dir, "activity.db");

  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;

  const server = await createApiServer("127.0.0.1", 0, {
    adapterFactory: () => new ScriptedActivityAdapter(),
    catalogAdapterFactory: () => new ScriptedActivityAdapter(),
  });
  const address = server.server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    dbPath,
    close: async () => {
      if (server.server.listening) {
        await server.close();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Create a one-stage workflow, execute it, and wait until the execution
 * reaches a terminal state so the persisted activity feed is complete.
 */
async function createAndExecute(
  harness: Harness,
  name: string,
): Promise<{ workflowId: string; executionId: string }> {
  const workflowId = `wf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const createResponse = await fetch(`${harness.baseUrl}/api/workflows`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: workflowId,
      name,
      description: "",
      stages: [
        {
          id: `${workflowId}_stage_0`,
          name: "Scripted Stage",
          description: "",
          instructions: "run the scripted stage",
          agentAssignments: ["agent-a"],
          conditions: {},
          order: 0,
        },
      ],
    }),
  });
  assert.equal(createResponse.status, 201);
  const created: JsonObject = asJsonObject(await createResponse.json(), "POST /api/workflows");
  assert.equal(created.id, workflowId);

  const executeResponse = await fetch(
    `${harness.baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/execute`,
    { method: "POST" },
  );
  assert.equal(executeResponse.status, 201);
  const started: JsonObject = asJsonObject(await executeResponse.json(), "POST /api/workflows/:id/execute");
  const executionId = stringField(started, "id", "execution response");

  const deadline = Date.now() + 5_000;
  for (;;) {
    const detailResponse = await fetch(
      `${harness.baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/executions/${encodeURIComponent(executionId)}`,
    );
    assert.equal(detailResponse.status, 200);
    const detail: JsonObject = asJsonObject(await detailResponse.json(), "execution detail");
    const status = detail.status;
    if (status === "completed" || status === "failed" || status === "cancelled") {
      assert.equal(status, "completed", `execution ${executionId} ended as ${String(status)}`);
      return { workflowId, executionId };
    }
    assert.ok(Date.now() < deadline, `timed out waiting for execution ${executionId}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Read a bounded slice of the long-lived SSE stream. The stream never ends on
 * its own, so the abort timer ends the read; everything collected so far is
 * the result (same pattern as tests/api.test.ts readSseChunk).
 */
async function readSseBounded(url: string, timeoutMs = 1_500): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const chunks: string[] = [];
  try {
    const response = await fetch(url, {
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const body = response.body;
    assert.ok(body !== null, "SSE response has no body");
    const reader = body.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(Buffer.from(next.value ?? new Uint8Array()).toString("utf8"));
    }
    return chunks.join("");
  } catch (err) {
    // The bounded read ends when the abort timer fires; the collected chunks
    // are the result. Any other error must surface.
    if (!controller.signal.aborted) throw err;
    return chunks.join("");
  } finally {
    clearTimeout(timer);
  }
}

/** Split raw SSE text into parsed data frames; comments and partial writes are skipped. */
function parseSseFrames(raw: string): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  for (const block of raw.split("\n\n")) {
    for (const line of block.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        const parsed: unknown = JSON.parse(line.slice("data: ".length));
        if (parsed !== null && typeof parsed === "object") {
          frames.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore frames that are not complete JSON.
      }
    }
  }
  return frames;
}

void test("live workflow.activity events use the flat payload contract", async () => {
  const harness = await startHarness();
  const envelopes: EventEnvelope[] = [];
  const unsubscribe = eventBus.subscribe((event) => {
    if (event.eventType === "workflow.activity") envelopes.push(event);
  });

  try {
    const { executionId } = await createAndExecute(harness, "Flat Payload Workflow");

    const activityEnvelopes = envelopes.filter((event) => event.payload.executionId === executionId);
    assert.ok(activityEnvelopes.length > 0, "no workflow.activity events were published");

    for (const event of activityEnvelopes) {
      const payload = event.payload;
      // Flat contract: metadata fields sit next to the whitelisted payload fields.
      assert.equal(typeof payload.activityId, "string");
      assert.equal(payload.executionId, executionId);
      assert.equal(typeof payload.stageIndex, "number");
      assert.equal(typeof payload.kind, "string");
      assert.equal(typeof payload.at, "number");
      assert.equal(typeof payload.sequence, "number");
      // The frontend parses this flat shape; a nested `payload` object would
      // make every live row render empty.
      assert.ok(!("payload" in payload), "activity payload must be flat, not nested");
    }

    const kinds = activityEnvelopes.map((event) => String(event.payload.kind));
    assert.ok(kinds.includes("stage.started"), `missing stage.started, got ${kinds.join(", ")}`);
    assert.ok(kinds.includes("stage.completed"), `missing stage.completed, got ${kinds.join(", ")}`);

    const toolStart = activityEnvelopes.find((event) => event.payload.kind === "tool.started");
    assert.ok(toolStart !== undefined, "scripted tool start was not published");
    assert.equal(toolStart?.payload.tool, "bash");
  } finally {
    unsubscribe();
    await harness.close();
  }
});

void test("GET /api/events?executionId= delivers only that execution's events", async () => {
  const harness = await startHarness();

  try {
    const a = await createAndExecute(harness, "Execution A Workflow");
    const b = await createAndExecute(harness, "Execution B Workflow");

    const raw = await readSseBounded(
      `${harness.baseUrl}/api/events?executionId=${encodeURIComponent(b.executionId)}`,
    );
    const frames = parseSseFrames(raw);
    assert.ok(frames.length > 0, "SSE stream delivered no frames");

    let activityFrames = 0;
    for (const frame of frames) {
      // The handshake frame (system.connected) is sent before the subscription
      // and is never filtered; skip it.
      if (frame.eventType === "system.connected") continue;
      assert.equal(frame.aggregateId, b.executionId, "SSE delivered another execution's events");
      if (frame.eventType === "workflow.activity") {
        activityFrames += 1;
        const payload = frame.payload as Record<string, unknown>;
        assert.equal(payload.executionId, b.executionId);
        assert.ok(!("payload" in payload), "streamed activity payload must be flat");
      }
    }
    assert.ok(activityFrames > 0, "filtered stream contained no activity events for the execution");
    assert.ok(!raw.includes(a.executionId), "filtered stream leaked the other execution's id");
  } finally {
    await harness.close();
  }
});
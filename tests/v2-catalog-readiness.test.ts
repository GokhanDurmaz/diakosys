/**
 * Phase 3A — v2 catalog readiness unit tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { V2ClientImpl, type CatalogReadinessOptions } from "../src/opencode-v2.ts";
import type { AgentDescriptor } from "../src/agent-catalog.ts";
import { CatalogUnavailableError } from "../src/errors.ts";
import { isAgentNotFoundError } from "@opencode/client";

interface FakeAgentApi {
  listCalls: number;
  getCalls: number;
}

interface FakeClient extends FakeAgentApi {
  agent: {
    list: () => Promise<{ data: AgentDescriptor[] }>;
    get: (input: { agentID: string }) => Promise<{ data: AgentDescriptor }>;
  };
}

const FAST: Required<CatalogReadinessOptions> = { pollIntervalMs: 10, settleMs: 40, timeoutMs: 500 };

function makeV2Client(handlers: {
  list: () => Promise<AgentDescriptor[]>;
  get: (agentId: string) => Promise<AgentDescriptor>;
}, readiness: CatalogReadinessOptions = FAST): { client: V2ClientImpl; calls: { list: number; get: number } } {
  const calls = { list: 0, get: 0 };
  const fake: FakeClient = {
    listCalls: 0,
    getCalls: 0,
    agent: {
      list: async () => {
        calls.list += 1;
        return { data: await handlers.list() };
      },
      get: async (input: { agentID: string }) => {
        calls.get += 1;
        return { data: await handlers.get(input.agentID) };
      },
    },
  };
  const client = new V2ClientImpl({
    url: "http://127.0.0.1:1",
    directory: "/tmp/v2-catalog-readiness",
    client: fake as any,
    modelProvider: "mock",
    modelId: "mock-model",
    password: "unused",
    hostname: "127.0.0.1",
    port: 0,
    timeout: 1_000,
    catalogReadiness: readiness,
  });
  return { client, calls };
}

const build: AgentDescriptor = { id: "build", name: "Build", mode: "primary" as const, hidden: false };

void test("v2 catalog: empty snapshots are retried until a stable catalog appears", async () => {
  const snapshots = [[], [], [build], [build], [build], [build]];
  let firstNonEmptyAt = 0;
  const { client, calls } = makeV2Client({
    list: () => {
      const snapshot = snapshots.shift() ?? [build];
      if (snapshot.length > 0 && firstNonEmptyAt === 0) firstNonEmptyAt = Date.now();
      return Promise.resolve(snapshot);
    },
    get: () => Promise.resolve({ ...build, description: "Build agent" }),
  });
  const started = Date.now();
  const agents = await client.listAgents("/tmp/project");
  assert.ok(agents?.length === 1);
  assert.equal(agents?.[0]?.id, "build");
  assert.ok(calls.list >= 3, "should have polled after empty responses");
  assert.ok(Date.now() - firstNonEmptyAt >= FAST.settleMs, "should wait settle interval after first non-empty");
  assert.ok(Date.now() - started < FAST.timeoutMs, "should complete within timeout");
});

void test("v2 catalog: readiness requires consecutive identical snapshots", async () => {
  const { client, calls } = makeV2Client({
    list: () => Promise.resolve([build]),
    get: () => Promise.resolve({ ...build, description: "Build agent" }),
  });
  const started = Date.now();
  const agents = await client.listAgents("/tmp/project");
  assert.ok(agents?.length === 1);
  assert.equal(agents?.[0]?.id, "build");
  assert.ok(Date.now() - started >= FAST.settleMs, "should wait settle interval even when already ready");
  assert.ok(Date.now() - started < FAST.timeoutMs, "should not wait for full timeout");
  assert.ok(calls.list >= 2, "should poll at least twice for consecutive snapshots");
});

void test("v2 catalog: empty until timeout throws CatalogUnavailableError", async () => {
  const { client, calls } = makeV2Client({
    list: () => Promise.resolve([]),
    get: () => Promise.resolve({ id: "build", name: "Build", mode: "primary" as const, hidden: false }),
  }, { pollIntervalMs: 10, settleMs: 20, timeoutMs: 120 });
  await assert.rejects(client.listAgents("/tmp/project"), (err) => {
    assert.ok(err instanceof CatalogUnavailableError);
    assert.ok(err.message.includes("remained empty"));
    return true;
  });
  assert.ok(calls.list >= 2, "should have polled at least twice before giving up");
});

void test("v2 catalog: unstable until timeout throws CatalogUnavailableError", async () => {
  let n = 0;
  const { client, calls } = makeV2Client({
    list: () => {
      return Promise.resolve([{ id: `agent-${n++}`, name: `Agent ${n}`, mode: "primary" as const, hidden: false }]);
    },
    get: () => Promise.resolve({ id: "build", name: "Build", mode: "primary" as const, hidden: false }),
  }, { pollIntervalMs: 10, settleMs: 30, timeoutMs: 120 });
  await assert.rejects(client.listAgents("/tmp/project"), (err) => {
    assert.ok(err instanceof CatalogUnavailableError);
    assert.ok(err.message.includes("did not stabilize"));
    return true;
  });
  assert.ok(calls.list >= 4, "should have polled multiple times for changing snapshots");
});

void test("v2 getAgent: retries AgentNotFoundError then succeeds", async () => {
  let attempts = 0;
  function agentNotFound(id: string): unknown {
    return { _tag: "AgentNotFoundError", agentID: id, message: `Agent not found: ${id}` };
  }
  const { client, calls } = makeV2Client({
    list: () => Promise.resolve([build]),
    get: (id) => {
      attempts += 1;
      if (attempts < 3) throw agentNotFound(id);
      return Promise.resolve({ id: "diakosys-reviewer", name: "Diakosys Reviewer", mode: "subagent" as const, hidden: false });
    },
  });
  const agent = await client.getAgent("diakosys-reviewer", "/tmp");
  assert.equal(agent.id, "diakosys-reviewer");
  assert.equal(calls.get, 3, "should have retried twice before success");
});

void test("v2 getAgent: propagates unrelated errors without retry", async () => {
  const boom = new Error("catalog exploded");
  const { client, calls } = makeV2Client({
    list: () => Promise.resolve([build]),
    get: () => Promise.reject(boom),
  });
  await assert.rejects(client.getAgent("diakosys-reviewer", "/tmp"), (err) => {
    assert.equal(err, boom);
    return true;
  });
  assert.equal(calls.get, 1, "should not retry on unexpected error");
});

void test("v2 getAgent: not-found after timeout rethrows the original error", async () => {
  function agentNotFound(id: string): unknown {
    return { _tag: "AgentNotFoundError", agentID: id, message: `Agent not found: ${id}` };
  }
  const error = agentNotFound("unknown-agent");
  const { client, calls } = makeV2Client({
    list: () => Promise.resolve([build]),
    get: () => {
      throw error;
    },
  }, { pollIntervalMs: 10, settleMs: 20, timeoutMs: 80 });
  await assert.rejects(client.getAgent("unknown-agent", "/tmp"), (err) => {
    assert.ok(isAgentNotFoundError(err));
    assert.ok(err === error || (err instanceof Error && err.message.includes("not found")));
    return true;
  });
  assert.ok(calls.get >= 2, "should have retried before giving up");
});

void test("v2 listAgents: propagates unrelated errors without retry", async () => {
  const boom = new Error("unexpected list failure");
  const { client, calls } = makeV2Client({
    list: () => Promise.reject(boom),
    get: () => Promise.resolve({ id: "build", name: "Build", mode: "primary" as const, hidden: false }),
  });
  await assert.rejects(client.listAgents("/tmp/project"), (err) => {
    assert.equal(err, boom);
    return true;
  });
  assert.equal(calls.list, 1, "should not retry on unexpected error");
});

void test("v2 catalog: no excessive delay when already ready", async () => {
  const started = Date.now();
  const { client, calls } = makeV2Client({
    list: () => Promise.resolve([build]),
    get: () => Promise.resolve({ id: "build", name: "Build", mode: "primary" as const, hidden: false }),
  }, { pollIntervalMs: 10, settleMs: 60, timeoutMs: 1_000 });
  const agents = await client.listAgents("/tmp/project");
  assert.ok(agents?.length === 1);
  assert.equal(agents?.[0]?.id, "build");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= FAST.settleMs, "should still respect settle interval");
  assert.ok(elapsed < 600, "should not wait for full timeout");
  assert.ok(calls.list <= 15, "should not poll excessively");
});

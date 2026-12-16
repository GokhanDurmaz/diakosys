/**
 * Health monitor tests: deterministic scheduler (fake clock and timers), the
 * connectivity→inference dependency, exponential backoff with reset, the
 * no-overlap guard, and disabled-entity skipping. The provider is a scripted
 * fake fetch; no timers or real endpoints are involved.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, closeDatabase } from "../src/db.ts";
import { ModelRegistry } from "../src/model-registry.ts";
import {
  ModelHealthMonitor,
  DEFAULT_CONNECTIVITY_INTERVAL_MS,
  DEFAULT_INFERENCE_INTERVAL_MS,
} from "../src/model-health-monitor.ts";
import type { ProbeTransport } from "../src/provider-probes.ts";

interface FakeProvider {
  calls: string[];
  transport: ProbeTransport;
  setBehaviour(behaviour: "ok" | "down" | "auth" | "hang"): void;
}

function fakeProvider(modelIds: string[]): FakeProvider {
  let behaviour: "ok" | "down" | "auth" | "hang" = "ok";
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push(url);
    if (behaviour === "hang") {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    if (behaviour === "down") throw new Error("fetch failed: ECONNREFUSED");
    if (behaviour === "auth") return new Response("{}", { status: 401 });
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({ data: modelIds.map((id) => ({ id })) }), { status: 200 });
    }
    await new Promise((resolve) => setTimeout(resolve, 3));
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "pong" } }], usage: { total_tokens: 2 }, model: modelIds[0] }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return {
    calls,
    transport: { fetch: fetchImpl, timeoutMs: 400 },
    setBehaviour: (b) => {
      behaviour = b;
    },
  };
}

interface Harness {
  db: DatabaseSync;
  reg: ModelRegistry;
  monitor: ModelHealthMonitor;
  provider: FakeProvider;
  clock: () => number;
  advance(ms: number): void;
  cleanup(): void;
}

function harness(
  options: { connectivityMs?: number; inferenceMs?: number; modelIds?: string[] } = {},
): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-monitor-"));
  const db = openDatabase(path.join(dir, "monitor.db"));
  let clockValue = 1_000;
  const reg = new ModelRegistry(db, { now: () => clockValue });
  const provider = fakeProvider(options.modelIds ?? ["qwen3-32b"]);
  const monitor = new ModelHealthMonitor({
    registry: reg,
    transport: provider.transport,
    connectivityIntervalMs: options.connectivityMs ?? DEFAULT_CONNECTIVITY_INTERVAL_MS,
    inferenceIntervalMs: options.inferenceMs ?? DEFAULT_INFERENCE_INTERVAL_MS,
    now: () => clockValue,
  });
  const prov = reg.createProvider({ name: "lan", baseUrl: "http://127.0.0.1:9999/v1", apiKey: "sk-key-abcdefghijklmn" });
  reg.upsertDiscoveredModel(prov.id, { providerModelId: "qwen3-32b" });
  return {
    db,
    reg,
    monitor,
    provider,
    clock: () => clockValue,
    advance: (ms) => {
      clockValue += ms;
    },
    cleanup: () => {
      monitor.stop();
      closeDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function provId(h: Harness): string {
  return h.reg.listProviders()[0]!.id;
}
function modelId(h: Harness): string {
  return h.reg.listModels()[0]!.id;
}

void test("healthy provider: connectivity pass records health and inference pass proves generation", async () => {
  const h = harness();
  try {
    await h.monitor.runConnectivityPass(h.clock());
    const provider = h.reg.getProviderPublic(provId(h))!;
    assert.equal(provider.status, "healthy");
    assert.ok(provider.latencyMs !== null);
    const connectivityHistory = h.reg.listHealthHistory("provider", provId(h), 5);
    assert.equal(connectivityHistory[0]!.kind, "connectivity");
    assert.equal(connectivityHistory[0]!.status, "healthy");

    await h.monitor.runInferencePass(h.clock());
    const model = h.reg.getModel(modelId(h))!;
    assert.equal(model.status, "healthy", "inference success is the only path to healthy models");
    assert.ok(model.tokensPerSec !== null && model.tokensPerSec > 0);
    assert.equal(model.ttftMs, null, "non-streaming probe does not fabricate TTFT");
    assert.deepEqual(h.reg.listHealthHistory("model", modelId(h), 1)[0]!.kind, "inference");
  } finally {
    h.cleanup();
  }
});

void test("unreachable provider: marked offline and never inference-probed", async () => {
  const h = harness();
  try {
    h.provider.setBehaviour("down");
    await h.monitor.runConnectivityPass(h.clock());
    assert.equal(h.reg.getProviderPublic(provId(h))!.status, "offline");
    assert.ok(h.reg.getProviderPublic(provId(h))!.lastError!.includes("ECONNREFUSED"));

    const callsBefore = h.provider.calls.length;
    await h.monitor.runInferencePass(h.clock());
    assert.equal(h.provider.calls.length, callsBefore, "dead provider is not hammered with generation calls");
    assert.equal(h.provider.calls.some((c) => c.includes("chat/completions")), false);
    assert.equal(h.reg.getModel(modelId(h))!.status, "unknown", "model keeps its previous (unknown) state");
  } finally {
    h.cleanup();
  }
});

void test("auth failures surface as degraded, not offline", async () => {
  const h = harness();
  try {
    h.provider.setBehaviour("auth");
    const outcome = await h.monitor.checkProviderById(provId(h));
    assert.equal(outcome.status, "degraded");
    assert.equal(outcome.errorCategory, "auth");
    assert.equal(h.reg.getProviderPublic(provId(h))!.status, "degraded");
  } finally {
    h.cleanup();
  }
});

void test("automatic failures back off exponentially and a success resets the schedule", async () => {
  const h = harness({ connectivityMs: 1_000 });
  try {
    h.provider.setBehaviour("down");
    await h.monitor.runConnectivityPass(h.clock());
    const afterOne = h.provider.calls.length;

    // Within the 1×base backoff window: skipped, no additional request.
    h.advance(500);
    await h.monitor.runConnectivityPass(h.clock());
    assert.equal(h.provider.calls.length, afterOne, "skipped while backed off");

    // Past 1×base: checked again and fails again with a doubled window.
    h.advance(600);
    await h.monitor.runConnectivityPass(h.clock());
    assert.equal(h.provider.calls.length, afterOne + 1, "checked after first backoff window");

    // 2×base from the second failure must pass before the third check.
    h.advance(1_500);
    await h.monitor.runConnectivityPass(h.clock());
    assert.equal(h.provider.calls.length, afterOne + 1, "still backed off (2×base)");
    h.advance(600);
    await h.monitor.runConnectivityPass(h.clock());
    assert.equal(h.provider.calls.length, afterOne + 2, "checked after doubled window");

    // Recovery is immediate once the window passes; success clears backoff.
    h.provider.setBehaviour("ok");
    h.advance(16_000);
    await h.monitor.runConnectivityPass(h.clock());
    assert.equal(h.reg.getProviderPublic(provId(h))!.status, "healthy");
    const successCount = h.provider.calls.length;

    h.provider.setBehaviour("down");
    await h.monitor.runConnectivityPass(h.clock());
    assert.equal(h.provider.calls.length, successCount + 1);
    h.advance(1_100);
    await h.monitor.runConnectivityPass(h.clock());
    assert.equal(h.provider.calls.length, successCount + 2, "backoff restarted at 1×base after a success");
  } finally {
    h.cleanup();
  }
});

void test("manual checks bypass backoff but never overlap an in-flight check", async () => {
  const h = harness({ connectivityMs: 60_000 });
  try {
    // Hang the first check, then attempt a second one concurrently.
    h.provider.setBehaviour("hang");
    const pending = h.monitor.checkProviderById(provId(h));
    const second = await h.monitor.checkProviderById(provId(h));
    assert.equal(second.errorCategory, "in-flight", "second concurrent check declines");
    assert.equal(h.provider.calls.length, 1, "only one request was issued");
    // Let the hung request time out (transport timeoutMs 400).
    const first = await pending;
    assert.equal(first.status, "offline");
    assert.ok(first.errorCategory === "timeout" || first.errorCategory === "network");

    // A failed automatic check backs off; a manual check still runs.
    h.provider.setBehaviour("down");
    await h.monitor.runConnectivityPass(h.clock());
    const automaticCount = h.provider.calls.length;
    await h.monitor.checkProviderById(provId(h));
    assert.equal(h.provider.calls.length, automaticCount + 1, "manual check bypasses backoff");
  } finally {
    h.cleanup();
  }
});

void test("disabled providers and models are skipped by automatic passes", async () => {
  const h = harness();
  try {
    h.reg.updateProvider(provId(h), { enabled: false });
    await h.monitor.runConnectivityPass(h.clock());
    await h.monitor.runInferencePass(h.clock());
    assert.equal(h.provider.calls.length, 0, "disabled provider receives no probes");
    assert.equal(h.reg.getProviderPublic(provId(h))!.status, "disabled");

    h.reg.updateProvider(provId(h), { enabled: true });
    await h.monitor.runConnectivityPass(h.clock());
    h.reg.setModelEnabled(modelId(h), false);
    await h.monitor.runInferencePass(h.clock());
    assert.equal(h.provider.calls.filter((c) => c.includes("chat/completions")).length, 0, "disabled models are not probed");
  } finally {
    h.cleanup();
  }
});

void test("scheduler: start/stop bookkeeping, unref-safe, disabled when intervals are zero", () => {
  const h = harness({ connectivityMs: 5_000, inferenceMs: 10_000 });
  const timers: { fn: () => void; ms: number }[] = [];
  let cleared = 0;
  const monitor = new ModelHealthMonitor({
    registry: h.reg,
    transport: h.provider.transport,
    connectivityIntervalMs: 5_000,
    inferenceIntervalMs: 10_000,
    now: h.clock,
    setIntervalFn: ((fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length;
    }) as unknown as NonNullable<ConstructorParameters<typeof ModelHealthMonitor>[0]["setIntervalFn"]>,
    clearIntervalFn: () => {
      cleared += 1;
    },
  });
  try {
    monitor.start();
    monitor.start();
    assert.equal(timers.length, 1, "start is idempotent");
    assert.equal(timers[0]!.ms, 5_000, "tick period is the smaller interval");
    assert.equal(monitor.isRunning(), true);
    monitor.stop();
    monitor.stop();
    assert.equal(cleared, 1, "stop is idempotent");
    assert.equal(monitor.isRunning(), false);

    const disabled = new ModelHealthMonitor({
      registry: h.reg,
      connectivityIntervalMs: 0,
      inferenceIntervalMs: 0,
    });
    disabled.start();
    assert.equal(disabled.isRunning(), false, "interval<=0 disables the scheduler");
  } finally {
    monitor.stop();
    h.cleanup();
  }
});

void test("manual model probe on a reachable provider succeeds end to end", async () => {
  const h = harness();
  try {
    const outcome = await h.monitor.probeModelById(modelId(h));
    assert.equal(outcome.status, "healthy");
    assert.ok(h.provider.calls.some((c) => c.includes("/chat/completions")));
  } finally {
    h.cleanup();
  }
});

void test("availability: a live refresh restores disappeared models and marks missing ones offline", async () => {
  const h = harness({ modelIds: ["qwen3-32b"] });
  try {
    const extra = h.reg.upsertDiscoveredModel(h.reg.listProviders()[0]!.id, { providerModelId: "llama3-8b" });
    await h.monitor.checkProviderById(provId(h));
    assert.ok(h.reg.getModel(extra.id)!.disappearedAt !== null, "model missing from the live list is marked");
    assert.equal(h.reg.getModel(extra.id)!.status, "offline");

    // The provider starts listing it again: availability restores it.
    const restored = fakeProvider(["qwen3-32b", "llama3-8b"]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-monitor2-"));
    const db2 = openDatabase(path.join(dir, "m2.db"));
    const reg2 = new ModelRegistry(db2, { now: () => 5_000 });
    const p2 = reg2.createProvider({ name: "lan", baseUrl: "http://127.0.0.1:9999/v1" });
    const m2 = reg2.upsertDiscoveredModel(p2.id, { providerModelId: "llama3-8b" });
    reg2.markUndiscoveredModels(p2.id, []);
    assert.ok(reg2.getModel(m2.id)!.disappearedAt !== null);
    const monitor2 = new ModelHealthMonitor({ registry: reg2, transport: restored.transport, connectivityIntervalMs: 0, inferenceIntervalMs: 0, now: () => 6_000 });
    await monitor2.checkProviderById(p2.id);
    assert.equal(reg2.getModel(m2.id)!.disappearedAt, null, "model listed again comes back");
    closeDatabase(db2);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally {
    h.cleanup();
  }
});

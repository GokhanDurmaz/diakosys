/**
 * Unit tests for the progress-aware inactivity handling (src/prompt-inactivity.ts).
 *
 * These tests pin the two halves of the mechanism:
 * - the progress classifier: what counts as meaningful progress and what does
 *   not (heartbeats, repeated identical deltas, duplicate step/tool sightings)
 * - the watchdog: the inactivity window is measured from the last meaningful
 *   progress, expiry is deferred while a tool is in flight, and `stop()`
 *   guarantees no late expiry can fail an already-completed prompt.
 *
 * All timing is deterministic: mocked timers and clock, no real waits.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createProgressClassifier,
  createInactivityWatchdog,
  PromptInactivityError,
} from "../src/prompt-inactivity.ts";

/**
 * Capture a rejection without triggering an unhandled-rejection warning:
 * the promise is attached immediately and the error is returned for asserts.
 */
function captureRejection(promise: Promise<never>): Promise<unknown> {
  return promise.catch((err: unknown) => err);
}

/** Yield to microtasks so promise handlers attached by a tick can run. */
async function yieldMicrotasks(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

// ——— progress classifier ————————————————————————————————————————————————

void test("classifier: a new text delta counts as progress and anchors the window", () => {
  const classifier = createProgressClassifier();
  const observedAt = Date.now();
  assert.equal(classifier.observe({ type: "text.delta", text: "hello" }), true);
  // Alive while the window since the last progress has not expired...
  assert.equal(classifier.isAlive(1000, observedAt + 500), true);
  // ...and dead once it has.
  assert.equal(classifier.isAlive(1000, observedAt + 1500), false);
  assert.equal(classifier.lastSignal()?.kind, "text.delta");
});

void test("classifier: empty and consecutive identical deltas are not progress", () => {
  const classifier = createProgressClassifier();
  assert.equal(classifier.observe({ type: "text.delta", text: "" }), false);
  assert.equal(classifier.observe({ type: "text.delta", text: "same" }), true);
  // A repeat of the immediately preceding delta is not new progress.
  assert.equal(classifier.observe({ type: "text.delta", text: "same" }), false);
  assert.equal(classifier.observe({ type: "text.delta", text: "other" }), true);
  // The repeated text is new again once something else came between them.
  assert.equal(classifier.observe({ type: "text.delta", text: "same" }), true);
});

void test("classifier: text completion counts as lifecycle progress", () => {
  const classifier = createProgressClassifier();
  assert.equal(classifier.observe({ type: "text.completed" }), true);
  assert.equal(classifier.lastSignal()?.kind, "text.completed");
});

void test("classifier: each step number counts once per lifecycle phase", () => {
  const classifier = createProgressClassifier();
  assert.equal(classifier.observe({ type: "step.started", step: 1 }), true);
  // The same step restarting is a duplicate, not progress.
  assert.equal(classifier.observe({ type: "step.started", step: 1 }), false);
  assert.equal(classifier.observe({ type: "step.started", step: 2 }), true);
  assert.equal(classifier.observe({ type: "step.completed", step: 1 }), true);
  assert.equal(classifier.observe({ type: "step.completed", step: 1 }), false);
  assert.equal(classifier.observe({ type: "step.completed", step: 2 }), true);
  // A missing step number still dedupes as its own identity.
  assert.equal(classifier.observe({ type: "step.started" }), true);
  assert.equal(classifier.observe({ type: "step.started" }), false);
});

void test("classifier: tool runs count per identity; duplicate events do not", () => {
  const classifier = createProgressClassifier();
  assert.equal(classifier.observe({ type: "tool.started", tool: "bash", toolCallId: "call_1" }), true);
  assert.equal(classifier.hasToolInFlight(), true);
  // A duplicate start for the same in-flight run is not new progress.
  assert.equal(classifier.observe({ type: "tool.started", tool: "bash", toolCallId: "call_1" }), false);
  assert.equal(classifier.observe({ type: "tool.completed", tool: "bash", toolCallId: "call_1" }), true);
  assert.equal(classifier.hasToolInFlight(), false);
  // A terminal event for an already-decided run is not progress.
  assert.equal(classifier.observe({ type: "tool.failed", tool: "bash", toolCallId: "call_1" }), false);
  // A different call id is a new run.
  assert.equal(classifier.observe({ type: "tool.started", tool: "bash", toolCallId: "call_2" }), true);
  assert.equal(classifier.observe({ type: "tool.failed", tool: "bash", toolCallId: "call_2" }), true);
  // Tools without a call id are identified by tool name alone.
  assert.equal(classifier.observe({ type: "tool.started", tool: "read" }), true);
  assert.equal(classifier.hasToolInFlight(), true);
});

void test("classifier: status counts only when the attempt strictly increases", () => {
  const classifier = createProgressClassifier();
  assert.equal(classifier.observe({ type: "status", status: "retry", attempt: 2 }), true);
  assert.equal(classifier.observe({ type: "status", status: "retry", attempt: 2 }), false);
  assert.equal(classifier.observe({ type: "status", status: "retry", attempt: 1 }), false);
  // Heartbeats carry no attempt and never count.
  assert.equal(classifier.observe({ type: "status", status: "thinking" }), false);
  assert.equal(classifier.observe({ type: "status", status: "error" }), false);
  assert.equal(classifier.observe({ type: "status", status: "retry", attempt: 3 }), true);
  assert.equal(classifier.lastSignal()?.kind, "status(retry, attempt 3)");
});

void test("classifier: liveness covers in-flight tools, silence, and disabled windows", () => {
  // A prompt that started 10s ago and produced nothing yet.
  const classifier = createProgressClassifier(Date.now() - 10_000);
  const now = Date.now();
  assert.equal(classifier.isAlive(5000, now), false, "silent beyond the window is dead");
  assert.equal(classifier.isAlive(0, now), true, "a non-positive window disables enforcement");
  assert.equal(classifier.isAlive(-1, now), true, "any non-positive window disables enforcement");
  classifier.observe({ type: "tool.started", tool: "bash" });
  // A tool in flight keeps the prompt alive regardless of elapsed time.
  assert.equal(classifier.isAlive(5000, now + 1_000_000), true);
});

// ——— inactivity watchdog ————————————————————————————————————————————————

void test("watchdog: expiry fires after a silent window with a distinct inactivity error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let expireCalls = 0;
  const watchdog = createInactivityWatchdog({
    inactivityTimeoutMs: 1000,
    onExpire: () => {
      expireCalls += 1;
    },
  });
  const rejection = captureRejection(watchdog.expiry());

  t.mock.timers.tick(999);
  assert.equal(expireCalls, 0, "the window has not expired yet");
  t.mock.timers.tick(1);
  const err = await rejection;
  assert.ok(err instanceof PromptInactivityError);
  assert.equal(err.name, "PromptInactivityError");
  assert.equal(err.inactivityTimeoutMs, 1000);
  assert.equal(
    err.message,
    "prompt inactivity timeout: no meaningful progress for 1000ms" +
      " (no meaningful progress observed since the prompt started)",
  );
  assert.equal(expireCalls, 1, "onExpire runs exactly once, before the rejection");
  watchdog.stop();
});

void test("watchdog: meaningful progress re-arms the window from the last progress", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let expired = false;
  const watchdog = createInactivityWatchdog({ inactivityTimeoutMs: 1000 });
  const rejection = watchdog.expiry().catch((err: unknown) => {
    expired = true;
    return err;
  });

  t.mock.timers.tick(900);
  watchdog.note({ type: "text.delta", text: "progress at 900" });
  // 800ms after the last progress: still inside the window.
  t.mock.timers.tick(800);
  await yieldMicrotasks();
  assert.equal(expired, false, "1700ms elapsed but only 800ms since the last progress");
  // 1000ms after the last progress: the window expires. Total elapsed 1900ms.
  t.mock.timers.tick(200);
  const err = await rejection;
  assert.equal(expired, true);
  assert.ok(err instanceof PromptInactivityError);
  assert.equal(err.lastProgress, "text.delta");
  watchdog.stop();
});

void test("watchdog: heartbeats and repeated identical deltas do not re-arm the window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let expired = false;
  const watchdog = createInactivityWatchdog({ inactivityTimeoutMs: 1000 });
  const rejection = watchdog.expiry().catch((err: unknown) => {
    expired = true;
    return err;
  });

  // One real progress event anchors the window...
  watchdog.note({ type: "text.delta", text: "identical" });
  // ...then only heartbeats and a repeated identical delta for 3000ms.
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(500);
    watchdog.note({ type: "status", status: "thinking" });
    watchdog.note({ type: "text.delta", text: "identical" });
  }
  await yieldMicrotasks();
  assert.equal(expired, true, "heartbeats and repeats never counted, so the window expired");
  const err = await rejection;
  assert.ok(err instanceof PromptInactivityError);
  assert.equal(err.lastProgress, "text.delta");
  watchdog.stop();
});

void test("watchdog: a tool in flight defers expiry until it reaches a terminal state", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let expired = false;
  const watchdog = createInactivityWatchdog({ inactivityTimeoutMs: 1000 });
  const rejection = watchdog.expiry().catch((err: unknown) => {
    expired = true;
    return err;
  });

  watchdog.note({ type: "tool.started", tool: "bash", toolCallId: "c1" });
  // 30s of silence with the tool still running: work, not a stall.
  for (let i = 0; i < 30; i++) t.mock.timers.tick(1000);
  await yieldMicrotasks();
  assert.equal(expired, false, "an in-flight tool must never be misclassified as a stall");

  // The terminal event counts and re-arms; one window later it expires.
  watchdog.note({ type: "tool.completed", tool: "bash", toolCallId: "c1" });
  t.mock.timers.tick(1000);
  await yieldMicrotasks();
  assert.equal(expired, true);
  await rejection;
  watchdog.stop();
});

void test("watchdog: stop prevents any later expiry and is idempotent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let expireCalls = 0;
  const watchdog = createInactivityWatchdog({
    inactivityTimeoutMs: 1000,
    onExpire: () => {
      expireCalls += 1;
    },
  });
  let expired = false;
  // The handler is attached but the promise is never awaited: by contract a
  // stopped watchdog must not settle the expiry promise at all.
  watchdog.expiry().catch(() => {
    expired = true;
  });

  t.mock.timers.tick(500);
  watchdog.stop();
  watchdog.stop(); // idempotent
  t.mock.timers.tick(10_000);
  watchdog.note({ type: "text.delta", text: "after stop" });
  t.mock.timers.tick(10_000);
  await yieldMicrotasks();
  assert.equal(expired, false, "a stopped watchdog must never expire");
  assert.equal(expireCalls, 0);
});

void test("watchdog: a non-positive window never expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let expired = false;
  const watchdog = createInactivityWatchdog({ inactivityTimeoutMs: 0 });
  watchdog.expiry().catch(() => {
    expired = true;
  });

  watchdog.note({ type: "status", status: "thinking" });
  t.mock.timers.tick(1_000_000);
  await yieldMicrotasks();
  assert.equal(expired, false, "enforcement disabled means the prompt can never expire");
  watchdog.stop();
});
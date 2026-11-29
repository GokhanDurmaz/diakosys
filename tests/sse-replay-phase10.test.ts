/**
 * SSE Replay-to-Live Transition Tests - Phase 10
 *
 * Verifies complete event delivery guarantees:
 * - No event loss during replay-to-live transition
 * - No duplicate delivery across replay/live boundary
 * - Correct ordering by stable event ID
 * - Correct Last-Event-ID reconnection behavior
 * - Reliable subscription cleanup on disconnection
 */

import assert from "node:assert";
import { describe, it, afterEach } from "node:test";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { EventBus } from "../src/events.ts";
import type { SupportedEventType } from "../src/events.ts";

const __dirname = import.meta.dirname;

// Helper to create a fresh test database with EventBus initialized
const createTestDbWithBus = (): { db: DatabaseSync; bus: EventBus } => {
  const testDbDir = `${__dirname}/../test-db`;
  const dbPath = `${testDbDir}/test_sse_replay_isolated_${Date.now()}_${Math.random().toString(36).slice(2)}.db`;

  if (fs.existsSync(dbPath)) {
    fs.unlinkSync(dbPath);
  }
  fs.mkdirSync(testDbDir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  const bus = new EventBus("test", db);

  return { db, bus };
};

describe("SSE Replay-to-Live Transition Guarantees", () => {
  let testFiles: Array<{ db: DatabaseSync; bus: EventBus }> = [];

  afterEach(() => {
    // Clean up all test databases
    for (const { db } of testFiles) {
      if (db) {
        db.close();
      }
    }
    testFiles = [];
  });

  it("should deliver events in correct order during replay", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const receivedEvents: string[] = [];
    const expectedOrder = ["test_1", "test_2", "test_3"];

    // Publish events before subscription
    for (const id of expectedOrder) {
      bus.publish({
        id,
        timestamp: Date.now(),
        eventType: `test.${id}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    // Subscribe with Last-Event-ID undefined (replay from start)
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);
    }, undefined!);

    // Wait a bit to ensure replay completes synchronously
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(receivedEvents, expectedOrder, "Events should be delivered in correct order");
    subscription();
  });

  it("should not lose events published during replay", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const receivedEvents: string[] = [];

    // Publish initial event
    bus.publish({
      id: "test_1",
      timestamp: Date.now(),
      eventType: "test.event1" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    // Subscribe - this will replay test_1 and buffer any new events
    let replayInProgress = false;
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);

      if (!replayInProgress && event.id === "test_1") {
        // Mark that we've received the first replay event
        replayInProgress = true;

        // Publish a live event while subscriber is still in replay mode
        bus.publish({
          id: "test_live",
          timestamp: Date.now(),
          eventType: "test.live" as any,
          aggregateType: "test",
          aggregateId: "a1",
          payload: {},
          schemaVersion: 1,
        });
      }
    }, undefined!);

    // Wait for both replay and live event to be delivered
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.ok(receivedEvents.includes("test_1"), "Should receive test_1 during replay");
    assert.ok(receivedEvents.includes("test_live"), "Should receive live event published during replay");

    // Verify no duplicates
    assert.equal(
      receivedEvents.filter(e => e === "test_1").length,
      1,
      "test_1 should appear exactly once"
    );
    assert.equal(
      receivedEvents.filter(e => e === "test_live").length,
      1,
      "live event should appear exactly once"
    );

    subscription();
  });

  it("should not deliver duplicate events after replay completes", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    // Publish multiple events
    const expectedIds = ["test_1", "test_2", "test_3"];
    for (const id of expectedIds) {
      bus.publish({
        id,
        timestamp: Date.now(),
        eventType: `test.event${id.replace("test_", "")}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    // Subscribe from start
    const received: string[] = [];
    const subscription = bus.subscribe((event) => {
      received.push(event.id);
    }, undefined!);

    // Wait for replay to complete
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(received, expectedIds, "Should receive all events in order");
    assert.equal(received.length, expectedIds.length, "Should have exactly one of each event (no duplicates)");

    subscription();
  });

  it("should correctly handle Last-Event-ID from middle of history", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    // Publish multiple events
    for (let i = 1; i <= 5; i++) {
      bus.publish({
        id: `test_${i}`,
        timestamp: Date.now(),
        eventType: `test.event${i}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    // Subscribe with Last-Event-ID pointing to test_3 (should replay test_4 and test_5)
    const received: string[] = [];
    const subscription = bus.subscribe((event) => {
      received.push(event.id);
    }, "test_3");

    // Wait for replay to complete
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(received, ["test_4", "test_5"], "Should only replay events after Last-Event-ID");
    subscription();
  });

  it("should handle multiple concurrent publications during replay without loss", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const receivedEvents: string[] = [];

    // Publish initial event
    bus.publish({
      id: "test_1",
      timestamp: Date.now(),
      eventType: "test.event1" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    // Subscribe - this will replay test_1 and buffer any new events
    let replayInProgress = false;
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);

      if (!replayInProgress && event.id === "test_1") {
        // Mark that we've received the first replay event
        replayInProgress = true;

        // Publish multiple live events while subscriber is still replaying
        for (let i = 0; i < 3; i++) {
          bus.publish({
            id: `test_live_${i}`,
            timestamp: Date.now(),
            eventType: "test.live" as any,
            aggregateType: "test",
            aggregateId: "a1",
            payload: { index: i },
            schemaVersion: 1,
          });
        }
      }
    }, undefined!);

    // Wait for everything to be delivered
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.ok(receivedEvents.includes("test_1"), "Should receive test_1");
    assert.equal(
      receivedEvents.filter(e => e.startsWith("test_live_")).length,
      3,
      "Should receive all 3 live events published during replay"
    );

    // Verify no duplicates
    assert.equal(
      receivedEvents.filter(e => e === "test_1").length,
      1,
      "test_1 should appear exactly once"
    );

    subscription();
  });

  it("should handle client disconnection and cleanup properly", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    let subscriptionRemoved = false;

    // Track if subscription is removed from map
    const originalUnsubscribeById = bus.unsubscribeById.bind(bus);
    bus.unsubscribeById = function(id: string) {
      subscriptionRemoved = true;
      return originalUnsubscribeById(id);
    };

    const subFn = bus.subscribe(() => {}, undefined!);

    assert.notEqual(subFn, undefined, "Should return unsubscribe function");

    // Call unsubscribe
    subFn();

    // Small delay to ensure cleanup
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The subscription should be removed
    assert.ok(subscriptionRemoved, "Subscription should be removed from bus on unsubscribe");

    // Try to publish after unsubscribe - should not crash
    bus.publish({
      id: "test_event",
      timestamp: Date.now(),
      eventType: "test.event" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });
  });

  it("should handle reconnection with Last-Event-ID correctly", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const subscriber1Events: string[] = [];
    const subscriber2Events: string[] = [];

    // First subscriber connects and gets test_1 through test_3
    for (let i = 1; i <= 3; i++) {
      bus.publish({
        id: `test_${i}`,
        timestamp: Date.now(),
        eventType: `test.event${i}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    const sub1 = bus.subscribe((event) => {
      subscriber1Events.push(event.id);
    }, undefined!);

    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(
      subscriber1Events,
      ["test_1", "test_2", "test_3"],
      "First subscriber should get first 3 events"
    );

    // Publish more events
    for (let i = 4; i <= 5; i++) {
      bus.publish({
        id: `test_${i}`,
        timestamp: Date.now(),
        eventType: `test.event${i}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    // Second subscriber connects with Last-Event-ID from first subscriber's perspective
    const sub2 = bus.subscribe((event) => {
      subscriber2Events.push(event.id);
    }, "test_3");

    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(subscriber2Events, ["test_4", "test_5"], "Second subscriber should get remaining events");

    sub1();
    sub2();
  });

  it("should handle empty replay history followed by live events", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const receivedEvents: string[] = [];

    // Subscribe without any prior events (empty history)
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);
    }, undefined!);

    // Publish events after subscription
    for (let i = 1; i <= 3; i++) {
      bus.publish({
        id: `test_${i}`,
        timestamp: Date.now(),
        eventType: `test.event${i}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    // Wait for events to be delivered
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(receivedEvents.length, 3, "Should receive all 3 live events");
    assert.deepEqual(receivedEvents, ["test_1", "test_2", "test_3"], "Events should be in order");

    subscription();
  });

  it("should maintain correct ordering across replay and live events", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const receivedEvents: string[] = [];

    // Publish initial events
    bus.publish({
      id: "test_1",
      timestamp: Date.now(),
      eventType: "test.event1" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });
    bus.publish({
      id: "test_2",
      timestamp: Date.now(),
      eventType: "test.event2" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    // Subscribe - this will replay test_1 and test_2, buffering any new events
    let replayInProgress = false;
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);

      if (!replayInProgress && event.id === "test_1") {
        replayInProgress = true;
        // Publish live event that should come AFTER test_2
        bus.publish({
          id: "test_live_after_2",
          timestamp: Date.now(),
          eventType: "test.live" as any,
          aggregateType: "test",
          aggregateId: "a1",
          payload: {},
          schemaVersion: 1,
        });
      }
    }, undefined!);

    await new Promise((resolve) => setTimeout(resolve, 300));

    // Verify ordering: test_1, test_2, then live event
    assert.ok(receivedEvents.includes("test_1"), "Should receive test_1");
    assert.ok(receivedEvents.includes("test_2"), "Should receive test_2");
    assert.ok(
      receivedEvents.includes("test_live_after_2"),
      "Should receive live event"
    );

    // Check order is correct (live event comes after test_2)
    const test1Idx = receivedEvents.indexOf("test_1");
    const test2Idx = receivedEvents.indexOf("test_2");
    const liveIdx = receivedEvents.indexOf("test_live_after_2");

    assert.ok(test1Idx < test2Idx, "test_1 should come before test_2");
    assert.ok(test2Idx < liveIdx, "live event should come after test_2");

    subscription();
  });
});

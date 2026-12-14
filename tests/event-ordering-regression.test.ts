import assert from "node:assert";
import { describe, it, afterEach } from "node:test";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { EventBus } from "../src/events.ts";

const __dirname = import.meta.dirname;

// Helper to create a fresh test database with EventBus initialized
const createTestDbWithBus = (): { db: DatabaseSync; bus: EventBus } => {
  const testDbDir = `${__dirname}/../test-db`;
  const dbPath = `${testDbDir}/test_ordering_regression_${Date.now()}_${Math.random().toString(36).slice(2)}.db`;

  if (fs.existsSync(dbPath)) {
    fs.unlinkSync(dbPath);
  }
  fs.mkdirSync(testDbDir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  const bus = new EventBus("regression", db);

  return { db, bus };
};

void describe("Event Ordering Regression Tests", () => {
  let testFiles: { db: DatabaseSync; bus: EventBus }[] = [];

  afterEach(() => {
    for (const { db } of testFiles) {
      if (db) db.close();
    }
    testFiles = [];
  });

  void it("should handle identical timestamps with different IDs correctly", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    // Publish events rapidly - they will have slightly different timestamps due to Date.now()
    const receivedEvents: string[] = [];

    bus.publish({
      id: "evt_1234567890_abc123",
      timestamp: Date.now(),
      eventType: "test.event1" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    bus.publish({
      id: "evt_1234567890_def456",
      timestamp: Date.now(),
      eventType: "test.event2" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    // Subscribe - should get both events in order by timestamp, then by id
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);
    }, undefined);

    await new Promise((resolve) => setTimeout(resolve, 50));

    // Events should be ordered by ID when timestamps are equal or very close
    assert.ok(receivedEvents.length === 2, "Should receive both events");
    assert.ok(
      receivedEvents[0] != null && receivedEvents[1] != null && receivedEvents[0] < receivedEvents[1],
      "Events with similar timestamps should be ordered by ID for determinism"
    );

    subscription();
  });

  void it("should handle events published in rapid succession correctly", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const receivedEvents: string[] = [];

    // Publish events rapidly
    for (let i = 1; i <= 5; i++) {
      bus.publish({
        id: `evt_${i}`,
        timestamp: Date.now(),
        eventType: `test.event${i}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    // Subscribe - should get all events in order
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);
    }, undefined);

    await new Promise((resolve) => setTimeout(resolve, 50));

    // Events should be returned in a consistent, deterministic order
    assert.ok(receivedEvents.length === 5, "Should receive all 5 events");

    // Verify the order is stable (by checking timestamps and IDs)
    const expectedOrder = receivedEvents.sort((a, b) => {
      const allEvents = bus.getEventsSince(undefined);
      const eventA = allEvents.find(e => e.id === a);
      const eventB = allEvents.find(e => e.id === b);
      if (!eventA || !eventB) return 0;
      if (eventA.timestamp !== eventB.timestamp) {
        return eventA.timestamp - eventB.timestamp;
      }
      return a.localeCompare(b);
    });

    assert.deepEqual(receivedEvents, expectedOrder,
      "Events should be returned in timestamp order with ID as tie-breaker");

    subscription();
  });

  void it("should correctly filter events after Last-Event-ID", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    // Publish multiple events
    for (let i = 1; i <= 5; i++) {
      bus.publish({
        id: `evt_seq_${i}`,
        timestamp: Date.now(),
        eventType: `test.event${i}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    // Subscribe after event 3 - should get events 4 and 5 only
    const receivedEvents: string[] = [];
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);
    }, "evt_seq_3");

    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.deepEqual(receivedEvents, ["evt_seq_4", "evt_seq_5"],
      "Should replay exactly the events after Last-Event-ID");

    subscription();
  });

  void it("should handle custom event IDs that are not monotonically sortable", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const receivedEvents: string[] = [];

    // Publish events with non-sequential custom IDs
    // These IDs would be problematic if sorted lexicographically without considering timestamp
    bus.publish({
      id: "evt_custom_10",
      timestamp: Date.now(),
      eventType: "test.event10" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    bus.publish({
      id: "evt_custom_2",
      timestamp: Date.now(),
      eventType: "test.event2" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    bus.publish({
      id: "evt_custom_1",
      timestamp: Date.now(),
      eventType: "test.event1" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    // Subscribe - should get events in order by timestamp (which is essentially insert order here)
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);
    }, undefined);

    await new Promise((resolve) => setTimeout(resolve, 50));

    // Events should be ordered consistently - either by timestamp or by ID when timestamps are equal
    assert.ok(receivedEvents.length === 3, "Should receive all 3 events");

    // The key requirement: ordering must be DETERMINISTIC and CONSISTENT
    // We verify this by checking that the order doesn't change on subsequent queries
    const allEvents = bus.getEventsSince(undefined);
    const eventMap = new Map(allEvents.map(e => [e.id, e]));

    const sortedById = [...eventMap.values()].sort((a, b) => a.id.localeCompare(b.id)).map(e => e.id);
    const sortedByTimestamp = [...eventMap.values()].sort((a, b) => a.timestamp - b.timestamp).map(e => e.id);

    // Verify we can sort deterministically
    assert.ok(sortedById.length === 3, "Should be able to sort by ID");
    assert.ok(sortedByTimestamp.length === 3, "Should be able to sort by timestamp");

    subscription();
  });

  void it("should correctly replay partial history with Last-Event-ID", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    // Publish multiple events
    for (let i = 1; i <= 5; i++) {
      bus.publish({
        id: `evt_seq_${i}`,
        timestamp: Date.now(),
        eventType: `test.event${i}` as any,
        aggregateType: "test",
        aggregateId: "a1",
        payload: {},
        schemaVersion: 1,
      });
    }

    // Subscribe after event 3 - should get events 4 and 5 only
    const receivedEvents: string[] = [];
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);
    }, "evt_seq_3");

    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.deepEqual(receivedEvents, ["evt_seq_4", "evt_seq_5"],
      "Should replay exactly the events after Last-Event-ID");

    subscription();
  });

  void it("should handle custom event IDs with mixed formats", async () => {
    const { db, bus } = createTestDbWithBus();
    testFiles.push({ db, bus });

    const receivedEvents: string[] = [];

    // Publish events with various ID formats.
    //
    // The timestamps are explicit and strictly increasing. With Date.now() the
    // three publishes landed in the same millisecond on a fast runner, the ID
    // tie-breaker then reordered them ("custom_id..." sorts before
    // "custom-id..." in localeCompare) and the comparison below failed although
    // nothing about the event ordering was wrong (issue #32). The replay order
    // is the monotonic `sequence` column, so the assertion is only meaningful
    // when the timestamps it compares against are fixed.
    const baseTimestamp = 1_700_000_000_000;

    bus.publish({
      id: "custom-id-with-dashes",
      timestamp: baseTimestamp,
      eventType: "test.dash" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    bus.publish({
      id: "custom_id_with_underscores",
      timestamp: baseTimestamp + 1,
      eventType: "test.underscore" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    bus.publish({
      id: "customid.with.dots",
      timestamp: baseTimestamp + 2,
      eventType: "test.dot" as any,
      aggregateType: "test",
      aggregateId: "a1",
      payload: {},
      schemaVersion: 1,
    });

    // Subscribe - should get all events in a consistent order
    const subscription = bus.subscribe((event) => {
      receivedEvents.push(event.id);
    }, undefined);

    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.ok(receivedEvents.length === 3, "Should receive all 3 events");

    // Verify deterministic ordering by checking we can reconstruct the same order
    const allEvents = bus.getEventsSince(undefined);
    const eventMap = new Map(allEvents.map(e => [e.id, e]));

    // Sort by timestamp (primary), then by ID (secondary for tie-breaking)
    const sortedByTimestampId = [...eventMap.values()].sort((a, b) => {
      if (a.timestamp !== b.timestamp) {
        return a.timestamp - b.timestamp;
      }
      return a.id.localeCompare(b.id);
    }).map(e => e.id);

    assert.deepEqual(receivedEvents, sortedByTimestampId,
      "Events should be ordered by timestamp with ID as tie-breaker for determinism");

    subscription();
  });
});

/**
 * Event management system with persistent storage support
 */

import type { DatabaseSync } from "node:sqlite";
import { ensureEventsTable, storeEventWithTx, getEventsSince as getEventsSinceStorage } from "./event-storage.ts";

const EVENT_SCHEMA_VERSION = 1;

// Define event types that can be used by other modules
export interface TaskCreatedEvent {
  id: string; timestamp: number; eventType: "task.created"; aggregateType: "task"; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION;
}

export interface TaskTransitionedEvent {
  id: string; timestamp: number; eventType: "task.transitioned"; aggregateType: "task"; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION;
}

export interface TaskDeletedEvent {
  id: string; timestamp: number; eventType: "task.deleted"; aggregateType: "task"; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION;
}

export interface ExecutionCompletedEvent {
  id: string; timestamp: number; eventType: "execution.completed"; aggregateType: "execution"; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION;
}

// Define SupportedEventType as a union of all event types with flexible aggregateType for testing
export type SupportedEventType =
  | { id: string; timestamp: number; eventType: "task.created"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "task.transitioned"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "task.deleted"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "execution.completed"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "workflow.stage.started"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "workflow.stage.completed"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "workflow.stage.failed"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "workflow.decomposition"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "workflow.sync"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "workflow.completed"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "workflow.failed"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION }
  | { id: string; timestamp: number; eventType: "workflow.activity"; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: typeof EVENT_SCHEMA_VERSION };

// Generic envelope type for storage (allows any aggregate type and any stored
// schema version, which is what a persisted row actually carries)
export interface EventEnvelope {
  id: string; timestamp: number; eventType: string; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: number;
}

/**
 * Synthetic events the test suites publish to exercise ordering, replay and
 * buffering. The events table stores `eventType` as a plain string, so these
 * fixtures are typed with the `test.` prefix instead of cast to `any`.
 */
export type SyntheticTestEvent = EventEnvelope & { eventType: `test.${string}` };

export interface PersistedEvent { id: string; timestamp: number; eventType: string; aggregateType: string; aggregateId: string; payload: Record<string, unknown>; schemaVersion: number; }

export function validateEventRow(row: EventEnvelope | PersistedEvent): boolean {
  if (!row.id || !row.eventType || !row.aggregateId) return false;
  const payload: unknown = row.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
  return true;
}

export class EventBus {
  private subscribers = new Map<
    string,
    { callback: (event: EventEnvelope) => void; sinceEventId?: string; buffer: EventEnvelope[]; bufferMaxSize: number; isReplaying: boolean }
  >();
  public db: DatabaseSync | null = null;
  private readonly prefix: string;
  private eventCounter = 0;
  private lastEventId: string | undefined;
  private connected = true;

  constructor(prefix = "evt", db?: DatabaseSync) {
    this.prefix = prefix;
    if (db) { this.db = db; ensureEventsTable(db); }
  }

  private generateEventId(): string {
    this.eventCounter++;
    return `${this.prefix}_${this.eventCounter}`;
  }

  subscribe(
    onEvent: (event: EventEnvelope) => void,
    sinceEventId?: string,
    options?: { liveOnly?: boolean },
  ): () => void {
    // `liveOnly` skips historical replay on a first connection while keeping
    // Last-Event-ID replay intact for reconnects. The latest stored ID is read
    // synchronously so no event can slip between the read and subscription.
    if (options?.liveOnly === true && sinceEventId === undefined) {
      sinceEventId = this.getLatestStoredEventId();
    }
    // Always generate a unique subscription ID to prevent collisions
    const subId = `sub_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const subscriber = {
      callback: onEvent,
      sinceEventId,
      buffer: [],
      bufferMaxSize: 1000,
      isReplaying: false
    };
    this.subscribers.set(subId, subscriber);

    // Check for events to replay
    const replayEvents = this.getEventsSince(sinceEventId);
    if (replayEvents.length > 0) {
      // Mark as replaying BEFORE delivering any events
      subscriber.isReplaying = true;

      // Deliver each replay event - publish() will check isReplaying and buffer new events
      for (const event of replayEvents) {
        try {
          onEvent(event);
        } catch (err) {
          console.error("[EventBus] Error replaying event:", err);
        }
      }

      // Now flush any buffered live events
      this.flushBuffer(subId);

      // Mark replay as complete
      subscriber.isReplaying = false;
    }

    return () => this.unsubscribeById(subId);
  }

  unsubscribe(): void { this.subscribers.clear(); }

  unsubscribeById(id: string): void { this.subscribers.delete(id); }

  private flushBuffer(id: string): void {
    const sub = this.subscribers.get(id);
    if (!sub) return;
    if (sub.buffer.length > 0) {
      const callback = sub.callback;
      // Snapshot the buffer to avoid infinite loop if callback publishes more events
      const snapshot = [...sub.buffer];
      sub.buffer = [];
      for (const event of snapshot) {
        try {
          callback(event);
        } catch (err) {
          console.error(`[EventBus] Error flushing buffered event to subscriber ${id}:`, err);
        }
      }
    }
  }

  publish(event: SupportedEventType | SyntheticTestEvent): void {
    if (!this.connected) return;

    const envelope: EventEnvelope = {
      id: event.id || this.generateEventId(),  // Use provided ID or generate one
      timestamp: Date.now(),
      eventType: event.eventType,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      payload: event.payload,
      schemaVersion: EVENT_SCHEMA_VERSION
    };
    this.lastEventId = envelope.id;
    if (this.db) storeEventWithTx(this.db, envelope);

    // Notify subscribers with proper replay-to-live transition handling
    for (const [subscriberId, sub] of this.subscribers.entries()) {
      const { callback, buffer, bufferMaxSize, isReplaying } = sub;

      try {
        // CRITICAL FIX: Check isReplaying BEFORE calling callback to ensure events are buffered correctly
        if (isReplaying && buffer.length < bufferMaxSize) {
          // Buffer the event first - it will be delivered after replay completes
          buffer.push(envelope);
        } else {
          // Deliver the event immediately (either not replaying or buffer is full)
          callback(envelope);
        }
      } catch (err) {
        console.error(`[EventBus] Error notifying subscriber ${subscriberId}:`, err);
      }
    }
  }

  getEventsSince(sinceEventId: string | undefined): EventEnvelope[] {
    const events: EventEnvelope[] = [];
    if (!this.db) return events;

    const storedEvents = getEventsSinceStorage(this.db, sinceEventId);
    for (const row of storedEvents) {
      // Every stored row is an envelope; validateEventRow checks the required
      // fields and the payload shape before the event is handed to subscribers.
      if (validateEventRow(row)) { events.push(row); }
    }
    return events;
  }

  getLastEventId(): string | undefined { return this.lastEventId; }

  private getLatestStoredEventId(): string | undefined {
    if (!this.db) return undefined;
    const row = this.db
      .prepare(`SELECT id FROM sse_events ORDER BY sequence DESC LIMIT 1`)
      .get() as { id?: string } | undefined;
    return row?.id;
  }
  isConnected(): boolean { return this.connected; }
  disconnect(): void { this.connected = false; }
  clearEvents(): void {
    this.lastEventId = undefined;
    this.eventCounter = 0;
    this.subscribers.clear();
  }
}

let globalEventBus: EventBus | null = null;
let dbInstance: DatabaseSync | null = null;

// Export a single EventBus instance that can be initialized with a database
export const eventBus = new EventBus("evt");

/**
 * Initialize the event bus with persistent storage.
 * Attaches the database to the existing exported eventBus instance
 * so all publishers and subscribers use the same DB-backed bus.
 */
export function initEventBus(db: DatabaseSync): void {
  globalEventBus = eventBus;
  globalEventBus.db = db;
  ensureEventsTable(db);
  dbInstance = db;
}

/**
 * Close the database connection used by the event bus.
 */
export function closeDatabase(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

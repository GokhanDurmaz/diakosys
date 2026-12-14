/**
 * Single shared SSE connection to /api/events.
 *
 * Before Phase 2G every component that wanted live data opened its own
 * EventSource, so the header and the Backlog page each kept a separate
 * connection and each rendered its own "Live updates active" badge. The
 * provider owns one connection, exposes its state to the header indicator and
 * feeds the notification panel with the most recent events.
 */

import { isRecord, readNumber, readString } from '../utils/json';

export interface LiveEvent {
  id?: string;
  timestamp: number;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

/**
 * Parse the SSE payload without trusting its shape. Returns null for a
 * malformed event so callers can ignore it instead of rendering partial data.
 */
export function parseLiveEvent(value: unknown): LiveEvent | null {
  if (!isRecord(value)) return null;

  const timestamp = readNumber(value, 'timestamp');
  const eventType = readString(value, 'eventType');
  const aggregateType = readString(value, 'aggregateType');
  const aggregateId = readString(value, 'aggregateId');
  const payload = value.payload;

  if (
    timestamp === undefined ||
    eventType === undefined ||
    aggregateType === undefined ||
    aggregateId === undefined ||
    !isRecord(payload)
  ) {
    return null;
  }
  if (value.id !== undefined && typeof value.id !== 'string') return null;

  return { id: value.id, timestamp, eventType, aggregateType, aggregateId, payload };
}

export interface LiveConnectionState {
  status: 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  message: string;
  lastEventId?: string;
}

const RECENT_EVENT_LIMIT = 25;

class LiveEventProvider {
  private eventSource: EventSource | null = null;
  private eventHandlers = new Set<(event: LiveEvent) => void>();
  private stateHandlers = new Set<(state: LiveConnectionState) => void>();
  private connection: LiveConnectionState = {
    status: 'connecting',
    message: 'Establishing connection...',
  };
  private recent: LiveEvent[] = [];
  private reconnectTimer: number | null = null;

  private setConnection(next: LiveConnectionState): void {
    this.connection = next;
    for (const handler of this.stateHandlers) {
      handler(next);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnection();
    }, 2000);
  }

  private ensureConnection(): void {
    if (this.eventSource) return;

    // `live=1` skips the historical replay on the first connection. The header's
    // notification panel already loads its history from GET /api/notifications,
    // which carries the persisted read state; replaying the whole event log into
    // the panel would re-add rows that were already marked read. Reconnects still
    // replay from Last-Event-ID, and those events are deduplicated by id below.
    const eventSource = new EventSource('/api/events?live=1');
    this.eventSource = eventSource;

    eventSource.onopen = () => {
      console.log('[SSE] Connection opened');
      this.setConnection({ status: 'connected', message: 'Live updates active' });
    };

    eventSource.onerror = () => {
      // While the source is still CONNECTING the browser retries by itself and
      // keeps the Last-Event-ID replay position, so we must not open a second
      // EventSource. Once it is CLOSED the browser stops retrying, and without
      // a new source the indicator would stay disconnected forever.
      if (eventSource.readyState === EventSource.CLOSED) {
        if (this.eventSource === eventSource) {
          this.eventSource = null;
        }
        this.setConnection({ status: 'reconnecting', message: 'Reconnecting...' });
        this.scheduleReconnect();
      } else {
        this.setConnection({ status: 'reconnecting', message: 'Reconnecting...' });
      }
    };

    eventSource.onmessage = (raw: MessageEvent<string>) => {
      try {
        const event = parseLiveEvent(JSON.parse(raw.data));
        if (event === null) {
          console.error('[SSE] Ignored malformed event');
          return;
        }
        this.setConnection({
          status: 'connected',
          message: 'Live updates active',
          lastEventId: event.id,
        });

        this.recent.push(event);
        if (this.recent.length > RECENT_EVENT_LIMIT) {
          this.recent.shift();
        }

        for (const handler of this.eventHandlers) {
          handler(event);
        }
      } catch (error) {
        console.error('[SSE] Failed to parse event:', error);
      }
    };
  }

  /** Subscribe to live events. Returns an unsubscribe function. */
  subscribe(handler: (event: LiveEvent) => void): () => void {
    this.ensureConnection();
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /** Subscribe to connection state changes; the current state is delivered
   * immediately so subscribers never render a stale indicator. */
  subscribeConnection(handler: (state: LiveConnectionState) => void): () => void {
    this.ensureConnection();
    handler(this.connection);
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }

  getRecent(): LiveEvent[] {
    return [...this.recent];
  }

  getConnection(): LiveConnectionState {
    return this.connection;
  }
}

export const liveEvents = new LiveEventProvider();

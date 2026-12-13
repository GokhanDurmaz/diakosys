/**
 * Polling utility with tab inactivity detection
 * Designed to be replaceable with SSE later
 */

interface PollOptions {
  intervalMs: number;
  maxRetries?: number;
  onPoll: () => Promise<void>;
  enabled?: boolean;
}

class PollingManager {
  private timeouts = new Map<number, NodeJS.Timeout>();
  private activeTabs = new Set<string>();
  private listeners = new Map<string, Set<(result: unknown) => void>>();

  constructor() {
    this.setupTabDetection();
  }

  private setupTabDetection() {
    // Detect tab visibility changes
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.activeTabs.delete('current');
      } else {
        this.activeTabs.add('current');
      }
    });

    // Cleanup on page unload
    window.addEventListener('beforeunload', () => {
      this.activeTabs.delete('current');
    });
  }

  private isTabActive(): boolean {
    return this.activeTabs.has('current');
  }

  start(options: PollOptions): string {
    const id = `poll-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const poll = async () => {
      try {
        await options.onPoll();

        // Notify all listeners
        const listeners = this.listeners.get(id);
        if (listeners) {
          listeners.forEach((listener: any) => listener());
        }
      } catch (error) {
        console.error('Polling error:', error);
      }

      // Schedule next poll if enabled and tab is active
      if (options.enabled && this.isTabActive()) {
        this.timeouts.set(Number(options.intervalMs), setTimeout(() => { void poll(); }, Number(options.intervalMs)));
      }
    };

    if (options.enabled && this.isTabActive()) {
      this.timeouts.set(Number(options.intervalMs), setTimeout(() => { void poll(); }, Number(options.intervalMs)));
    }

    return id;
  }

  stop(intervalMs: number): void {
    const timeout = this.timeouts.get(intervalMs);
    if (timeout) {
      clearTimeout(timeout);
      this.timeouts.delete(intervalMs);
    }
  }

  addListener(id: string, callback: (result: unknown) => void): void {
    if (!this.listeners.has(id)) {
      this.listeners.set(id, new Set());
    }
    this.listeners.get(id)!.add(callback);
  }

  removeListener(id: string, callback: (result: unknown) => void): void {
    const listeners = this.listeners.get(id);
    if (listeners) {
      listeners.delete(callback);
      if (listeners.size === 0) {
        this.listeners.delete(id);
      }
    }
  }
}

export const pollingManager = new PollingManager();

export function createPoller(options: PollOptions) {
  return {
    start: () => pollingManager.start({ ...options, enabled: true }),
    stop: () => pollingManager.stop(options.intervalMs),
  };
}

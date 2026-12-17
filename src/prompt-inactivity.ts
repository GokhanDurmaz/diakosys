import type { OpenCodeActivity } from "./opencode.ts";

/**
 * Progress-aware inactivity handling for adapter prompts.
 *
 * A prompt fails only when no meaningful progress is observed for the
 * configured window — elapsed total duration alone never fails a prompt that
 * keeps producing real lifecycle events. What counts as meaningful progress:
 *
 * - `text.delta` carrying new text (non-empty, and not a repeat of the
 *   previous delta)
 * - `text.completed` — a streamed text part finishing is lifecycle progress;
 *   adapters dedupe duplicate completions upstream
 * - the first sighting of each `step.started` / `step.completed` step number
 * - `tool.started` for a new tool run, and `tool.completed` / `tool.failed`
 *   for a run that has not yet reached a terminal state
 * - `status` only when `attempt` strictly increases (a retry is progress)
 *
 * What does NOT count: heartbeats (`status` without a new attempt), repeated
 * identical deltas, duplicate step sightings, and duplicate tool events for
 * the same run.
 *
 * While a tool is in flight (started but neither completed nor failed) the
 * inactivity clock is deferred: a long-running tool is work, not a stall.
 */

/**
 * The prompt was stalled: no meaningful progress for the configured window.
 * Kept distinct from provider failures (different message; the runner records
 * no verdict for inactivity, while provider errors go through the verdict path).
 */
export class PromptInactivityError extends Error {
  readonly inactivityTimeoutMs: number;
  readonly lastProgress: string | undefined;

  constructor(inactivityTimeoutMs: number, lastProgress: string | undefined) {
    super(
      `prompt inactivity timeout: no meaningful progress for ${inactivityTimeoutMs}ms` +
        (lastProgress === undefined
          ? " (no meaningful progress observed since the prompt started)"
          : ` (last meaningful progress: ${lastProgress})`),
    );
    this.name = "PromptInactivityError";
    this.inactivityTimeoutMs = inactivityTimeoutMs;
    this.lastProgress = lastProgress;
  }
}

/** The most recent counted progress signal. */
export interface ProgressSignal {
  kind: string;
  at: number;
}

export interface ProgressClassifier {
  /** Observe one activity event; returns true when it counted as meaningful progress. */
  observe(activity: OpenCodeActivity): boolean;
  /** True when a tool has started but neither completed nor failed. */
  hasToolInFlight(): boolean;
  /**
   * True when the prompt should be treated as alive: a tool is in flight, or
   * meaningful progress (or the start of the prompt) is within `windowMs`.
   * A non-positive window means inactivity is not enforced: always alive.
   */
  isAlive(windowMs: number, now?: number): boolean;
  /** The most recent counted progress signal, if any. */
  lastSignal(): ProgressSignal | undefined;
}

/**
 * Classify adapter activity into meaningful progress.
 *
 * `startedAt` anchors the first inactivity window when the prompt has not yet
 * produced any progress; pass the moment the prompt began.
 */
export function createProgressClassifier(startedAt: number = Date.now()): ProgressClassifier {
  const seenStepStarts = new Set<string>();
  const seenStepCompletes = new Set<string>();
  const toolStates = new Map<string, "inflight" | "done">();
  let lastDeltaText: string | undefined;
  let lastAttempt = 0;
  let lastSignal: ProgressSignal | undefined;

  const mark = (kind: string): boolean => {
    lastSignal = { kind, at: Date.now() };
    return true;
  };

  const hasToolInFlight = (): boolean => {
    for (const state of toolStates.values()) {
      if (state === "inflight") return true;
    }
    return false;
  };

  const toolIdentity = (tool: string, toolCallId: string | undefined): string =>
    `${tool}:${toolCallId ?? ""}`;

  return {
    observe(activity: OpenCodeActivity): boolean {
      switch (activity.type) {
        case "text.delta": {
          const text = activity.text;
          if (text.length === 0 || text === lastDeltaText) return false;
          lastDeltaText = text;
          return mark("text.delta");
        }
        case "text.completed":
          return mark("text.completed");
        case "step.started": {
          const identity = `step.started:${activity.step ?? "?"}`;
          if (seenStepStarts.has(identity)) return false;
          seenStepStarts.add(identity);
          return mark(`step.started(step ${activity.step ?? "?"})`);
        }
        case "step.completed": {
          const identity = `step.completed:${activity.step ?? "?"}`;
          if (seenStepCompletes.has(identity)) return false;
          seenStepCompletes.add(identity);
          return mark(`step.completed(step ${activity.step ?? "?"})`);
        }
        case "tool.started": {
          const identity = toolIdentity(activity.tool, activity.toolCallId);
          const previous = toolStates.get(identity);
          toolStates.set(identity, "inflight");
          // A duplicate start for the same in-flight run is not new progress.
          if (previous === "inflight") return false;
          return mark(`tool.started(${activity.tool})`);
        }
        case "tool.completed":
        case "tool.failed": {
          const identity = toolIdentity(activity.tool, activity.toolCallId);
          if (toolStates.get(identity) === "done") return false;
          toolStates.set(identity, "done");
          return mark(`${activity.type}(${activity.tool})`);
        }
        case "status": {
          const attempt = activity.attempt;
          if (attempt === undefined || !Number.isFinite(attempt) || attempt <= lastAttempt) {
            return false;
          }
          lastAttempt = attempt;
          return mark(`status(${activity.status}, attempt ${attempt})`);
        }
      }
    },
    hasToolInFlight,
    isAlive(windowMs: number, now: number = Date.now()): boolean {
      if (windowMs <= 0) return true;
      if (hasToolInFlight()) return true;
      const reference = lastSignal?.at ?? startedAt;
      return reference + windowMs > now;
    },
    lastSignal(): ProgressSignal | undefined {
      return lastSignal;
    },
  };
}

export interface InactivityWatchdogOptions {
  /** Fail the prompt only after this much time without meaningful progress. */
  inactivityTimeoutMs: number;
  /** Invoked when the inactivity window expires, before the rejection. */
  onExpire?: () => void;
}

export interface InactivityWatchdog {
  /** Feed one activity event; meaningful progress re-arms the window. */
  note(activity: OpenCodeActivity): void;
  /**
   * Rejects with a {@link PromptInactivityError} when the window expires.
   * Never settles when the window is non-positive (inactivity not enforced).
   */
  expiry(): Promise<never>;
  /** Idempotent: clears the timer and prevents any later expiry. */
  stop(): void;
}

/**
 * Re-arming inactivity timer for one prompt.
 *
 * The window is measured from the last meaningful progress: every counted
 * event re-arms the timer to the full window; non-progress events (heartbeats,
 * duplicates) leave the running timer untouched. Expiry is deferred while a
 * tool is in flight, so a long-running tool is never misclassified as a stall.
 */
export function createInactivityWatchdog(options: InactivityWatchdogOptions): InactivityWatchdog {
  const classifier = createProgressClassifier();
  const windowMs = options.inactivityTimeoutMs;
  let timer: NodeJS.Timeout | null = null;
  let settled = false;
  let rejectExpiry: ((error: PromptInactivityError) => void) | undefined;
  const expiryPromise = new Promise<never>((_, reject) => {
    rejectExpiry = reject;
  });

  const clear = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = (): void => {
    clear();
    if (windowMs <= 0) return;
    timer = setTimeout(() => {
      timer = null;
      // A tool that started but has not finished is work, not a stall: defer
      // the expiry while it is in flight and re-check later.
      if (classifier.hasToolInFlight()) {
        arm();
        return;
      }
      if (settled) return;
      settled = true;
      options.onExpire?.();
      rejectExpiry?.(new PromptInactivityError(windowMs, classifier.lastSignal()?.kind));
    }, windowMs);
  };

  if (windowMs > 0) arm();

  return {
    note(activity: OpenCodeActivity): void {
      if (windowMs <= 0 || settled) return;
      const counted = classifier.observe(activity);
      // Only meaningful progress (or a tool entering flight) re-arms the
      // window; heartbeats and duplicates leave the timer running from the
      // last real progress.
      if (counted || classifier.hasToolInFlight()) arm();
    },
    expiry(): Promise<never> {
      return expiryPromise;
    },
    stop(): void {
      settled = true;
      clear();
    },
  };
}
import type { Task } from "./types.ts";
import type { TaskStore } from "./store.ts";
import type { DatabaseSync } from "node:sqlite";
import type { OpenCodeAdapter, OpenCodeActivity } from "./opencode.ts";
import type { LifecycleLogger } from "./lifecycle.ts";
import { claimTask, claimTaskById } from "./queue.ts";
import type { CoordinatorAuthority } from "./locks.ts";
import { createInactivityWatchdog, PromptInactivityError } from "./prompt-inactivity.ts";
import type { InactivityWatchdog } from "./prompt-inactivity.ts";

/**
 * Default inactivity window for prompts when the caller configures none (ms).
 * The prompt fails only when no meaningful progress is observed for this long;
 * elapsed total duration alone never fails it.
 */
export const DEFAULT_INACTIVITY_TIMEOUT_MS = 60_000;

export type ExecutionState = "VERIFYING" | "FAILED";

/**
 * claim → prompt → verify handoff of a single task. `undefined` means the
 * queue had nothing; `state: "coordinator-disowned"` means the instance lock
 * was lost before the claim could proceed.
 */
export type ExecutionOutcome =
  | { task: Task; output: string; state: ExecutionState; lease: { owner: string; execGen: number; ttlMs: number } }
  | { task: Task; output: string; state: "coordinator-disowned" };

export interface ExecutionOptions {
  directory: string;
  /** instance-lock authority under which the claim runs. */
  coordinator: CoordinatorAuthority;
  /** task lease TTL stamped at claim time (ms). */
  taskLeaseTtlMs: number;
  /**
   * Disable the in-prompt lease heartbeat (deterministic unit tests; the
   * heartbeat interval is synchronous DB writes and safe to skip there).
   */
  noHeartbeat?: boolean;
  /**
   * Optional real-time lifecycle observer (display side channel only: never
   * persisted, never changes claim/lease/timeout behaviour). Reports the
   * claim, the prompt, and completion/failure outcomes.
   */
  lifecycle?: LifecycleLogger;
  /** Optional agent ID for this execution. Defaults to undefined. */
  agent?: string;
  /**
   * Optional privacy-safe activity observer forwarded to the adapter. Used by
   * workflow monitoring; never affects execution behaviour.
   */
  onActivity?: (activity: OpenCodeActivity) => void;
  /**
   * Force creation of a brand-new session before executing the prompt.
   * When true, calls adapter.beginSession(options.agent) after the task
   * is claimed but before the prompt. Useful for workflow stages where each
   * stage must run in isolation from previous stages. Default is false to
   * preserve existing queue/discovery behavior.
   */
  freshSession?: boolean;
  /**
   * Inactivity timeout in milliseconds: the prompt fails only when no
   * meaningful progress (streaming output, step advancement, tool
   * start/completion, retry progression) is observed for this long. Elapsed
   * total duration alone never fails a prompt that keeps making progress.
   * Set to 0 to disable inactivity enforcement (not recommended for
   * production). Default: 60000ms (1 minute).
   */
  inactivityTimeoutMs?: number;
  /**
   * Optional observer invoked immediately after the targeted claim transition
   * (READY → IN_PROGRESS) has succeeded. Workflow execution uses it to move
   * the stage's Backlog deliverables into IN_PROGRESS at the same structured
   * lifecycle moment. It never affects execution behaviour, and the
   * scheduler path (executeNext) never sets it.
   */
  onClaimed?: (taskId: string) => void;
}

/**
 * Single-step task execution (no continuous loop): claim → prompt → verify handoff.
 * The runner holds the task lease from claim until the route into VERIFYING or
 * FAILED; every write is guarded by id + lease_owner + exec_gen + unexpired.
 * A lease heartbeat (TTL/3, minimum 1s) runs during the prompt; its first
 * failure aborts the adapter prompt and anything recorded afterwards is
 * discarded — the supervisor's recovery pass owns the orphaned row.
 */
export async function executeNext(
  db: DatabaseSync,
  store: TaskStore,
  adapter: OpenCodeAdapter,
  options: ExecutionOptions,
): Promise<ExecutionOutcome | undefined> {
  const disposition = claimTask(db, {
    coordinator: options.coordinator,
    taskLeaseTtlMs: options.taskLeaseTtlMs,
  });
  if (disposition.status === "queue-empty") {
    options.lifecycle?.log("INFO", "execute", "claim", "completed", { detail: "queue empty (no READY task)" });
    return undefined;
  }
  if (disposition.status === "coordinator-disowned") {
    options.lifecycle?.error("execute", "claim", "claim blocked by coordinator lock loss");
    return { task: undefined as unknown as Task, output: "", state: "coordinator-disowned" };
  }
  return executeClaimedTask(db, store, adapter, disposition.task, disposition.lease, options);
}

/** Targeted execution either runs exactly the named task or reports why it could not. */
export type TargetedExecutionOutcome =
  | ExecutionOutcome
  | { state: "not-ready"; taskId: string }
  | { state: "not-found"; taskId: string };

/**
 * Execute exactly one named task through the same execution core as
 * {@link executeNext}. Unlike the queue-wide claim this can never select a
 * different READY task, so a workflow stage task is provably the task the
 * adapter runs.
 */
export async function executeTask(
  db: DatabaseSync,
  store: TaskStore,
  adapter: OpenCodeAdapter,
  taskId: string,
  options: ExecutionOptions,
): Promise<TargetedExecutionOutcome> {
  const disposition = claimTaskById(db, taskId, {
    coordinator: options.coordinator,
    taskLeaseTtlMs: options.taskLeaseTtlMs,
  });
  if (disposition.status === "not-found") {
    options.lifecycle?.error("execute", "claim", `targeted task ${taskId} not found`);
    return { state: "not-found", taskId };
  }
  if (disposition.status === "not-ready") {
    options.lifecycle?.error("execute", "claim", `targeted task ${taskId} is not claimable (already claimed or not READY)`);
    return { state: "not-ready", taskId };
  }
  if (disposition.status === "coordinator-disowned") {
    options.lifecycle?.error("execute", "claim", "claim blocked by coordinator lock loss");
    return { task: undefined as unknown as Task, output: "", state: "coordinator-disowned" };
  }
  return executeClaimedTask(db, store, adapter, disposition.task, disposition.lease, options);
}

async function executeClaimedTask(
  db: DatabaseSync,
  store: TaskStore,
  adapter: OpenCodeAdapter,
  task: Task,
  lease: { owner: string; execGen: number; ttlMs: number },
  options: ExecutionOptions,
): Promise<ExecutionOutcome> {
  const authority = { owner: lease.owner, execGen: lease.execGen };
  // The claim itself is a real state transition: READY → IN_PROGRESS.
  options.lifecycle?.transition("execute", task.id, "READY", "IN_PROGRESS", "queue claim");
  // Structured lifecycle moment: the workflow path observes the claim here to
  // sync deliverable statuses. The observer contract is "never throw"; if an
  // observer ever breaks it, the execution must survive — surface, never
  // propagate.
  if (options.onClaimed !== undefined) {
    try {
      options.onClaimed(task.id);
    } catch (err) {
      console.error("[Runner] onClaimed observer failed:", err instanceof Error ? err.message : String(err));
    }
  }
  options.lifecycle?.start("execute", "claim", { taskId: task.id, attempts: task.attempts, leaseMs: lease.ttlMs });
  options.lifecycle?.complete("execute", "claim", { taskId: task.id, attempts: task.attempts });

  let leaseLost = false;
  const heartbeatMs = options.noHeartbeat === true ? 0 : Math.max(1000, Math.floor(lease.ttlMs / 3));
  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          if (leaseLost) return;
          const renewed = store.heartbeatTaskLease(task.id, authority, lease.ttlMs);
          if (!renewed) {
            leaseLost = true;
            options.lifecycle?.error("execute", "lease", `task lease lost (owner ${authority.owner}) — execution aborted`);
            // name the in-flight session so the adapter cancels the agent's
            // work rather than just nudging it; if the adapter cannot honour
            // the abort (late results still arrive) the caller discards them
            void adapter.abort(adapter.activeSessionId()).catch(() => undefined);
          }
        }, heartbeatMs)
      : null;

  // Progress-aware inactivity configuration: elapsed duration alone never
  // fails the prompt; only a window without meaningful progress does.
  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
  let watchdog: InactivityWatchdog | undefined;
  let inactivityFired = false;

  try {
    options.lifecycle?.beginHeartbeat("execute", "prompt");
    options.lifecycle?.start("execute", "prompt", { taskId: task.id, attempts: task.attempts });

    // For fresh sessions, create a new session before prompting.
    // This ensures workflow stages run in isolation from each other.
    if (options.freshSession === true) {
      // Create a new session with the bound agent if specified, otherwise use
      // default. The stage's project directory is passed so the session works
      // in the project the task belongs to, not the orchestrator's own cwd.
      const beginSession = adapter.beginSession?.bind(adapter);
      if (beginSession === undefined) {
        throw new Error("OpenCode adapter does not support beginning a fresh session");
      }
      await beginSession(options.agent, options.directory);
    }

    // Inactivity watchdog: reject through the awaited chain, never throw from
    // the timer callback (an async throw there becomes an uncaught exception
    // and terminates the process). Abort the underlying operation if supported.
    if (inactivityTimeoutMs > 0) {
      watchdog = createInactivityWatchdog({
        inactivityTimeoutMs,
        onExpire: () => {
          inactivityFired = true;
          options.lifecycle?.error(
            "execute",
            "prompt",
            `prompt inactivity timeout: no meaningful progress for ${inactivityTimeoutMs}ms`,
          );
          void (async () => {
            try {
              const sessionId = adapter.activeSessionId();
              if (sessionId) {
                await adapter.abort(sessionId);
              }
            } catch {
              // Ignore abort errors - we're already timing out
            }
          })();
        },
      });
    }

    // Execute prompt; the watchdog consumes the same activity stream, so every
    // meaningful progress event re-arms the inactivity window.
    const promptPromise = adapter.prompt({
      title: task.title,
      description: task.description,
      directory: options.directory,
      agent: options.agent,
      onActivity:
        watchdog === undefined
          ? options.onActivity
          : (activity: OpenCodeActivity) => {
              watchdog?.note(activity);
              options.onActivity?.(activity);
            },
    });

    const inactivityPromise = watchdog === undefined ? null : watchdog.expiry();
    const result = await (
      inactivityPromise === null ? promptPromise : Promise.race([promptPromise, inactivityPromise])
    );

    // Stop the watchdog if the prompt completed: a late expiry must never
    // mark a completed prompt as failed.
    watchdog?.stop();

    options.lifecycle?.complete("execute", "prompt", { taskId: task.id });

    if (leaseLost || inactivityFired) {
      // If the inactivity window expired, we still have a result but mark it
      // as failed; if lease lost, return coordinator-disowned as before.
      if (inactivityFired) {
        return { task, output: result.text, state: "FAILED", lease };
      } else {
        return { task, output: result.text, state: "coordinator-disowned" };
      }
    }
    const toolCalls = result.raw.parts.filter(
      (p): p is { tool?: string } => (p as { type?: string })?.type === "tool",
    );
    const toolNames = [...new Set(toolCalls.map((p) => p.tool).filter((t): t is string => t !== undefined))];
    const recorded = store.recordExecutionHeld(task.id, authority, lease.ttlMs, {
      sessionId: result.sessionId,
      finish: result.finish,
      output: result.text,
      toolCalls: toolCalls.length,
      ...(toolNames.length > 0 ? { tools: toolNames.join(",") } : {}),
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
    });
    if (recorded === undefined) {
      return { task, output: result.text, state: "coordinator-disowned" };
    }
    // recordExecutionHeld moved IN_PROGRESS → REVIEW with the execution
    // result; observed store transition, reported for observability only.
    options.lifecycle?.transition("execute", task.id, "IN_PROGRESS", "REVIEW", "execution result recorded");
    const reviewing = store.transitionHeld(task.id, "REVIEW", authority);
    if (reviewing === undefined) {
      return { task, output: result.text, state: "coordinator-disowned" };
    }
    options.lifecycle?.transition("execute", task.id, "REVIEW", "VERIFYING", "verification handoff");
    const verifying = store.transitionHeld(task.id, "VERIFYING", authority);
    if (verifying === undefined) {
      return { task, output: result.text, state: "coordinator-disowned" };
    }
    return { task: verifying, output: result.text, state: "VERIFYING", lease };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    options.lifecycle?.error("execute", "prompt", `prompt failed: ${message}`);

    if (leaseLost || inactivityFired) {
      // If the inactivity window expired, we still have a result but mark it
      // as failed; if lease lost, return coordinator-disowned as before.
      // Inactivity does NOT record a verdict (the task row stays leased and
      // the supervisor's recovery pass owns it); provider failures below do.
      if (inactivityFired) {
        // Adapters that reject in-flight prompts when aborted surface their own
        // message through the race (the abort rejection lands before the
        // watchdog rejects); report the inactivity reason deterministically so
        // it stays distinguishable from provider failures.
        const reason =
          err instanceof PromptInactivityError
            ? err.message
            : `prompt inactivity timeout: no meaningful progress for ${inactivityTimeoutMs}ms`;
        return { task, output: reason, state: "FAILED", lease };
      } else {
        return { task, output: message, state: "coordinator-disowned" };
      }
    }

    const failure = store.recordVerdictHeld(task.id, authority, { error: message, failureKind: "execution-error" }, "FAILED", `execution error: ${message}`);
    if (failure === undefined) {
      return { task, output: message, state: "coordinator-disowned" };
    }
    options.lifecycle?.transition("execute", task.id, "IN_PROGRESS", "FAILED", "execution error");
    return { task: failure, output: message, state: "FAILED", lease };
  } finally {
    // Stop the inactivity watchdog (idempotent): no late expiry may fire after
    // the prompt has completed or failed.
    watchdog?.stop();

    if (heartbeat !== null) clearInterval(heartbeat);
    options.lifecycle?.stopHeartbeat("execute", "prompt");
  }
}

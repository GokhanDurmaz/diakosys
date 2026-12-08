import type { DatabaseSync } from "node:sqlite";
import type { OpenCodeAdapter } from "../opencode.ts";
import type { TaskStore } from "../store.ts";
import type { Workflow } from "../workflow.ts";
import type { CoordinatorAuthority } from "../locks.ts";
import {
  acquireInstanceLock,
  coordinatorOwner,
  releaseInstanceLock,
  renewInstanceLock,
} from "../coordinator.ts";
import {
  executeWorkflowSequentially,
  failWorkflowExecution,
  retryStage,
} from "../workflow-sequential-executor.ts";
import type { RetryResult } from "../workflow-sequential-executor.ts";

/** The instance lock is held by another coordinator (or the server is closing). */
export class CoordinatorUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoordinatorUnavailableError";
  }
}

export type WorkflowLaunchStart =
  | { status: "started" }
  | { status: "already-running" }
  | { status: "startup-failed"; error: string };

export interface WorkflowExecutionLauncherOptions {
  db: DatabaseSync;
  store: TaskStore;
  adapterFactory: () => OpenCodeAdapter;
  /** Coordinator instance-lock TTL in milliseconds. */
  lockTtlMs: number;
  ownerPrefix?: string;
  onError?: (message: string, error?: unknown) => void;
}

/**
 * Starts the existing sequential executor from the HTTP layer and owns the
 * process-level concerns around it:
 *
 * - a lazily acquired coordinator instance lock, shared by concurrent workflow
 *   executions and renewed while any execution is in flight;
 * - a single in-flight promise per execution, so repeated HTTP requests cannot
 *   start a second executor for the same record;
 * - adapter lifecycle and startup-failure persistence;
 * - graceful shutdown that aborts prompts and drains executions before the
 *   server closes the database.
 *
 * Stage ordering, task identity, recovery and terminal-state rules stay in
 * `executeWorkflowSequentially`; this class does not reimplement them.
 */
export class WorkflowExecutionLauncher {
  private readonly db: DatabaseSync;
  private readonly store: TaskStore;
  private readonly adapterFactory: () => OpenCodeAdapter;
  private readonly lockTtlMs: number;
  private readonly owner: string;
  private readonly onError: (message: string, error?: unknown) => void;

  private coordinator: CoordinatorAuthority | null = null;
  private acquiring: Promise<CoordinatorAuthority> | null = null;
  private leaseUsers = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  private closed = false;

  private readonly inFlight = new Map<string, Promise<unknown>>();
  /** One adapter per execution, so cancellation can abort the right prompt. */
  private readonly executionAdapters = new Map<string, OpenCodeAdapter>();

  constructor(options: WorkflowExecutionLauncherOptions) {
    this.db = options.db;
    this.store = options.store;
    this.adapterFactory = options.adapterFactory;
    this.lockTtlMs = options.lockTtlMs;
    this.owner = coordinatorOwner(options.ownerPrefix ?? "api-workflow");
    this.onError =
      options.onError ??
      ((message, error) => {
        if (error === undefined) console.error(`[API] ${message}`);
        else console.error(`[API] ${message}`, error);
      });
  }

  /**
   * Acquire (or join) the shared coordinator lease. Throws
   * `CoordinatorUnavailableError` when another process owns the instance lock.
   * Every successful call must be paired with `releaseCoordinator()` unless the
   * lease is handed to `start()`, which releases it when the execution settles.
   */
  async acquireCoordinator(): Promise<CoordinatorAuthority> {
    if (this.closed) {
      throw new CoordinatorUnavailableError("server is shutting down");
    }
    if (this.coordinator !== null) {
      this.leaseUsers++;
      return this.coordinator;
    }

    if (this.acquiring === null) {
      this.acquiring = this.openCoordinator();
    }
    const pending = this.acquiring;
    try {
      const authority = await pending;
      this.leaseUsers++;
      return authority;
    } catch (err) {
      if (this.acquiring === pending) this.acquiring = null;
      throw err;
    }
  }

  /** Drop one lease reference; the lock is released when the last one goes. */
  releaseCoordinator(): void {
    if (this.leaseUsers > 0) this.leaseUsers--;
    if (this.leaseUsers > 0) return;

    const authority = this.coordinator;
    this.coordinator = null;
    this.acquiring = null;
    this.stopHeartbeat();
    if (authority !== null) {
      try {
        releaseInstanceLock(this.db, authority.owner, authority.generation);
      } catch (err) {
        this.onError(`failed to release coordinator lock for ${authority.owner}`, err);
      }
    }
  }

  /**
   * Start the existing sequential executor for an execution. The caller must
   * pass a lease obtained from `acquireCoordinator()`; `start()` takes ownership
   * of that reference.
   */
  start(
    executionId: string,
    workflow: Workflow,
    authority: CoordinatorAuthority,
  ): WorkflowLaunchStart {
    if (this.inFlight.has(executionId)) {
      return { status: "already-running" };
    }

    let adapter: OpenCodeAdapter;
    try {
      adapter = this.adapterFactory();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onError(`adapter startup failed for execution ${executionId}: ${message}`, err);
      failWorkflowExecution(this.db, executionId, message, "adapter-startup-error");
      this.releaseCoordinator();
      return { status: "startup-failed", error: message };
    }

    this.executionAdapters.set(executionId, adapter);
    const promise = this.run(executionId, workflow, adapter, authority);
    this.inFlight.set(executionId, promise);
    return { status: "started" };
  }

  /**
   * Retry one failed stage of an execution that already reached a terminal
   * state, then continue from that stage. The caller must pass a lease
   * obtained from `acquireCoordinator()`; `retry()` takes ownership of that
   * reference, exactly like `start()`.
   *
   * Stage validation, lease claims, and downstream resets stay in
   * `retryStage`; this method only owns the adapter lifecycle.
   */
  async retry(
    executionId: string,
    workflow: Workflow,
    stageIndex: number,
    authority: CoordinatorAuthority,
  ): Promise<RetryResult> {
    if (this.inFlight.has(executionId)) {
      this.releaseCoordinator();
      return {
        success: false,
        started: false,
        error: `Execution ${executionId} is already running in this process`,
      };
    }

    let adapter: OpenCodeAdapter;
    try {
      adapter = this.adapterFactory();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onError(`adapter startup failed for retry of execution ${executionId}: ${message}`, err);
      failWorkflowExecution(this.db, executionId, message, "adapter-startup-error");
      this.releaseCoordinator();
      return { success: false, started: false, error: message };
    }

    this.executionAdapters.set(executionId, adapter);
    // Track the retry like a normal execution so shutdown and cancellation can
    // abort the adapter prompt while the retried stages run.
    const promise = this.runRetry(executionId, workflow, stageIndex, adapter, authority);
    this.inFlight.set(executionId, promise);
    return await promise;
  }

  /** True while this process is executing the given execution. */
  hasInFlight(executionId: string): boolean {
    return this.inFlight.has(executionId);
  }

  /** Execution IDs this process is still executing. */
  listInFlight(): string[] {
    return [...this.inFlight.keys()];
  }

  /**
   * Abort the adapter prompt for an in-flight execution and wait (bounded) for
   * the executor to settle. The caller updates the execution status first; the
   * executor's terminal-state guards keep the cancellation authoritative.
   * Returns false when this process is not executing the given execution.
   */
  async cancelExecution(executionId: string, timeoutMs = 5_000): Promise<boolean> {
    const promise = this.inFlight.get(executionId);
    if (promise === undefined) return false;

    const adapter = this.executionAdapters.get(executionId);
    const settle = (async () => {
      if (adapter !== undefined) {
        try {
          await adapter.abort(adapter.activeSessionId());
        } catch (err) {
          this.onError(`failed to abort adapter for execution ${executionId}`, err);
        }
      }
      await promise.catch(() => undefined);
    })();

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([settle, timeout]);
    if (timer !== undefined) clearTimeout(timer);

    if (this.inFlight.has(executionId)) {
      // The abort did not settle in time. The executor keeps the lock until it
      // does; never block the HTTP request indefinitely.
      this.onError(`execution ${executionId} did not settle within ${timeoutMs}ms after cancellation`);
    }
    return true;
  }

  /**
   * Abort active adapter prompts and wait for every execution to settle. The
   * database is not closed until this resolves, so shutdown cannot pull the
   * storage out from under a running stage.
   */
  async shutdown(): Promise<void> {
    this.closed = true;

    const adapters = [...this.executionAdapters.values()];
    await Promise.allSettled(
      adapters.map((adapter) => adapter.abort(adapter.activeSessionId())),
    );
    await Promise.allSettled([...this.inFlight.values()]);
    this.executionAdapters.clear();

    this.stopHeartbeat();
    const authority = this.coordinator;
    this.coordinator = null;
    this.acquiring = null;
    this.leaseUsers = 0;
    if (authority !== null) {
      try {
        releaseInstanceLock(this.db, authority.owner, authority.generation);
      } catch (err) {
        this.onError(`failed to release coordinator lock during shutdown`, err);
      }
    }
  }

  private async openCoordinator(): Promise<CoordinatorAuthority> {
    let grant;
    try {
      grant = acquireInstanceLock(this.db, this.owner, this.lockTtlMs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new CoordinatorUnavailableError(message);
    }
    const authority: CoordinatorAuthority = {
      owner: this.owner,
      generation: grant.generation,
      lockTtlMs: this.lockTtlMs,
    };
    this.coordinator = authority;
    this.startHeartbeat(authority);
    return authority;
  }

  private startHeartbeat(authority: CoordinatorAuthority): void {
    this.stopHeartbeat();
    const intervalMs = Math.max(1000, Math.floor(this.lockTtlMs / 3));
    this.heartbeat = setInterval(() => {
      if (renewInstanceLock(this.db, authority)) return;
      this.stopHeartbeat();
      this.onError(`coordinator lock lost for owner ${authority.owner}`);
    }, intervalMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== null) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private async runRetry(
    executionId: string,
    workflow: Workflow,
    stageIndex: number,
    adapter: OpenCodeAdapter,
    authority: CoordinatorAuthority,
  ): Promise<RetryResult> {
    try {
      const result = await retryStage(
        this.db,
        this.store,
        adapter,
        executionId,
        stageIndex,
        workflow,
        authority,
      );
      if (!result.success) {
        this.onError(
          `retry of stage ${stageIndex} in execution ${executionId} did not complete: ${result.error ?? "unknown error"}`,
        );
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onError(`retry of execution ${executionId} threw before persisting a failure: ${message}`, err);
      failWorkflowExecution(this.db, executionId, message, "unhandled-error");
      return { success: false, started: true, error: message };
    } finally {
      try {
        await adapter.close();
      } catch (err) {
        this.onError(`failed to close adapter for retry of execution ${executionId}`, err);
      }
      this.executionAdapters.delete(executionId);
      this.inFlight.delete(executionId);
      this.releaseCoordinator();
    }
  }

  private async run(
    executionId: string,
    workflow: Workflow,
    adapter: OpenCodeAdapter,
    authority: CoordinatorAuthority,
  ): Promise<void> {
    try {
      const result = await executeWorkflowSequentially(
        this.db,
        this.store,
        adapter,
        executionId,
        workflow,
        authority,
      );
      if (!result.success) {
        this.onError(
          `execution ${executionId} did not complete: ${result.error ?? "unknown error"}`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onError(`execution ${executionId} threw before persisting a failure: ${message}`, err);
      failWorkflowExecution(this.db, executionId, message, "unhandled-error");
    } finally {
      try {
        await adapter.close();
      } catch (err) {
        this.onError(`failed to close adapter for execution ${executionId}`, err);
      }
      this.executionAdapters.delete(executionId);
      this.inFlight.delete(executionId);
      this.releaseCoordinator();
    }
  }
}

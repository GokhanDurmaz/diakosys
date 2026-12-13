import type { DatabaseSync } from "node:sqlite";
import type { CoordinatorAuthority } from "./coordinator.ts";
import type { OpenCodeAdapter } from "./opencode.ts";
import type { WorkflowRecoveryReport } from "./workflow-sequential-executor.ts";
import { recoverWorkflowExecutions } from "./workflow-sequential-executor.ts";
import {
  acquireInstanceLock,
  releaseInstanceLock,
} from "./coordinator.ts";
import { DEFAULT_RECOVERY_CHECK_INTERVAL_MS } from "./config.ts";

/**
 * Service for automatic recovery of abandoned workflow executions.
 *
 * This service:
 * - runs after database initialization and migrations in the API server
 * - performs one recovery pass immediately, then periodic passes
 * - never overlaps passes (a slow pass cannot stack another on top)
 * - keeps running after a failed pass; an error is logged, not fatal
 * - stops cleanly by clearing its interval and refusing later passes
 * - uses the coordinator instance lock so multiple processes cannot recover
 *   the same execution concurrently; the database conditional update inside
 *   `recoverWorkflowExecutions` is the authoritative safety net
 */
export interface WorkflowRecoveryServiceOptions {
  db: DatabaseSync;
  adapterFactory: () => OpenCodeAdapter;
  /** Executor lease TTL in milliseconds (also the ownerless grace period). */
  executionLeaseTtlMs: number;
  /** Interval between periodic recovery checks (ms). */
  checkIntervalMs?: number;
  /** Callback for recovery reports. */
  onRecovery?: (report: WorkflowRecoveryReport) => void;
  /** Owner prefix for coordinator lock. */
  ownerPrefix?: string;
}

export class WorkflowRecoveryService {
  private readonly db: DatabaseSync;
  private readonly adapterFactory: () => OpenCodeAdapter;
  private readonly executionLeaseTtlMs: number;
  private readonly checkIntervalMs: number;
  private readonly onRecovery: (report: WorkflowRecoveryReport) => void;
  private readonly owner: string;

  private timerId: NodeJS.Timeout | null = null;
  private closed = false;
  private running = false;
  private passInFlight = false;

  constructor(options: WorkflowRecoveryServiceOptions) {
    const interval = options.checkIntervalMs ?? DEFAULT_RECOVERY_CHECK_INTERVAL_MS;
    if (!Number.isFinite(interval) || interval <= 0) {
      throw new Error(`checkIntervalMs must be a positive number, got ${String(options.checkIntervalMs)}`);
    }
    this.db = options.db;
    this.adapterFactory = options.adapterFactory;
    this.executionLeaseTtlMs = options.executionLeaseTtlMs;
    this.checkIntervalMs = interval;
    this.onRecovery = options.onRecovery ?? (() => { /* no-op */ });
    this.owner =
      options.ownerPrefix !== undefined
        ? `${options.ownerPrefix}_${process.pid}_${Math.random().toString(36).slice(2, 9)}`
        : `workflow-recovery_${process.pid}_${Math.random().toString(36).slice(2, 9)}`;
  }

  /** Start the recovery service. Idempotent; a stopped service stays stopped. */
  start(): void {
    if (this.closed) return;
    if (this.running) {
      console.warn("[WorkflowRecovery] Service already running");
      return;
    }

    this.running = true;
    console.log(`[WorkflowRecovery] Starting recovery service (interval: ${this.checkIntervalMs}ms)`);

    // Run immediately at startup, then on the configured interval.
    this.runRecoveryPass();

    this.timerId = setInterval(() => {
      if (!this.closed && this.running) {
        this.runRecoveryPass();
      }
    }, this.checkIntervalMs);
    this.timerId.unref();
  }

  /** Stop the recovery service and clear its interval. Idempotent. */
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.running = false;

    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }

    console.log("[WorkflowRecovery] Recovery service stopped");
  }

  /** True while a recovery pass is executing. */
  isPassInFlight(): boolean {
    return this.passInFlight;
  }

  /** Run a single recovery pass. Never throws to the timer. */
  private runRecoveryPass(): void {
    if (this.passInFlight || this.closed) return;
    this.passInFlight = true;
    try {
      const authority = this.acquireCoordinator();
      if (authority === null) {
        // Another process owns the instance lock; skip this pass.
        return;
      }

      try {
        const report = recoverWorkflowExecutions(this.db, authority, this.executionLeaseTtlMs);

        if (report.recovered > 0) {
          console.log(
            `[WorkflowRecovery] Recovered ${report.recovered} abandoned execution(s):`,
            report.recoveredExecutionIds.join(", "),
          );
          this.onRecovery(report);
        } else if (report.skipped.length > 0) {
          console.debug(
            "[WorkflowRecovery] No recoveries needed. Skipped:",
            report.skipped.map((s) => `${s.executionId} (${s.cause || "unknown"})`).join(", "),
          );
        }
      } finally {
        try {
          releaseInstanceLock(this.db, authority.owner, authority.generation);
        } catch (err) {
          console.warn("[WorkflowRecovery] Failed to release coordinator lock:", err);
        }
      }
    } catch (err) {
      // A failed pass must not disable future passes.
      console.error(
        "[WorkflowRecovery] Recovery pass failed:",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.passInFlight = false;
    }
  }

  /** Acquire coordinator lock for recovery operations. */
  private acquireCoordinator(): CoordinatorAuthority | null {
    try {
      const grant = acquireInstanceLock(this.db, this.owner, this.executionLeaseTtlMs * 2);
      return {
        owner: this.owner,
        generation: grant.generation,
        lockTtlMs: this.executionLeaseTtlMs * 2,
      };
    } catch {
      // Could not acquire lock - another process is recovering.
      return null;
    }
  }
}

import type { DatabaseSync } from "node:sqlite";
import type { CoordinatorAuthority } from "./coordinator.ts";
import type { OpenCodeAdapter } from "./opencode.ts";
import type { WorkflowRecoveryReport } from "./workflow-sequential-executor.ts";
import { recoverWorkflowExecutions } from "./workflow-sequential-executor.ts";
import {
  acquireInstanceLock,
  releaseInstanceLock,
} from "./coordinator.ts";

/**
 * Service for automatic recovery of abandoned workflow executions.
 * 
 * This service:
 * - Runs at backend startup after database initialization
 * - Runs periodically while the backend is active
 * - Detects and recovers executions with expired leases
 * - Protects active executions with valid leases
 * - Is idempotent and safe to call concurrently
 */
export interface WorkflowRecoveryServiceOptions {
  db: DatabaseSync;
  adapterFactory: () => OpenCodeAdapter;
  /** Executor lease TTL in milliseconds */
  executionLeaseTtlMs: number;
  /** Interval between periodic recovery checks (ms) */
  checkIntervalMs: number;
  /** Callback for recovery reports */
  onRecovery?: (report: WorkflowRecoveryReport) => void;
  /** Owner prefix for coordinator lock */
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

  constructor(options: WorkflowRecoveryServiceOptions) {
    this.db = options.db;
    this.adapterFactory = options.adapterFactory;
    this.executionLeaseTtlMs = options.executionLeaseTtlMs;
    this.checkIntervalMs = options.checkIntervalMs ?? 30_000; // Default 30 seconds
    this.onRecovery = options.onRecovery ?? (() => {});
    this.owner = `workflow-recovery_${process.pid}_${Math.random().toString(36).slice(2, 9)}`;
  }

  /** Start the recovery service */
  start(): void {
    if (this.running) {
      console.warn("[WorkflowRecovery] Service already running");
      return;
    }
    
    this.running = true;
    
    // Run immediately at startup
    console.log(`[WorkflowRecovery] Starting recovery service (interval: ${this.checkIntervalMs}ms)`);
    this.runRecoveryPass();
    
    // Set up periodic checks
    this.timerId = setInterval(() => {
      if (!this.closed && this.running) {
        this.runRecoveryPass();
      }
    }, this.checkIntervalMs).unref();
  }

  /** Stop the recovery service */
  stop(): void {
    this.closed = true;
    
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    
    this.running = false;
    console.log("[WorkflowRecovery] Recovery service stopped");
  }

  /** Run a single recovery pass */
  private runRecoveryPass(): void {
    try {
      // Acquire coordinator lock for this recovery pass
      const authority = this.acquireCoordinator();
      
      if (authority === null) {
        // Could not acquire lock - another process is recovering
        return;
      }
      
      try {
        // Run recovery
        const report = recoverWorkflowExecutions(this.db, authority, this.executionLeaseTtlMs);
        
        if (report.recovered > 0) {
          console.log(
            `[WorkflowRecovery] Recovered ${report.recovered} abandoned execution(s):`,
            report.skipped.length > 0 ? `Skipped: ${report.skipped.length}` : "None skipped",
          );
          
          this.onRecovery(report);
        } else if (report.skipped.length > 0) {
          // Log skipped executions for debugging
          console.debug(
            `[WorkflowRecovery] No recoveries needed. Skipped:`,
            report.skipped.map((s) => `${s.executionId} (${s.cause || "unknown"})`).join(", "),
          );
        }
      } finally {
        // Release coordinator lock
        try {
          releaseInstanceLock(this.db, authority.owner);
        } catch (err) {
          console.warn(`[WorkflowRecovery] Failed to release coordinator lock:`, err);
        }
      }
    } catch (err) {
      console.error("[WorkflowRecovery] Recovery pass failed:", err instanceof Error ? err.message : String(err));
    }
  }

  /** Acquire coordinator lock for recovery operations */
  private acquireCoordinator(): CoordinatorAuthority | null {
    try {
      const grant = acquireInstanceLock(this.db, this.owner, this.executionLeaseTtlMs * 2);
      
      return {
        owner: this.owner,
        generation: grant.generation,
        lockTtlMs: this.executionLeaseTtlMs * 2,
      };
    } catch (err) {
      // Could not acquire lock - another process is recovering
      return null;
    }
  }
}

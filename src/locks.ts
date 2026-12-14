import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import type { WriteTx } from "./tx.ts";

export interface LockGrant {
  owner: string;
  generation: number;
  expiresAt: number;
  acquiredVia: "free" | "expired-takeover" | "dead-owner-takeover" | "same-owner-renewal";
}

export type LockAcquireOutcome =
  | { status: "granted"; grant: LockGrant }
  | { status: "denied"; holder: string; holderExpiresAt: number };

/** Proof of instance-level control: the live coordinator lock (owner + generation + TTL). */
export interface CoordinatorAuthority {
  owner: string;
  generation: number;
  lockTtlMs: number;
}

export class CoordinatorDisownedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoordinatorDisownedError";
  }
}

/**
 * Conservative same-host liveness probe. `EPERM` means the process exists but
 * is owned by another user, which still counts as alive.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Legacy rows (created before owner_host/owner_pid existed) carry the owner
 * only. `coordinatorOwner()` embeds the creating pid as base36, so recover it
 * when the string has the expected `<prefix>_<pidBase36>_<random>` shape.
 * Anything else is treated as an unknown owner and governed by the lease.
 */
function legacyOwnerPid(owner: string): number | null {
  const parts = owner.split("_");
  if (parts.length < 3) return null;
  const pidPart = parts[parts.length - 2];
  const randomPart = parts[parts.length - 1];
  if (pidPart === undefined || randomPart === undefined) return null;
  if (!/^[0-9a-z]{1,7}$/.test(pidPart) || !/^[0-9a-z]{1,12}$/.test(randomPart)) return null;
  const pid = Number.parseInt(pidPart, 36);
  // 4_194_304 is the Linux pid_max ceiling; larger values cannot be a pid.
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 4_194_304) return null;
  return pid;
}

type OwnerLiveness = "alive" | "dead" | "unknown";

/** Classify the recorded owner. Only same-host owners can be probed safely. */
function ownerLiveness(row: LockRow): OwnerLiveness {
  if (row.owner === "") return "dead";
  let host = row.ownerHost;
  let pid = row.ownerPid;
  
  // If the owner string is a legacy format (pre-v8) or has an unknown pid,
  // parse it from the owner string. Legacy rows have owner_host='' and owner_pid=0.
  // But partial updates (e.g., migration artifacts) may have only one column set.
  if (host === "" || pid === 0) {
    const parsed = legacyOwnerPid(row.owner);
    if (parsed !== null) {
      pid = parsed;
      host = os.hostname();
    } else {
      // Cannot parse legacy owner string; treat as unknown and governed by lease.
      return "unknown";
    }
  }
  
  if (host === "" || pid <= 0) return "unknown";
  if (host !== os.hostname()) return "unknown";
  return isProcessAlive(pid) ? "alive" : "dead";
}

/**
 * Acquire (or takeover an expired/dead-owner) instance lock inside the
 * caller's open write transaction. Denied results leave the row untouched.
 *
 * A live same-host owner is never dispossessed, even if its lease has expired:
 * a stalled heartbeat must not create two coordinators. A dead same-host owner
 * is reclaimable immediately, without waiting for the full lease.
 */
export function acquireLockTxn(
  db: DatabaseSync,
  tx: WriteTx,
  owner: string,
  ttlMs: number,
): LockAcquireOutcome {
  const now = tx.now();
  const row = readLockRow(db);
  const holder = row?.owner ?? "";
  const holderExpiresAt = row?.expiresAt ?? 0;
  const previousGeneration = row?.generation ?? 0;

  const liveness = row === undefined ? "dead" : ownerLiveness(row);
  const expired = row === undefined || row.expiresAt <= now;
  // The same logical coordinator may re-acquire its own row after its lease
  // expired (e.g. a stalled event loop). That is a renewal, not a takeover;
  // denying it would deadlock the lock while the owner is still alive.
  const sameOwner = holder !== "" && holder === owner;

  if (!sameOwner) {
    if (liveness === "alive") {
      return { status: "denied", holder: holder || "unknown", holderExpiresAt };
    }
    if (liveness === "unknown" && !expired) {
      return { status: "denied", holder: holder || "unknown", holderExpiresAt };
    }
  }

  const expiresAt = now + ttlMs;
  // Compare-and-swap on the observed row so a concurrent writer cannot be
  // overwritten between the read and the update (the write tx already
  // serializes writers, and the CAS keeps the invariant explicit).
  const acquired = db
    .prepare(
      `UPDATE instance_locks
       SET owner = ?, generation = generation + 1, expires_at = ?,
           owner_host = ?, owner_pid = ?
       WHERE id = 1 AND owner = ? AND generation = ?`,
    )
    .run(owner, expiresAt, os.hostname(), process.pid, holder, previousGeneration);
  if (Number(acquired.changes) !== 1) {
    const current = readLockRow(db);
    // An empty owner column means the lock is free, so the holder is reported
    // as "unknown" rather than as an empty string.
    const owner = current?.owner;
    return {
      status: "denied",
      holder: owner === undefined || owner === "" ? "unknown" : owner,
      holderExpiresAt: current?.expiresAt ?? 0,
    };
  }
  const grant: LockGrant = {
    owner,
    generation: previousGeneration + 1,
    expiresAt,
    acquiredVia:
      holder === ""
        ? "free"
        : sameOwner
          ? "same-owner-renewal"
          : expired
            ? "expired-takeover"
            : "dead-owner-takeover",
  };
  return { status: "granted", grant };
}

/**
 * Coordinator guard: piggy-back a real lease renewal onto any guarded write.
 * Zero rows changed means the lock was lost (released, expired and taken
 * over, or stolen); the caller must abort the transaction.
 */
export function coordinatorGuardTxn(
  db: DatabaseSync,
  tx: WriteTx,
  owner: string,
  generation: number,
  ttlMs: number,
): void {
  const now = tx.now();
  const renewed = db
    .prepare(
      `UPDATE instance_locks
       SET expires_at = ?
       WHERE id = 1 AND owner = ? AND generation = ? AND expires_at > ?`,
    )
    .run(now + ttlMs, owner, generation, now);
  if (Number(renewed.changes) !== 1) {
    throw new CoordinatorDisownedError(
      `instance lock no longer held by '${owner}' (generation ${generation}) — transaction aborted`,
    );
  }
}

/**
 * Release the lock if it is still held by `owner` (and, when supplied,
 * `generation`); unowned, stolen, or newer-generation rows stay untouched.
 */
export function releaseLockTxn(
  db: DatabaseSync,
  tx: WriteTx,
  owner: string,
  generation?: number,
): boolean {
  const released =
    generation === undefined
      ? db
          .prepare(
            `UPDATE instance_locks
             SET owner = '', generation = generation + 1, expires_at = 0,
                 owner_host = '', owner_pid = 0
             WHERE id = 1 AND owner = ?`,
          )
          .run(owner)
      : db
          .prepare(
            `UPDATE instance_locks
             SET owner = '', generation = generation + 1, expires_at = 0,
                 owner_host = '', owner_pid = 0
             WHERE id = 1 AND owner = ? AND generation = ?`,
          )
          .run(owner, generation);
  return Number(released.changes) === 1;
}

export interface LockRow {
  owner: string;
  generation: number;
  expiresAt: number;
  ownerHost: string;
  ownerPid: number;
}

export function readLockRow(db: DatabaseSync): LockRow | undefined {
  const row = db
    .prepare(
      "SELECT owner, generation, expires_at, owner_host, owner_pid FROM instance_locks WHERE id = 1",
    )
    .get() as
    | { owner: string; generation: number; expires_at: number; owner_host: string; owner_pid: number }
    | undefined;
  if (row === undefined) return undefined;
  return {
    owner: String(row.owner),
    generation: Number(row.generation),
    expiresAt: Number(row.expires_at),
    ownerHost: String(row.owner_host ?? ""),
    ownerPid: Number(row.owner_pid ?? 0),
  };
}

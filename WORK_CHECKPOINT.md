# Work Checkpoint — Session directory isolation + abort lifecycle

**Date:** December 8, 2026 (updated; original analysis December 7)
**Status:** SEPARABILITY ANALYSIS COMPLETE — isolation is inseparable from
directory threading, so one combined commit is staged: timeout threading +
session isolation + retry support + their tests. Not committed, not pushed.
Retry API wiring (`src/server/api.ts`, `src/server/workflow-execution-launcher.ts`)
and frontend changes stay outside this commit as a separate follow-up.

## Objective
1. Restore/verify workflow stage retry (done earlier).
2. Fix the stage-0 prompt timeout root cause (done earlier: session directory
   scoping).
3. Verify session-directory isolation and the session/abort lifecycle before
   staging.

## Confirmed findings — abort / HTTP 503
- **All 10** `POST /api/session/:id/interrupt` calls in
  `~/.local/share/opencode/log/opencode.log` returned 503, and **every one**
  landed 62–94 ms after that same server run logged
  `message="shutdown started" signal=SIGTERM`. Correlation is 10/10 with a tight
  spread; the 503 is a shutdown-window response, not a "generation is running"
  signal.
- The 503s carry `http.span=0..3` ms, i.e. the server answered immediately from
  a shutdown state rather than running the interrupt handler.
- Cause of the ordering: on prompt timeout `src/runner.ts` rejects first and
  fires the abort in a **detached** async IIFE. The launcher's `finally` then
  calls `await adapter.close()` → `stop(proc)` → SIGTERM. The abort request
  therefore arrives at a server that is already tearing down.
- `stop()` (`src/opencode-server.ts`) sends SIGTERM and schedules an unref'd
  SIGKILL after `STOP_GRACE_MS = 500`; it does **not** wait for exit.
- Session `ses_db194dab9ffeapgQNd8Htkx2vt` after the 503: `time_idle = null`,
  `time_busy` set, no `session_part` rows created after the 503. The session
  never returned to idle → **the interrupt did not take effect**.
- Generation still stopped, but because the server *process* was killed, not
  because the interrupt succeeded.
- Not reproduced live: a server with no active generation exits too fast to
  observe the 503 window (ECONNRESET/ECONNREFUSED instead). Reproducing it needs
  a slow shutdown, i.e. an active model generation; the configured provider is
  unreachable (`ECONNREFUSED`), so this stays INFERRED on mechanism, CONFIRMED
  on correlation.
- Adapter session id after timeout: `activeSessionId()` returns
  `currentSessionId`, which a timeout never clears (only `close()` does). So the
  id stays valid; the abort targets the right session. The failure is timing, not
  a stale id.

## Confirmed findings — retry attempt 1
- `retryStage()` writes the history entry with `error: targetStage.error` — the
  error read **before** the retry ran — and `started_at: now` (request time).
  So the attempt-1 entry's
  `prompt timed out after 480000ms with no VERDICT line` is the **previous**
  attempt's error carried forward, not a fresh timeout.
- Attempt 1 produced no observability data at all:
  - `task_events` for `task_1796538551739_0qxp9edmz9`: nothing between
    2026-12-06T06:29:11.741Z and 2026-12-07T02:52:53.843Z.
  - `workflow_activity`: no rows in the 14:40–15:10Z window.
  - No `opencode serve` run and no `session_v2` row in that window.
  - `task.attempts = 2` = original run + attempt 2 only.
- Conclusion: attempt 1 was accepted (history written, stage rewound, retry lease
  released) but **never reached the stage task claim** — it failed or was
  interrupted inside `executeWorkflowSequentially` before any prompt. The exact
  early-return is not recoverable: no API-process log persists, and the
  early-return branches write no activity/task event. That is a real
  observability gap.
- Attempt 1 ran under a pre-fix build (the API server serving production code,
  PID 1198, started 2026-12-07 05:52 local), so its behaviour cannot be used to
  judge current code.

## Confirmed findings — session reuse leak (fixed)
- `ensureSession()` reused the current session when only the **agent** matched,
  ignoring `directory`. A prompt for a second project would run inside the first
  project's session.
- Reproduced as a failing test before the fix: two prompts with different
  `directory` produced **1** session create instead of 2.
- Fix: track `currentSessionDirectory` (resolved as `directory ??
  locationDirectory`) and require both agent and directory to match before
  reusing. `close()` clears it. v1 behaviour unchanged (no per-session location).

## Implementation (this session)
- `src/opencode.ts` — `currentSessionDirectory` tracking; `ensureSession`
  recreates the session when the project directory differs; `close()` clears it.
- `tests/opencode-v2.test.ts` — new test: session reuse never retains a
  different project directory.
- `tests/workflow-sequential-executor.test.ts` — new test: two workflows with
  different `project_directory` never share a session directory.
- `tests/workflow-activity.test.ts` (new) — 3 tests: a finished stage records its
  outcome once; a timed-out stage refuses adapter activity emitted after the
  deadline; disposing stops the flush timer from writing afterwards.
- Not changed: timeout values, retry limits, lease semantics, VERDICT validation.

## Verification results
| Check | Command | Result |
|---|---|---|
| Full suite | `npm test` | exit 0 — 669 tests, 669 pass, 0 fail |
| Targeted adapter/executor/retry/activity | `node --test` over 9 files | exit 0 — 199 pass |
| New tests only | `node --test tests/workflow-activity.test.ts tests/opencode-v2.test.ts tests/workflow-sequential-executor.test.ts` | exit 0 |
| Typecheck | `npm run typecheck` | exit 2, 30 `error TS`, all pre-existing in `tests/workflow-api-execution.test.ts`; 0 in `src/` |
| 503 ↔ shutdown correlation | log scan of all interrupt responses | 10/10 within 62–94 ms of `shutdown started` |
| Reuse leak reproduced | new v2 test before the fix | FAIL (1 create, expected 2) — then PASS after the fix |

## Remaining risks / unknowns
- The exact 503 producer inside the minified 2.4.2 binary is not identified;
  the shutdown correlation is confirmed, the mechanism is inferred.
- `adapter.close()` does not await child exit, so the server can survive up to
  ~500 ms after the execution lease is released. The abandoned generation has no
  path to mutate orchestrator state in that window (the runner already returned
  and `activityRecorder.observe()` is gated by `finished`), so the risk is
  bounded and non-mutating — INFERRED, not exercised.
- After a stage timeout the runner returns FAILED **without** recording a task
  verdict, so the task row stays `IN_PROGRESS` with a lease owner
  (`task_1796538551739_0qxp9edmz9` is still in that state). Retry resets it to
  `BACKLOG`, so retry is unaffected; a never-retried stage leaves a stale row.
  Left as-is: changing it would alter lease semantics without evidence.
- Live-model reproduction of interrupt-during-generation is still blocked
  (provider `ECONNREFUSED`).
- API server PID 1198 predates these edits; restart it to serve the verified code.
- No staging/committing has been done.

## Next action
Review the per-file diff, then stage/commit only after user approval and restart
the dev API server.

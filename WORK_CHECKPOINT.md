# Work Checkpoint — HTTP Integration of the Sequential Workflow Executor

**Date:** November 30, 2026
**Status:** IMPLEMENTATION COMPLETE, VERIFICATION COMPLETE

## Objective

Wire the existing, tested sequential workflow executor into
`POST /api/workflows/:id/execute`, expose persisted execution detail/cancel
paths, make the frontend poll and render real state, and prove the flow with
API-level integration tests.

## Completed Work

### Backend execution wiring

- `src/server/workflow-execution-launcher.ts` (new)
  - Lazily acquires the coordinator instance lock, renews it while executions
    are in flight, refcounts users, and releases it when idle.
  - Tracks one in-flight promise per execution, so repeated HTTP requests
    cannot start a second executor for the same record.
  - Calls only the existing `executeWorkflowSequentially()`.
  - On adapter startup failure, persists a failed execution through
    `failWorkflowExecution()` (which also publishes `workflow.failed`).
  - Aborts adapters and drains in-flight executions during shutdown before the
    database closes.
- `src/server/api.ts`
  - Added `ApiServerOptions` (`adapterFactory`, `lockTtlMs`) for deterministic
    tests; production still builds `LiveOpenCodeAdapter` from `resolveConfig()`.
  - `POST /api/workflows/:id/execute` now validates the workflow and agent
    assignments, creates-or-gets the active execution, starts the executor
    without blocking for the whole run, and returns 201/200 with the execution.
  - Added `GET /api/workflows/:id/executions` (newest first, all states),
    `GET /api/workflows/:id/executions/:executionId`, and
    `POST /api/workflows/:id/executions/:executionId/cancel`.
  - `onClose` drains the launcher before closing the database.
- `src/workflow.ts`
  - `createExecution()` now inserts a real pending row for every stage.
  - `createOrGetActiveExecution()` is transactional (`BEGIN IMMEDIATE`) and
    prevents duplicate active executions.
  - Execution reads include stage status, timestamps, output, error, and the
    execution-level error.
  - `cancelExecution()` updates only `status = 'running'` rows, so terminal
    states are never overwritten.
  - Removed the unused `failUnownedExecution()` helper.
- `src/workflow-sequential-executor.ts`
  - `failWorkflowExecution()` exported for the HTTP startup-safety path.
  - `getStageResults()` now delegates to the shared persisted-stage reader.

### Frontend

- `frontend/src/api/client.ts`
  - Added `api.workflowExecutions` (`list`, `get`, `start`, `cancel`).
  - Fixed the shared request helper: JSON `Content-Type` is set only when a
    body exists. Body-less POSTs previously hit Fastify's
    `FST_ERR_CTP_EMPTY_JSON_BODY` 400.
- `frontend/src/api/types.ts`
  - Added stage `output`, `startedAt`, `completedAt`, and execution `error`.
- `frontend/src/pages/Workflow.tsx`
  - Keeps one execution record per workflow and restores the latest persisted
    execution after reload.
  - Polls the real detail endpoint while running; no simulated progress, no SSE.
  - Renders persisted execution status, per-stage status, output, and errors.
  - Prevents duplicate submissions with a starting guard and persisted running
    status; cancel calls the real workflow-execution endpoint.

### Tests

- `tests/workflow-api-execution.test.ts` (new): 10 API-level tests against the
  real Fastify server with isolated SQLite files and deterministic adapters:
  1. valid start invokes the executor and persists real output
  2. stages run in order and both outputs persist
  3. stage failure is visible and later stages do not run
  4. repeated execute requests dedupe to one execution
  5. the coordinator lease is renewed while a long execution runs
  6. missing/agentless/empty workflows are rejected without creating executions
  7. adapter startup failure leaves a failed, not running, execution
  8. cancellation wins over concurrent completion
  9. cancel returns 409 for completed executions and preserves terminal state
  10. shutdown drains an in-flight execution and persists a terminal state
- `tests/workflow-db-setup.test.ts`: verifies the real migration/schema helpers
  accept parameterized inserts and reproduce the missing-`VALUES` failure mode.

## Verification (final code state)

| Check | Result | Exit |
|---|---|---|
| `npm run typecheck` | pass | 0 |
| `node --test tests/workflow-sequential-executor.test.ts` | 17/17 pass | 0 |
| `node --test tests/workflow-api-execution.test.ts` | 10/10 pass | 0 |
| `npm test` | 543/543 pass, 0 fail | 0 |
| `cd frontend && npm run build` | production build succeeded | 0 |
| `git diff --check` | clean | 0 |

## Remaining Limitations / Unverified

- Background execution is process-local. In-flight work is drained on graceful
  shutdown, but a hard crash is not automatically resumed on restart; the
  DB-backed execution/task leases and the executor's interrupted-stage recovery
  remain the safety mechanism.
- Cancellation is cooperative between stages: the current adapter prompt is not
  force-aborted by the cancel endpoint.
- API integration tests use `MockOpenCodeAdapter`; no live OpenCode server run
  was performed in this task.
- No SSE integration; the frontend uses polling as required.

## Git State

- At verification time, all work was uncommitted and unstaged; no staging,
  commit, push, reset, restore, clean, or stash had been performed.
- Pre-existing modifications and untracked files were preserved.

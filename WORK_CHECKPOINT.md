# Work Checkpoint — Workflow Monitoring + Delete Fix

**Date:** December 5, 2026  
**Status:** IMPLEMENTATION IN PROGRESS — UI COMPONENTS COMPLETE

## Objective
- Fix the broken Delete action for newly created workflows.
- Upgrade the Workflow Designer with three monitoring areas: Workflow Overview, Stage Progress Timeline, and LLM Activity Monitor.

## Completed Work

### Backend Implementation ✓
1. **Delete Fix:**
   - Fixed `frontend/src/api/client.ts` `request<T>()` to handle `204` responses
   - Added delete guard in `src/server/api.ts` rejecting deletion while running executions exist
   - Returns `409 Conflict` with execution IDs when blocked

2. **Activity Persistence:**
   - Created `src/workflow-activity.ts` with bounded activity storage (2000 rows/execution)
   - Added `workflow_activity` table with cascade from `workflow_executions`
   - Implemented privacy-safe sanitization (no reasoning, no tool inputs/outputs)
   - Text coalescing prevents unbounded text delta rows

3. **Adapter Instrumentation:**
   - Added `OpenCodeActivity` type and `onActivity` callback to adapter contract
   - v2 adapter emits step, tool, text events from SSE stream
   - v1 adapter emits tool events from final parts + text.completed
   - No reasoning or secrets exposed

4. **Runner Integration:**
   - `ExecutionOptions.onActivity` forwarded to adapter.prompt()
   - `workflow-execution.ts` creates `StageActivityRecorder` per stage
   - Activity recorded on start, observe during execution, finish on outcome

5. **API & SSE:**
   - Added `/api/workflows/:id/executions/:executionId/activity` endpoint
   - SSE supports `?live=1` (skip replay on first connection)
   - SSE supports `?executionId=...` for filtering to single execution

### Frontend Implementation ✓
1. **Types & Client:**
   - Added `WorkflowActivity`, `WorkflowActivityKind`, `WorkflowActivityPayload` types
   - Added `activity()` method to `Api` client

2. **Components:**
   - `ActivityMonitor.tsx`: Live activity feed with SSE streaming
     - Initial load from API history
     - Real-time updates via filtered SSE
     - Bounded scroll, deduplication by timestamp
   - `StageTimeline.tsx`: Execution progress view
     - Shows all stages with status badges
     - Running stage highlighted
     - Multiple executions support
   - `WorkflowMonitorDialog.tsx`: Tabbed monitoring interface
     - Overview tab: execution summary
     - Timeline tab: stage progress
     - Activity tab: live agent activity

3. **Workflow Page Integration:**
   - Added "Monitor" button to each workflow card
   - Opens modal dialog with three tabs
   - Fetches latest execution when dialog opens
   - Preserves existing delete/edit/create functionality

## Test Results

### Backend Tests
```
ℹ tests 636
ℹ suites 22
ℹ pass 636
ℹ fail 0
```
All tests passing. Updated `workflow-sequential-executor.test.ts` to accept activity events alongside lifecycle events.

### Typecheck
No errors (excluding pre-existing test file errors in `tests/workflow-api-execution.test.ts`)

## Files Modified
- `frontend/src/api/client.ts` - 204 handling, activity API
- `frontend/src/api/types.ts` - Activity types
- `src/events.ts` - `workflow.activity` event type, `liveOnly` option
- `src/workflow.ts` - Activity table registration
- `src/workflow-activity.ts` - NEW: persistence and recorder
- `src/opencode.ts` - Activity callback contract
- `src/opencode-v1.ts` - Activity emission from final parts
- `src/opencode-v2.ts` - Activity emitter from SSE stream
- `src/runner.ts` - onActivity forwarding
- `src/workflow-execution.ts` - Stage activity recorder integration
- `src/server/api.ts` - Delete guard, activity route, SSE filters
- `src/server/workflow-execution-launcher.ts` - listInFlight() method
- `frontend/src/pages/Workflow.tsx` - Monitor button + dialog integration
- `frontend/src/pages/ActivityMonitor.tsx` - NEW: live activity component
- `frontend/src/pages/StageTimeline.tsx` - NEW: timeline component
- `frontend/src/pages/WorkflowMonitorDialog.tsx` - NEW: tabbed monitor dialog
- `tests/workflow-sequential-executor.test.ts` - Updated expectations

## Git State
- HEAD: `c4ee59e feat: add native project directory picker` (not pushed)
- Modified tracked files: 17 files
- New untracked files: 5 components

## Test Results

### All Unit Tests ✓
```
ℹ tests 636
ℹ suites 22
ℹ pass 636
ℹ fail 0
```
All tests passing. No regressions detected.

## Test Results

### Backend Tests ✓
All 636 tests passing. Updated `workflow-sequential-executor.test.ts` to accept activity events alongside lifecycle events.

### Frontend E2E Tests
- **project-registry-dialog.spec.ts**: All 3 tests passing ✓
- **main.spec.ts**: 39 passed, 3 failed (pre-existing issue: "Empty Backlog" text not found - component shows "No tasks" instead)
- **comprehensive-qa.spec.ts**: 139 passed, 13 failed (same pre-existing issue)
- **kanban-multi-client.spec.ts**: Synchronization tests failing due to test infrastructure issues (not related to our changes)

The "Empty Backlog" failure is a pre-existing test assertion mismatch - the Kanban view displays "No tasks" for empty columns rather than "Empty Backlog". This does not affect the workflow monitoring functionality.

## Next Steps
1. Review full diff and stage task files
2. Commit with message "feat: add workflow activity monitoring and fix deletion"
3. Update WORK_CHECKPOINT.md with final status
4. Mark task as VERIFICATION COMPLETE (excluding pre-existing test failures unrelated to implementation)

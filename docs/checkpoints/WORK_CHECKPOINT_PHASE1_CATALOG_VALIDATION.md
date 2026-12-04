# Work Checkpoint — Phase 1 Catalog Validation Hardening

## Objective
Close the remaining catalog gaps: hidden-agent filtering, fail-closed catalog
validation, and deterministic API-level tests.

## Status
Implementation and verification complete. No Git operations performed.

## Confirmed findings
- `/api/agents` now reads through the catalog adapter factory and removes
  `hidden: true` agents via `filterVisibleAgents()`.
- Assignment validation rejects hidden agents explicitly and still rejects
  unknown IDs and incompatible modes.
- Draft create/update (`assigned-only`) validate only stages that already have
  assignments, preserving permissive drafts without a live catalog.
- Execution (`all-stages`) validates every stage before any execution record is
  created or the launcher is started.
- Catalog connection failures map to HTTP 503; unexpected catalog failures map
  to HTTP 500. Invalid/unknown/hidden assignments map to HTTP 400.
- Update validates before persistence; failed validation leaves stored data
  unchanged.
- Tests inject a separate `catalogAdapterFactory`, so catalog reads cannot
  distort execution adapter / launcher call counts.

## Verification
- `npm run typecheck` → exit 0, 0 diagnostics.
- `node --test tests/agent-catalog.test.ts` → 18/18 pass, exit 0.
- `node --test tests/workflow-api-execution.test.ts` → 20/20 pass, exit 0.
- `npm test` → 571/571 pass, 20 suites, exit 0.
- `git diff --check` → exit 0.

## Remaining / not exercised
- Live v1/v2 adapter methods are typechecked but not exercised against a real
  OpenCode server.
- Hidden filtering relies on the adapter mapping `hidden` correctly; v1 has no
  hidden metadata and maps `hidden: false`.

## Changed in this task
- `src/agent-catalog.ts`
- `src/errors.ts`
- `src/server/api.ts`
- `tests/workflow-api-execution.test.ts`
- `WORK_CHECKPOINT.md` (this file)

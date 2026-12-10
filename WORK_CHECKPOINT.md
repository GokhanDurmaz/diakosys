# Work Checkpoint — Phase 2E Executions & Agents

**Date:** December 10, 2026
**Status:** COMPLETE — both pages implemented, verified, committed and pushed.

## Objective
Replace the "Coming Soon" placeholders in `frontend/src/pages/Executions.tsx` and
`frontend/src/pages/Agents.tsx` with production-ready pages built only on existing
backend capabilities. Executions committed first, Agents second.

## Commit state
| Commit | Contents |
|---|---|
| `950490b` `feat(executions)` | Executions page + fixture seeder + fixture server + global setup + playwright config + `scripts/analytics-e2e-server.ts` port alias & shared catalog adapter |
| `7e52687` `feat(agents)` | Agents page + `frontend/e2e/agents.spec.ts` |

`origin/main` is up to date with these commits. Untracked reports/backups and
fixture databases were never staged; only the page files, their E2E specs and the
fixture harness were committed.

## Confirmed backend contracts used (no new endpoints)
- Executions: `GET /api/workflows`, `GET /api/workflows/:id/executions`,
  `POST .../cancel` (409 when not running),
  `POST .../stages/:stageIndex/retry` (429 when the 3-attempt budget is exhausted,
  400 when the stage is not failed).
- Agents: `GET /api/agents` (`filterVisibleAgents`, 503 when the catalog is
  unreachable), workflow stage `agentAssignments`, `GET /api/analytics/agents`
  (`stageCount`, `successRate`, `failedCount`, `pendingCount`, `averageDurationMs`,
  `errorDistribution`).
- Stage dispatch rule: workflow stages accept primary/all-mode agents; subagent
  mode is rejected by the backend, so the page labels it as not assignable.

## Fixture design (`.executions-e2e.db`, `scripts/seed-executions-e2e.ts`)
- Workflows: `wf_exec_e2e` (Plan → plan, Build → build) and `wf_cancel_e2e`
  (Deploy → build) so the cancel test does not change asserted counts.
- 9 executions: 2 running, 4 completed, 2 failed, 1 cancelled; one completed
  execution has no stage rows, one has a stage with no agent assignment.
- `running` rows get `executor_owner='fixture_executor'`, a 12h lease and
  `exec_gen = 1`; the UPDATE must stay after all inserts, otherwise the startup
  recovery pass fails the ownerless running executions.
- Port 3101 keeps analytics fixtures (3100) untouched, so analytics.spec.ts totals
  (6 executions, 5 tasks, 12 events in 7 days) are not disturbed.

## Verification results
| Check | Command | Result |
|---|---|---|
| Backend typecheck | `npm run typecheck` | exit 0 |
| Backend tests | `npm test` | 685 passed, 0 failed |
| Frontend typecheck | `cd frontend && npm run typecheck` | exit 0 |
| Frontend build | `cd frontend && npm run build` | exit 0 |
| Executions E2E | `npx playwright test e2e/executions.spec.ts` | 51 passed |
| Agents E2E | `npx playwright test e2e/agents.spec.ts` | 33 passed |
| Analytics + Executions + Agents | targeted run | 132 passed |
| Full E2E suite | `npx playwright test` | 287 passed, 17 failed |

## Known pre-existing failures (not caused by Phase 2E)
All 17 failures are in specs that share the mutable E2E database on port 3000:
`kanban-multi-client.spec.ts` (SSE scenarios, timing/state assertions) and the
"Empty Backlog"/empty-state assertions in `main.spec.ts` and
`comprehensive-qa.spec.ts`. Phase 2E suites use their own fixture database and
do not touch port 3000 behavior. These tests were not weakened.

## Decisions kept
- Executions data is aggregated per workflow with `Promise.allSettled`; partial
  failures are surfaced in a `executions-partial` banner.
- Summary counts are computed from the filtered rows so they describe the screen.
- Retry is shown only when the stage is failed, the execution is failed/cancelled
  and `retryAttempts < 3`; a successful retry reloads the list.
- Cancel/retry failures are shown as a per-item banner (`execution-action-error`),
  not as a global error state.
- Fixture servers share one `LiveOpenCodeAdapter` per process (`catalogAdapterFactory`)
  so concurrent catalog requests do not start competing OpenCode servers on port 4096.

## Next action
None for Phase 2E. If the shared-state E2E failures need fixing, that is a separate
task requiring isolation of the shared fixture database, not a change to Phase 2E code.

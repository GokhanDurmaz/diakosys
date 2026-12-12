# Work Checkpoint — Phase 2H drag auto-scroll, status strip, popover dismissal, persisted notification read state

**Date:** December 12, 2026
**Status:** COMPLETE — Phase 2H implemented and verified; commits pending staging.
HEAD before this phase: `b1fd453` (= `origin/main`). Phase 2G commits: `746a62d`, `e7aa48f`, `6ed0f14`, `d69ef50`, `b1fd453`.

## Objective
Phase 2H: (1) the kanban board auto-scrolls horizontally while a card is dragged
into an edge band, (2) a sticky status strip makes every column reachable without
the board's bottom scrollbar and stays in sync with board scroll, (3) the header
search/theme/notifications popovers all close on outside click and Escape, and
(4) notification read state is persisted on the event rows so a refresh or SSE
reconnect cannot resurrect a read notification.

## Confirmed findings (implementation)

### Notification read state (backend)
- `src/notifications.ts` (new): `listNotifications(db, limit, offset)` (most recent
  first by `sequence DESC`), `countUnreadNotifications`, `markAllNotificationsRead`
  (one `withWriteTx` BEGIN IMMEDIATE transaction, idempotent). `NOTIFICATION_DEFAULT_LIMIT = 20`,
  `NOTIFICATION_MAX_LIMIT = 100`.
- Migration 12 `add-notification-read-state` in `src/db.ts`: adds `read_at INTEGER`
  to `sse_events` when missing plus `idx_sse_events_read_at`. `ensureEventsTable` in
  `src/event-storage.ts` now defines `read_at` in the base schema and adds it to
  databases that predate the migration.
- Endpoints in `src/server/api.ts`: `GET /api/notifications`
  (`{items,total,unread,limit,offset}`, 400 on bad limit/offset) and
  `POST /api/notifications/mark-read` (400 on non-object body or bad `readAt`).
- Note: `withWriteTx(db, fn)` opens the transaction on the *same* connection — the
  callback receives only `tx.now()`, so statements must be prepared on `db`.

### Notification lifecycle (frontend)
- `frontend/src/api/client.ts` gained `api.notifications.list({limit,offset})` and
  `api.notifications.markRead()`; types in `frontend/src/api/types.ts`
  (`NotificationRecord`, `NotificationList`, `NotificationMarkReadResult`).
- `frontend/src/components/layout/header.tsx`: the panel loads persisted rows on
  mount, live SSE events are added only if their id is unknown, "Mark all read"
  clears the badge only after the POST succeeds and then re-reads the server count,
  and errors are surfaced in `notifications-error`.
- `frontend/src/api/live-events.ts` now connects to `/api/events?live=1` so the
  initial connection does not replay history into the panel. Consumers (header,
  ConnectionStatus, Backlog) still receive live events.

### Shared popover dismissal
- `frontend/src/components/layout/popover-registry.ts` (new): one module-level
  registry, one document `click` + `keydown` listener pair attached only while at
  least one panel is open. `useGlobalPopover(id, {open, setOpen, rootRef, triggerRef})`;
  root wraps trigger + panel; opening one panel closes the others; Escape closes the
  last opened panel and returns focus to its trigger.
- Applied to search, theme and notifications in `header.tsx` (Cmd/Ctrl+K still opens).

### Kanban status strip + drag auto-scroll (`frontend/src/pages/Backlog.tsx`)
- `AUTO_SCROLL_EDGE = 90`, `AUTO_SCROLL_MIN_SPEED = 140`, `AUTO_SCROLL_MAX_SPEED = 620` px/s,
  linear with pointer depth into the band. Driven by the existing HTML5
  `dragover` stream (no second drag system), one rAF loop, frame-time based delta,
  clamped to `[0, scrollWidth - clientWidth]`. Stops on out-of-zone pointer, `drop`,
  `dragend`, and page unmount. `data-auto-scroll="left|right"` marks the active band.
- `<nav data-testid="kanban-nav">` is `position: sticky; top: 0` and lists every
  `BOARD_STATES` status with its live count (`kanban-nav__count`).
- `focusColumn(state)` moves the board's own `scrollLeft` (or `scrollIntoView` under
  768px), so the strip and the board never hold two different scroll positions.
- `syncActiveColumn()` active rule: the strip-navigated column while it is still
  fully visible → otherwise the first fully visible column → otherwise the widest
  visible slice. Axis-aware (horizontal board vs. stacked mobile columns).
- `.kanban-board` has `overscroll-behavior-x: none` at all widths.

## Test evidence
- Backend: `node --test tests/api.test.ts tests/state.test.ts tests/persistence.test.ts` → 65 passed.
  New notification cases: unread exposure, mark-read persistence (verified with a second
  `DatabaseSync` connection), idempotent repeat, new event stays unread, SSE replay does not
  change read state, invalid pagination/body → 400.
  Migration cases updated for v12 (max version 12, `add-notification-read-state` recorded,
  `read_at` added to a pre-existing table without losing rows, `idx_sse_events_read_at` index).
- `npm run typecheck` exit 0; frontend `npx tsc --noEmit` exit 0; frontend `npm run build` exit 0.
- Playwright `e2e/backlog.spec.ts e2e/overview.spec.ts e2e/navigation.spec.ts
  e2e/kanban-sse.spec.ts e2e/completion.spec.ts --workers=2` → **213 passed, 3 runs**
  (added: strip counts, strip reaches an off-screen column, strip follows board scroll,
  no second scroll region, strip usable after page scroll, right/left band auto-scroll,
  drop re-aimed after auto-scroll, popover outside click/Escape/toggle/cross-panel,
  read-state persistence across reload, unread after mark-read, `live=1` stream).
- Playwright `e2e/analytics.spec.ts e2e/executions.spec.ts e2e/agents.spec.ts --workers=2`
  → 131 passed, 1 pre-existing flake: `analytics.spec.ts:265` "range presets and custom
  dates" (`metrics.interval` expected `hour`, got `day`) — that test's
  `waitForResponse` can catch the initial 30d request. `e2e/analytics.spec.ts --workers=1`
  → 48 passed. Not caused by Phase 2H code.
- Full backend suite `node --test tests/*.test.ts` → 700 passed, 0 failed.

## Rules to keep
- `dragCard` in `backlog.spec.ts` re-aims the drop point and hit-tests with
  `document.elementFromPoint` because Chromium's synthetic `dragover` stream lags the
  pointer by a few mouse steps; the aim also avoids the 90px band and the sticky strip.
- Fixture ports/DBs unchanged: analytics 3100, executions 3101, overview/backlog 3103,
  navigation 3104/3105/3106, completion 3107/3108/3109.
- Before a manual Playwright run: `pkill -f analytics-e2e-server`.
- Known out-of-scope failure: `e2e/kanban-multi-client.spec.ts` (shared-DB contention).
- Under `--workers=2` the backlog suite shares `.phase2f-e2e.db` across the three
  viewport projects; one transient "0 task cards" read failure was observed once and
  passed on every re-run.

## Deliberately excluded from commits
- `frontend/tsconfig.tsbuildinfo` (modified build artifact), untracked reports, backups,
  fixture `.db` files, `frontend/test-results/`, `frontend/playwright-report/`.

## Next action
Nothing outstanding for Phase 2H. If a later phase adds notification filtering or per-event
read state, extend `src/notifications.ts` and keep `read_at` authoritative; update
`frontend/src/api/task-groups.ts` and `src/state.ts` together if lifecycle states change.

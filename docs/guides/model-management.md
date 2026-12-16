# Model Management Guide

Diakosys can register OpenAI-compatible model providers, discover their models,
monitor their health, and pin individual OpenCode agents (`build`, `plan`, …)
to a specific provider/model. Assignments reach the real execution runtime:
each workflow stage that carries an assignment spawns its OpenCode session with
the assigned provider block injected per-process. The global OpenCode config
file is never modified, and other projects are unaffected.

Everything is managed in the web UI under **Agents** (two cards: *Agent model
assignments* and *Providers & models*), backed by the `/api/model-providers`,
`/api/models`, and `/api/agents/:agentId/assignment` routes.

## Registering a provider

Providers are separate entities from models. A provider is an
OpenAI-compatible endpoint plus an optional credential:

- **Local inference server (llama.cpp, Strata, vLLM, …)** — use its HTTP
  base URL, e.g. `http://localhost:8082/v1`.
- **IP-based / LAN endpoint** — plain `http://<ip>:<port>/v1` works, e.g.
  `http://100.111.93.73:8080/v1` (Tailscale or LAN range). Loopback and
  RFC 1918 / Tailscale destinations are allowed by the SSRF guard.
- **Cloud providers** — keep using the globally configured OpenCode provider
  for unassigned agents. To route an agent at a cloud model, register it as an
  OpenAI-compatible provider only if the vendor exposes such an endpoint;
  otherwise leave the agent unassigned (it uses the global default).

Blocked destinations (always refused, at save time): cloud metadata endpoints
(`169.254.169.254`, `fd00:ec2::254`, …), link-local ranges, the unspecified
address, and anything that is not `http:`/`https:`. Redirects are never
followed by probes.

### Credentials

- The API key is write-only: it is stored in the local SQLite database (the
  same trust boundary as everything else Diakosys persists), returned by no
  endpoint (`hasApiKey` boolean only), masked in the UI, and redacted from
  logs, health history, error messages, and execution records.
- Editing a provider: leaving the key field empty keeps the stored key;
  ticking *Remove the stored key* clears it.
- Deleting a provider referenced by an active assignment is refused (HTTP
  409). Clear or reassign the agent first. Execution history keeps its model
  snapshot regardless.

### Endpoint example (no real credentials)

```
Name:        lan
Display name: LAN inference server
Base URL:    http://100.111.93.73:8080/v1
API key:     (leave empty for keyless local servers, or enter the vendor key)
```

## Model discovery

*Discover models* fetches the provider's `GET /v1/models` and upserts registry
rows. Identity is stable: `(provider, provider_model_id)`. Re-discovery
refreshes metadata (display name, context window when the provider reports
one) and marks models the provider no longer lists (`disappearedAt`) without
deleting them, so historical assignments and executions keep working.

Discovery proves availability of the listing endpoint only — it never marks a
model healthy. Health comes from the checks below.

Metadata that providers do not report is stored as `null`. Nothing is
fabricated: no invented context windows, no invented capabilities, no
invented latency.

## Health states and checks

Two independent check kinds exist:

1. **Connectivity check** (provider): a bounded `GET /v1/models`-style request
   proving the endpoint answers. HTTP 200 here is *not* proof of inference.
2. **Inference check** (model): a small generation request (`max_tokens: 1`)
   proving the model can actually generate. TTFT and tokens/s are recorded
   only when the response actually streams; otherwise they stay `null`.

Deterministic states:

| State | Meaning |
|---|---|
| `healthy` | Last check succeeded |
| `degraded` | Endpoint answers but rejects credentials (HTTP 401/403) |
| `offline` | Connection refused, DNS failure, timeout, or 5xx |
| `unknown` | Never checked (or reset by enable/disable) |
| `checking` | A check is in flight |
| `disabled` | Explicitly disabled by the user |

Manual *Test connection* / *Inference check* buttons bypass backoff and
report the measured latency. Automatic monitoring runs in the background:

| Interval | Default | Env override |
|---|---|---|
| Connectivity sweep | 60 s | `DIAKOSYS_MODEL_HEALTH_INTERVAL_MS` |
| Inference probes | 300 s | `DIAKOSYS_MODEL_PROBE_INTERVAL_MS` |

- Failures back off exponentially (×2, capped at ×16 of the interval);
  success resets the backoff and recovers the entity to `healthy`.
- Checks for the same provider/model never overlap; the scheduler uses
  unref'd timers, stops cleanly on shutdown, and never blocks API requests
  or executions.
- Health history is bounded to the 100 most recent entries per entity.
- Monitoring is disabled in tests via `modelHealth: { disabled: true }`; the
  E2E fixture uses short deterministic intervals instead of waiting minutes.

Operational note: probes are deliberately tiny and rate-limited so they do
not consume meaningful tokens or overload local inference servers. Running
executions are never interrupted by monitoring.

## Agent model assignments

Each assignable agent (visible catalog agents only — hidden/internal agents
are never offered) can be pinned to one registered model:

- Unassigned agents keep the existing behaviour: the globally configured
  default model.
- The assignment is persisted (`agent_model_assignments`) and survives
  restarts.
- At execution time the stage's agent assignment resolves to a provider +
  endpoint; the provider block is injected into the spawned OpenCode process
  via its per-process configuration (`OPENCODE_CONFIG_CONTENT` overrides).
  The global config file is never written.
- Assignments are isolated per agent; there is no cross-agent leakage.
- Running executions are unaffected by later assignment changes: the adapter
  pool and the stage's recorded snapshot are fixed at stage start.

### Offline and disabled behaviour (explicit, no silent fallback)

- **Assigned model disabled** → the stage fails explicitly with
  `AssignedModelUnavailableError` ("…is disabled — assign another model or
  re-enable it (no automatic fallback)"). No other model is substituted.
- **Assigned model offline** → the execution still attempts the assigned
  model and records the explicit failure; it does not silently switch.
- **Assigned model disappeared from discovery** → still assignable and still
  used (identity is stable); the UI flags it.

### Execution identity

Every stage snapshots the provider/model identity it actually ran with
(`execution_stages.model_snapshot`: provider name, provider model id,
registry ids). Execution history and the UI therefore preserve the true
model even after a provider is deleted or a model is disabled.

## Workflow execution integration

Agent model assignments drive workflow execution end-to-end:

- **Single source of truth.** The Agents screen owns provider/model
  assignments. The Workflow Designer assigns agents to stages only — it has
  no model selector and no override. The stage editor shows the selected
  agent's resolved assignment read-only (agent name, provider, model,
  source "Agent model assignment", availability status) from
  `GET /api/agents/assignments`, refreshed when the editor opens.
- **Resolution at the stage boundary.** Each assigned agent resolves through
  the Model Management registry when its stage starts; the existing
  `ModelRoutedAdapter` is reused (no parallel routing). Unassigned agents
  keep the existing default-orchestrator behaviour.
- **Snapshot semantics.** The stage snapshot records the provider/model
  actually used. A running stage keeps the configuration it started with;
  later stages use the assignments applicable at their start. Assignment
  changes therefore take effect at the next stage start or retry, never
  mid-stage.
- **Explicit failures.** A disabled assigned provider or model fails the
  stage with `AssignedModelUnavailableError` and sends no provider request —
  there is no silent fallback to the default model or another assignment.
- **Credentials.** API keys stay in the registry (SQLite); they never appear
  in workflow definitions, API responses, execution history, logs, or
  frontend state.

### Multi-agent stage limitation

Workflow stages currently execute with their first assigned agent only
(`agentAssignments[0]`); the stage editor writes exactly one agent. This
limitation is unchanged by the integration — each additional assigned agent
is preserved in the definition but not executed.

## Migrations

Schema head is v15:

- v13: `model_providers` + `models` (unique `(provider_id, provider_model_id)`,
  FKs, indexes).
- v14: `agent_model_assignments` + `model_health_history` (bounded retention).
- v15: `execution_stages ADD COLUMN model_snapshot TEXT` (idempotent `ALTER`,
  also ensured for fresh databases).

All migrations are additive and non-destructive. Rollback is not required by
any step: dropping the new tables/columns is safe (they are referenced only by
the new code paths), and older code ignores the added column.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Provider shows `degraded` | The endpoint answers but the credential is wrong — re-enter the key (Edit → API key). |
| Provider shows `offline` | Wrong port/host, server down, or firewall. `Test connection` prints the redacted error. |
| Save refused with "blocked destination" | The URL points at a metadata/link-local range or uses a non-HTTP scheme. Use a LAN/loopback/HTTPS endpoint. |
| Delete refused (409) | An agent still points at this provider. Clear or reassign it first. |
| Execution fails with "no automatic fallback" | The assigned model is disabled. Re-enable it or assign another model. |
| Model listed but `unknown` | No check has run yet — use *Inference check* or wait for the probe interval. |
| Assignment has no effect | Verify the workflow stage actually assigns the agent you pinned; only stages whose first assignment matches the pinned agent use it. |

## E2E setup and execution

The Playwright suite `frontend/e2e/model-management.spec.ts` runs the real
frontend against a dedicated fixture backend
(`scripts/model-management-e2e-server.ts`, port 3115) whose execution adapters
call a deterministic local OpenAI-compatible provider (port 3116, plus a
401 endpoint on 3117 and a dead port on 3118). It covers provider CRUD,
connectivity vs inference checks, recovery, discovery, assignment persistence,
a real execution reaching the fake provider with the exact model id, explicit
no-fallback failures, SSRF refusal, and credential redaction.

```bash
cd frontend
pkill -f model-management-e2e-server || true   # force a fresh fixture database
npm run test -- model-management.spec.ts       # or the full suite: npm run test
```

Backend-side, `tests/model-live-routing.test.ts` additionally exercises a
real `opencode serve` (v2.4.2) against the same kind of fake provider and is
skipped automatically when the `opencode` binary is absent.
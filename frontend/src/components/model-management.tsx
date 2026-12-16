/**
 * Model management: per-agent model assignments plus the provider/model
 * registry with manual health checks. All data comes from the model registry
 * API; this component never sees credentials (the API exposes only
 * `hasApiKey`), and every action state is exposed through data-testids for
 * the Playwright scenarios.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Loader2,
  PlugZap,
  Plus,
  RefreshCw,
  Search as SearchIcon,
  Trash2,
  X,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import type {
  Agent,
  HealthStatus,
  ModelAssignment,
  ModelProvider,
  RegisteredModel,
} from '../api/types';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { displayText } from '../utils/display';

/** Background refresh cadence; the server-side monitor updates between these. */
const REFRESH_MS = 30_000;

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' | 'info';

const STATUS_VARIANT: Record<HealthStatus, BadgeVariant> = {
  healthy: 'success',
  degraded: 'warning',
  offline: 'destructive',
  unknown: 'secondary',
  checking: 'info',
  disabled: 'outline',
};

function HealthBadge({ status, testid }: { status: HealthStatus; testid?: string }) {
  return (
    <Badge variant={STATUS_VARIANT[status]} data-testid={testid} role="status">
      {status}
    </Badge>
  );
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function timeLabel(value: number | null): string {
  if (value === null) return 'never';
  return new Date(value).toLocaleTimeString();
}

interface ProviderFormState {
  open: boolean;
  editingId: string | null;
  name: string;
  displayName: string;
  baseUrl: string;
  apiKey: string;
  removeKey: boolean;
  error: string | null;
  saving: boolean;
}

const CLOSED_FORM: ProviderFormState = {
  open: false,
  editingId: null,
  name: '',
  displayName: '',
  baseUrl: '',
  apiKey: '',
  removeKey: false,
  error: null,
  saving: false,
};

export function ModelManagementSection({ agents }: { agents: Agent[] }) {
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [models, setModels] = useState<RegisteredModel[]>([]);
  const [assignments, setAssignments] = useState<ModelAssignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [form, setForm] = useState<ProviderFormState>(CLOSED_FORM);
  /** Draft selections for the assignment table, keyed by agent id. */
  const [drafts, setDrafts] = useState<Record<string, { providerId: string; modelId: string }>>({});

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const [providerList, modelList, assignmentList] = await Promise.all([
        api.models.providers.list(),
        api.models.list(),
        api.models.assignments.list(),
      ]);
      setProviders(providerList);
      setModels(modelList);
      setAssignments(assignmentList);
      setListError(null);
    } catch (err) {
      setListError(errorMessage(err, 'The model registry could not be loaded'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(true), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const withBusy = async (key: string, action: () => Promise<void>) => {
    setBusy((current) => ({ ...current, [key]: true }));
    try {
      await action();
    } finally {
      setBusy((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  };

  const runProviderAction = (
    key: string,
    label: string,
    action: () => Promise<string>,
  ): Promise<void> =>
    withBusy(key, async () => {
      try {
        setNotice(await action());
      } catch (err) {
        setNotice(`${label}: ${errorMessage(err, 'the request failed')}`);
      }
      await load(true);
    });

  const assignmentByAgent = new Map(assignments.map((assignment) => [assignment.agentId, assignment]));

  const saveProvider = async () => {
    setForm((current) => ({ ...current, error: null, saving: true }));
    try {
      if (form.editingId === null) {
        await api.models.providers.create({
          name: form.name.trim(),
          displayName: form.displayName.trim() === '' ? undefined : form.displayName.trim(),
          baseUrl: form.baseUrl.trim(),
          apiKey: form.apiKey.trim() === '' ? undefined : form.apiKey.trim(),
        });
        setNotice(`Provider "${form.name.trim()}" registered.`);
      } else {
        const patch: Parameters<typeof api.models.providers.update>[1] = {
          displayName: form.displayName.trim() === '' ? null : form.displayName.trim(),
          baseUrl: form.baseUrl.trim(),
        };
        if (form.removeKey) {
          patch.apiKey = null;
        } else if (form.apiKey.trim() !== '') {
          patch.apiKey = form.apiKey.trim();
        }
        await api.models.providers.update(form.editingId, patch);
        setNotice('Provider updated.');
      }
      setForm(CLOSED_FORM);
      await load(true);
    } catch (err) {
      setForm((current) => ({ ...current, error: errorMessage(err, 'Saving failed'), saving: false }));
    }
  };

  return (
    <section className="space-y-6" aria-label="Model management">
      {notice !== null && (
        <div
          className="rounded-lg border bg-muted/50 p-3 text-sm flex items-start justify-between gap-3"
          data-testid="model-notice"
          role="status"
        >
          <span>{notice}</span>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Dismiss notice"
            onClick={() => setNotice(null)}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}

      {/* ------------------------------------------------------- assignments */}
      <Card data-testid="model-assignments-card">
        <CardHeader>
          <CardTitle>Agent model assignments</CardTitle>
          <CardDescription>
            Assign a registered model per agent. Unassigned agents run on the globally
            configured default model. A disabled assigned model fails the stage explicitly —
            there is no silent fallback.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="model-loading" role="status">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading model registry…
            </div>
          ) : agents.length === 0 ? (
            <div className="text-sm text-muted-foreground" data-testid="model-assignments-empty">
              No assignable agents are available from the catalog right now.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="assignment-table">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">Agent</th>
                    <th className="py-2 pr-4 font-medium">Assigned model</th>
                    <th className="py-2 pr-4 font-medium">Health</th>
                    <th className="py-2 font-medium">Change assignment</th>
                  </tr>
                </thead>
                <tbody>
                  {agents.map((agent) => {
                    const assignment = assignmentByAgent.get(agent.id);
                    const draft = drafts[agent.id] ?? { providerId: '', modelId: '' };
                    const providerOptions = providers.filter((p) => p.enabled || draft.providerId === p.id);
                    const modelOptions = models.filter((m) => m.providerId === draft.providerId);
                    return (
                      <tr key={agent.id} data-testid="assignment-row" data-assignment-agent-id={agent.id} className="border-b last:border-0">
                        <td className="py-2 pr-4">
                          <div className="font-medium">{agent.name}</div>
                          <div className="text-xs text-muted-foreground">{agent.id}</div>
                        </td>
                        <td className="py-2 pr-4" data-testid={`assignment-model-${agent.id}`}>
                          {assignment === undefined ? (
                            <span className="text-muted-foreground">Default (global config)</span>
                          ) : (
                            <div>
                              <div className="font-mono text-xs">
                                {assignment.providerName}/{assignment.providerModelId}
                              </div>
                              {assignment.modelDisappearedAt !== null && (
                                <div className="text-xs text-destructive">no longer listed by the provider</div>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-2 pr-4">
                          {assignment === undefined ? (
                            <Badge variant="outline">default</Badge>
                          ) : (
                            <HealthBadge status={assignment.modelStatus} testid={`assignment-status-${agent.id}`} />
                          )}
                        </td>
                        <td className="py-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <select
                              value={draft.providerId}
                              aria-label={`Provider for ${agent.name}`}
                              data-testid={`assignment-provider-${agent.id}`}
                              className="rounded-md border bg-background px-2 py-1 text-xs"
                              onChange={(event) =>
                                setDrafts((current) => ({
                                  ...current,
                                  [agent.id]: { providerId: event.target.value, modelId: '' },
                                }))
                              }
                            >
                              <option value="">Provider…</option>
                              {providerOptions.map((provider) => (
                                <option key={provider.id} value={provider.id}>
                                  {provider.name}
                                </option>
                              ))}
                            </select>
                            <select
                              value={draft.modelId}
                              aria-label={`Model for ${agent.name}`}
                              data-testid={`assignment-model-select-${agent.id}`}
                              className="rounded-md border bg-background px-2 py-1 text-xs"
                              onChange={(event) =>
                                setDrafts((current) => ({
                                  ...current,
                                  [agent.id]: { ...current[agent.id], modelId: event.target.value },
                                }))
                              }
                            >
                              <option value="">Model…</option>
                              {modelOptions.map((model) => (
                                <option key={model.id} value={model.id}>
                                  {model.providerModelId}
                                  {model.enabled ? '' : ' (disabled)'}
                                </option>
                              ))}
                            </select>
                            <Button
                              size="sm"
                              variant="outline"
                              data-testid={`assign-btn-${agent.id}`}
                              disabled={draft.providerId === '' || draft.modelId === '' || busy[`assign:${agent.id}`] === true}
                              onClick={() =>
                                void withBusy(`assign:${agent.id}`, async () => {
                                  try {
                                    await api.models.assignments.set(agent.id, draft.providerId, draft.modelId);
                                    const chosen = models.find((model) => model.id === draft.modelId);
                                    const providerName = providers.find((p) => p.id === draft.providerId)?.name ?? 'provider';
                                    setNotice(`Agent "${agent.name}" now runs on ${providerName}/${chosen?.providerModelId ?? draft.modelId}.`);
                                    setDrafts((current) => ({ ...current, [agent.id]: { providerId: '', modelId: '' } }));
                                    await load(true);
                                  } catch (err) {
                                    setNotice(`Assign failed: ${errorMessage(err, 'the request failed')}`);
                                  }
                                })
                              }
                            >
                              {busy[`assign:${agent.id}`] === true ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                              Assign
                            </Button>
                            {assignment !== undefined && (
                              <Button
                                size="sm"
                                variant="ghost"
                                data-testid={`clear-btn-${agent.id}`}
                                disabled={busy[`clear:${agent.id}`] === true}
                                onClick={() =>
                                  void withBusy(`clear:${agent.id}`, async () => {
                                    try {
                                      await api.models.assignments.clear(agent.id);
                                      setNotice(`Agent "${agent.name}" falls back to the default model.`);
                                      await load(true);
                                    } catch (err) {
                                      setNotice(`Clear failed: ${errorMessage(err, 'the request failed')}`);
                                    }
                                  })
                                }
                              >
                                Clear
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* -------------------------------------------------- provider registry */}
      <Card data-testid="model-registry-card">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>Providers &amp; models</CardTitle>
              <CardDescription>
                OpenAI-compatible endpoints. Connectivity checks prove the endpoint answers;
                inference checks prove the model can actually generate.
              </CardDescription>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" aria-label="Refresh model registry" onClick={() => void load()}>
                <RefreshCw className="h-4 w-4" />
              </Button>
              <Button
                size="sm"
                data-testid="add-provider-btn"
                onClick={() => setForm({ ...CLOSED_FORM, open: true })}
              >
                <Plus className="h-4 w-4" />
                Add provider
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {listError !== null && (
            <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive" data-testid="model-list-error" role="alert">
              {listError}
            </div>
          )}
          {!loading && providers.length === 0 && (
            <div className="rounded-lg border bg-muted/50 p-6 text-center text-sm text-muted-foreground" data-testid="provider-empty">
              No providers registered yet. Add an OpenAI-compatible endpoint to assign per-agent models.
            </div>
          )}
          {providers.map((provider) => {
            const providerModels = models.filter((model) => model.providerId === provider.id);
            const key = provider.id;
            return (
              <div
                key={provider.id}
                className="rounded-lg border p-4 space-y-3"
                data-testid="provider-card"
                data-provider-id={provider.id}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{provider.displayName ?? provider.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">{provider.name}</span>
                  <HealthBadge status={provider.status} testid={`provider-status-${provider.id}`} />
                  <Badge variant={provider.hasApiKey ? 'info' : 'secondary'} data-testid={`provider-key-${provider.id}`}>
                    {provider.hasApiKey ? 'key stored' : 'no key'}
                  </Badge>
                  {!provider.enabled && <Badge variant="outline">disabled</Badge>}
                  <span className="text-xs text-muted-foreground" data-testid={`provider-meta-${provider.id}`}>
                    {provider.modelCount ?? 0} model(s) · {provider.assignmentCount ?? 0} assignment(s) · checked {timeLabel(provider.lastCheckedAt)}
                    {provider.latencyMs !== null ? ` · ${Math.round(provider.latencyMs)} ms` : ''}
                  </span>
                </div>
                <div className="font-mono text-xs text-muted-foreground break-all">{provider.baseUrl}</div>
                {provider.lastError !== null && (
                  <div className="text-xs text-destructive" data-testid={`provider-error-${provider.id}`}>
                    {provider.lastError}
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`provider-check-${provider.id}`}
                    disabled={busy[`check:${key}`] === true}
                    onClick={() =>
                      void runProviderAction(`check:${key}`, 'Connectivity check', async () => {
                        const outcome = await api.models.providers.check(provider.id);
                        return `Connectivity ${outcome.status}${outcome.latencyMs !== null ? ` (${Math.round(outcome.latencyMs)} ms)` : ''}${outcome.error ? ` — ${outcome.error}` : ''}`;
                      })
                    }
                  >
                    {busy[`check:${key}`] === true ? <Loader2 className="h-3 w-3 animate-spin" /> : <PlugZap className="h-3 w-3" />}
                    Test connection
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`provider-discover-${provider.id}`}
                    disabled={busy[`discover:${key}`] === true}
                    onClick={() =>
                      void runProviderAction(`discover:${key}`, 'Discovery', async () => {
                        const result = await api.models.providers.discover(provider.id);
                        return `Discovered ${result.discovered} model(s); ${result.disappeared.length} no longer listed.`;
                      })
                    }
                  >
                    {busy[`discover:${key}`] === true ? <Loader2 className="h-3 w-3 animate-spin" /> : <SearchIcon className="h-3 w-3" />}
                    Discover models
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`provider-toggle-${provider.id}`}
                    disabled={busy[`toggle:${key}`] === true}
                    onClick={() =>
                      void runProviderAction(`toggle:${key}`, 'Toggle provider', async () => {
                        await api.models.providers.update(provider.id, { enabled: !provider.enabled });
                        return `Provider "${provider.name}" ${provider.enabled ? 'disabled' : 'enabled'}.`;
                      })
                    }
                  >
                    {provider.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`provider-edit-${provider.id}`}
                    onClick={() =>
                      setForm({
                        open: true,
                        editingId: provider.id,
                        name: provider.name,
                        displayName: provider.displayName ?? '',
                        baseUrl: provider.baseUrl,
                        apiKey: '',
                        removeKey: false,
                        error: null,
                        saving: false,
                      })
                    }
                  >
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    data-testid={`provider-delete-${provider.id}`}
                    disabled={busy[`delete:${key}`] === true}
                    onClick={() =>
                      void runProviderAction(`delete:${key}`, 'Delete', async () => {
                        if (!window.confirm(`Delete provider "${provider.name}" and its discovered models?`)) {
                          return 'Deletion cancelled.';
                        }
                        await api.models.providers.remove(provider.id);
                        return `Provider "${provider.name}" deleted. Execution history keeps its model snapshots.`;
                      })
                    }
                  >
                    <Trash2 className="h-3 w-3" />
                    Delete
                  </Button>
                </div>

                {providerModels.length > 0 ? (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm" data-testid={`model-table-${provider.id}`}>
                      <thead>
                        <tr className="border-b text-left text-xs text-muted-foreground">
                          <th className="py-1.5 pr-3 font-medium">Model</th>
                          <th className="py-1.5 pr-3 font-medium">Status</th>
                          <th className="py-1.5 pr-3 font-medium">Latency</th>
                          <th className="py-1.5 pr-3 font-medium">TTFT</th>
                          <th className="py-1.5 pr-3 font-medium">Tokens/s</th>
                          <th className="py-1.5 pr-3 font-medium">Checked</th>
                          <th className="py-1.5 font-medium">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {providerModels.map((model) => (
                          <tr key={model.id} data-testid="model-row" data-model-id={model.id} data-provider-model-id={model.providerModelId} className="border-b last:border-0">
                            <td className="py-1.5 pr-3">
                              <div className="font-mono text-xs">{model.providerModelId}</div>
                              <div className="text-xs text-muted-foreground">
                                {displayText(model.displayName, '')}
                                {model.contextWindow !== null ? ` · ctx ${model.contextWindow.toLocaleString()}` : ''}
                                {model.disappearedAt !== null ? ' · not listed anymore' : ''}
                              </div>
                            </td>
                            <td className="py-1.5 pr-3">
                              <HealthBadge status={model.status} testid={`model-status-${model.id}`} />
                            </td>
                            <td className="py-1.5 pr-3 text-xs" data-testid={`model-latency-${model.id}`}>
                              {model.latencyMs === null ? '—' : `${Math.round(model.latencyMs)} ms`}
                            </td>
                            <td className="py-1.5 pr-3 text-xs">
                              {model.ttftMs === null ? '—' : `${Math.round(model.ttftMs)} ms`}
                            </td>
                            <td className="py-1.5 pr-3 text-xs">
                              {model.tokensPerSec === null ? '—' : model.tokensPerSec.toFixed(1)}
                            </td>
                            <td className="py-1.5 pr-3 text-xs text-muted-foreground">{timeLabel(model.lastCheckedAt)}</td>
                            <td className="py-1.5">
                              <div className="flex gap-1">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  data-testid={`model-check-${model.id}`}
                                  disabled={busy[`modelcheck:${model.id}`] === true}
                                  onClick={() =>
                                    void runProviderAction(`modelcheck:${model.id}`, 'Inference check', async () => {
                                      const outcome = await api.models.check(model.id);
                                      return `Inference ${outcome.status} for ${provider.name}/${model.providerModelId}${outcome.error ? ` — ${outcome.error}` : ''}`;
                                    })
                                  }
                                >
                                  {busy[`modelcheck:${model.id}`] === true ? <Loader2 className="h-3 w-3 animate-spin" /> : <PlugZap className="h-3 w-3" />}
                                  Inference check
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  data-testid={`model-toggle-${model.id}`}
                                  disabled={busy[`modeltoggle:${model.id}`] === true}
                                  onClick={() =>
                                    void runProviderAction(`modeltoggle:${model.id}`, 'Toggle model', async () => {
                                      await api.models.setEnabled(model.id, !model.enabled);
                                      return `Model "${model.providerModelId}" ${model.enabled ? 'disabled' : 'enabled'}.`;
                                    })
                                  }
                                >
                                  {model.enabled ? 'Disable' : 'Enable'}
                                </Button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="text-xs text-muted-foreground" data-testid={`model-table-empty-${provider.id}`}>
                    No models discovered yet — run “Discover models”.
                  </div>
                )}
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* ------------------------------------------------------ provider form */}
      <Dialog open={form.open} onOpenChange={(open) => !open && setForm(CLOSED_FORM)}>
        <DialogContent data-testid="provider-dialog">
          <DialogHeader>
            <DialogTitle>{form.editingId === null ? 'Add provider' : 'Edit provider'}</DialogTitle>
            <DialogDescription>
              The credential is stored on the server and only reaches spawned runtimes
              through their per-process configuration. It is never returned by the API.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <label className="block">
              <span className="text-muted-foreground">Name (lowercase id used as provider prefix)</span>
              <input
                data-testid="provider-name-input"
                value={form.name}
                disabled={form.editingId !== null}
                onChange={(event) => setForm((c) => ({ ...c, name: event.target.value }))}
                placeholder="lan"
                className="mt-1 w-full rounded-md border bg-background px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-muted-foreground">Display name (optional)</span>
              <input
                data-testid="provider-displayname-input"
                value={form.displayName}
                onChange={(event) => setForm((c) => ({ ...c, displayName: event.target.value }))}
                placeholder="LAN inference server"
                className="mt-1 w-full rounded-md border bg-background px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-muted-foreground">Base URL</span>
              <input
                data-testid="provider-baseurl-input"
                value={form.baseUrl}
                onChange={(event) => setForm((c) => ({ ...c, baseUrl: event.target.value }))}
                placeholder="http://100.111.93.73:8080/v1"
                className="mt-1 w-full rounded-md border bg-background px-3 py-2 font-mono text-xs"
              />
            </label>
            <label className="block">
              <span className="text-muted-foreground">
                {form.editingId === null ? 'API key (optional)' : 'API key (leave empty to keep the stored key)'}
              </span>
              <input
                type="password"
                autoComplete="off"
                data-testid="provider-apikey-input"
                value={form.apiKey}
                onChange={(event) => setForm((c) => ({ ...c, apiKey: event.target.value }))}
                className="mt-1 w-full rounded-md border bg-background px-3 py-2"
              />
            </label>
            {form.editingId !== null && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="provider-remove-key"
                  checked={form.removeKey}
                  onChange={(event) => setForm((c) => ({ ...c, removeKey: event.target.checked }))}
                />
                Remove the stored key
              </label>
            )}
            {form.error !== null && (
              <div className="text-sm text-destructive" data-testid="provider-form-error" role="alert">
                {form.error}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setForm(CLOSED_FORM)} disabled={form.saving}>
              Cancel
            </Button>
            <Button data-testid="provider-save-btn" onClick={() => void saveProvider()} disabled={form.saving}>
              {form.saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** Small helper shared with the Agents page error rendering. */
export function RegistryError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 flex items-center justify-between gap-4" role="alert" data-testid="model-section-error">
      <div className="flex items-center gap-2 text-sm text-destructive">
        <AlertCircle className="h-4 w-4" />
        <span>{message}</span>
      </div>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

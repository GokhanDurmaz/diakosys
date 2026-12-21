/**
 * Settings → Execution & Runtime.
 *
 * A real form over the application configuration file
 * (`~/.config/diakosys/config.json`), served by GET/PUT /api/settings/config:
 *
 *  - Model defaults (endpoint, provider, model, model name, agent) and the
 *    execution policy (startup timeout, task lease, recovery, retry policy,
 *    discovery limits) are read, validated, saved and cleared here.
 *  - Precedence is environment > saved file > documented default. A saved
 *    value is therefore only used when no environment variable overrides it;
 *    an empty input means "not saved" and shows the documented fallback.
 *  - Dirty tracking drives the unsaved indicator, the Save/Discard buttons and
 *    the browser beforeunload guard; navigating away asks for confirmation
 *    (handled by the Settings layout).
 *  - Client validation mirrors the server rules for speed; the server stays
 *    the truth and its messages are surfaced verbatim.
 *  - Import replaces the known settings from a JSON file (behind a
 *    confirmation); unknown keys in the stored file survive because the
 *    server merges. Export downloads the saved view.
 *  - The form is grouped so common settings are scannable and discovery
 *    limits live in a collapsed Advanced disclosure.
 *
 * Changes take effect when the orchestrator next resolves its configuration —
 * the section says so instead of pretending the running process reloads.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Download, Upload } from 'lucide-react';
import { api, ApiError } from '../../api/client';
import type { SettingsConfigPayload, SettingsConfigResponse, SettingsConfigValues } from '../../api/types';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card, CardContent } from '../../components/ui/card';
import {
  SettingsErrorBanner,
  SettingsField,
  SettingsLoading,
  SettingsNotice,
  SettingsSectionHeader,
} from '../../components/settings/settings-ui';
import { SETTINGS_SECTIONS, useUnsavedChanges } from './SettingsLayout';

/** Mirrors the server bounds so the form fails before a round-trip. */
const MAX_MS = 86_400_000;
const MAX_COUNT = 1_000;
const MAX_ATTEMPTS = 100;

/** Flat string form state; '' means "not saved" (the value will be cleared). */
type FormState = Record<string, string>;

const STRING_FIELDS = ['endpoint', 'provider', 'modelId', 'modelName', 'agent'] as const;
const INT_FIELDS = [
  'startupTimeoutMs',
  'taskLeaseTtlMs',
  'recoveryCheckIntervalMs',
  'discoveryMaxProposals',
  'discoveryMaxAreas',
] as const;

function formFromConfig(config: SettingsConfigValues): FormState {
  const form: FormState = {};
  for (const field of STRING_FIELDS) form[field] = config[field] ?? '';
  for (const field of INT_FIELDS) {
    const value = config[field];
    form[field] = value === null ? '' : String(value);
  }
  form.retryMaxAttempts = config.retry?.maxAttempts === null || config.retry === null ? '' : String(config.retry.maxAttempts);
  form.retryBaseMs = config.retry?.baseMs === null || config.retry === null ? '' : String(config.retry.baseMs);
  form.retryMaxMs = config.retry?.maxMs === null || config.retry === null ? '' : String(config.retry.maxMs);
  form.recoverOnStart = config.recoverOnStart === null ? '' : String(config.recoverOnStart);
  return form;
}

type FieldErrors = Record<string, string>;

function validatePositiveInt(raw: string, max: number, label: string): string | null {
  if (raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    return `${label} must be a whole number between 1 and ${max}`;
  }
  return null;
}

/** Client mirror of the server rules; the server remains the truth. */
function validateForm(form: FormState): FieldErrors {
  const errors: FieldErrors = {};

  const endpoint = form.endpoint.trim();
  if (endpoint !== '') {
    try {
      const url = new URL(endpoint);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        errors.endpoint = 'Endpoint must be an http(s) URL';
      }
    } catch {
      errors.endpoint = 'Endpoint must be an http(s) URL';
    }
  }

  for (const field of INT_FIELDS) {
    const max = field.startsWith('discovery') ? MAX_COUNT : MAX_MS;
    const error = validatePositiveInt(form[field], max, field);
    if (error !== null) errors[field] = error;
  }

  const attempts = form.retryMaxAttempts.trim();
  const base = form.retryBaseMs.trim();
  const max = form.retryMaxMs.trim();
  const anyRetry = attempts !== '' || base !== '' || max !== '';
  if (anyRetry) {
    if (attempts === '' || base === '' || max === '') {
      errors.retry = 'Retry policy needs max attempts, base delay and maximum delay — or leave all three empty';
    } else {
      const attemptError = validatePositiveInt(attempts, MAX_ATTEMPTS, 'Retry max attempts');
      const baseError = validatePositiveInt(base, MAX_MS, 'Retry base delay');
      const maxError = validatePositiveInt(max, MAX_MS, 'Retry maximum delay');
      if (attemptError !== null) errors.retryMaxAttempts = attemptError;
      if (baseError !== null) errors.retryBaseMs = baseError;
      if (maxError !== null) errors.retryMaxMs = maxError;
      if (
        errors.retryMaxAttempts === undefined &&
        errors.retryBaseMs === undefined &&
        errors.retryMaxMs === undefined &&
        Number(max) < Number(base)
      ) {
        errors.retry = 'Retry maximum delay must be greater than or equal to the base delay';
      }
    }
  }

  return errors;
}

function buildPayload(form: FormState): SettingsConfigPayload {
  const payload: SettingsConfigPayload = {};
  const nullable = (value: string): string | null => (value.trim() === '' ? null : value.trim());

  for (const field of STRING_FIELDS) {
    // endpoint/provider/modelId accept null (clear); the others too.
    (payload as Record<string, unknown>)[field] = nullable(form[field]);
  }
  for (const field of INT_FIELDS) {
    const raw = form[field].trim();
    (payload as Record<string, unknown>)[field] = raw === '' ? null : Number(raw);
  }

  const attempts = form.retryMaxAttempts.trim();
  const base = form.retryBaseMs.trim();
  const max = form.retryMaxMs.trim();
  payload.retry =
    attempts === '' && base === '' && max === ''
      ? null
      : { maxAttempts: Number(attempts), baseMs: Number(base), maxMs: Number(max) };

  payload.recoverOnStart =
    form.recoverOnStart === '' ? null : form.recoverOnStart === 'true';
  return payload;
}

export function ExecutionSection() {
  const { setDirty } = useUnsavedChanges();
  // The section header states the navigation label once, from the shared
  // section registry, so header and nav can never drift apart.
  const section = SETTINGS_SECTIONS.find((entry) => entry.id === 'execution-runtime');
  const [data, setData] = useState<SettingsConfigResponse | null>(null);
  const [form, setForm] = useState<FormState>({});
  const [initialForm, setInitialForm] = useState<FormState>({});
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);

  const isDirty = JSON.stringify(form) !== JSON.stringify(initialForm);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await api.settings.config.get();
      setData(response);
      const next = formFromConfig(response.config);
      setForm(next);
      setInitialForm(next);
      setLoadError(null);
    } catch (err) {
      setData(null);
      setLoadError(err instanceof ApiError ? err.message : 'The configuration could not be loaded');
    } finally {
      setLoading(false);
      setHasLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Report dirty state to the layout (unsaved indicator + navigation guard).
  useEffect(() => {
    setDirty(isDirty);
  }, [isDirty, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);

  // The browser-level guard: a reload or close with unsaved edits asks first.
  useEffect(() => {
    if (!isDirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  const updateField = (field: string, value: string) => {
    setForm((current) => ({ ...current, [field]: value }));
    setFieldErrors((current) => {
      if (!(field in current)) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
    // Editing a field resolves the stale "fix the fields" banner; a new save
    // attempt re-validates everything anyway.
    setSaveError(null);
    setNotice(null);
  };

  const discard = () => {
    setForm(initialForm);
    setFieldErrors({});
    setSaveError(null);
    setImportError(null);
    setNotice('Changes discarded.');
  };

  const save = async () => {
    const errors = validateForm(form);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setSaveError('Fix the highlighted fields before saving.');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const response = await api.settings.config.update(buildPayload(form));
      setData(response);
      const next = formFromConfig(response.config);
      setForm(next);
      setInitialForm(next);
      setNotice('Configuration saved.');
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : 'The configuration could not be saved');
    } finally {
      setSaving(false);
    }
  };

  /** Import: parse a JSON file, confirm, then replace the known settings. */
  const importConfig = async (file: File) => {
    setImportError(null);
    setNotice(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setImportError('The selected file is not valid JSON.');
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      setImportError('The selected file must contain a JSON object of settings.');
      return;
    }
    const source = parsed as Record<string, unknown>;
    const payload: SettingsConfigPayload = {};
    for (const field of [...STRING_FIELDS, ...INT_FIELDS]) {
      if (source[field] !== undefined) {
        (payload as Record<string, unknown>)[field] = source[field];
      }
    }
    if (source.retry !== undefined) {
      const retry = source.retry as Record<string, unknown> | null;
      if (retry === null) {
        payload.retry = null;
      } else if (typeof retry === 'object') {
        payload.retry = {
          maxAttempts: Number(retry.maxAttempts),
          baseMs: Number(retry.baseMs),
          maxMs: Number(retry.maxMs),
        };
      }
    }
    if (source.recoverOnStart !== undefined) {
      payload.recoverOnStart = typeof source.recoverOnStart === 'boolean' ? source.recoverOnStart : null;
    }
    if (Object.keys(payload).length === 0) {
      setImportError('The file contains none of the known settings fields.');
      return;
    }
    const confirmed = window.confirm(
      'Importing replaces the listed settings in the configuration file. Other settings in the file are preserved. Continue?',
    );
    if (!confirmed) return;
    setSaving(true);
    try {
      const response = await api.settings.config.update(payload);
      setData(response);
      const next = formFromConfig(response.config);
      setForm(next);
      setInitialForm(next);
      setNotice('Configuration imported.');
    } catch (err) {
      setImportError(err instanceof ApiError ? err.message : 'The import failed');
    } finally {
      setSaving(false);
    }
  };

  /** Export: download the saved configuration view as JSON. */
  const exportConfig = () => {
    if (data === null) return;
    const blob = new Blob([JSON.stringify(data.config, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'diakosys-config.json';
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const initialLoading = loading && !hasLoaded;
  const hasFieldError = (field: string) => fieldErrors[field] !== undefined;

  /**
   * The fallback shown for a field. Environment variables take precedence
   * over the saved file, so a saved value only applies when no environment
   * variable overrides it.
   */
  const hintFor = (field: string): string => {
    if (form[field] !== undefined && form[field].trim() !== '') {
      return 'Saved in the file — an environment variable overrides it';
    }
    if (field.startsWith('retry')) {
      const key = field === 'retryMaxAttempts' ? 'maxAttempts' : field === 'retryBaseMs' ? 'baseMs' : 'maxMs';
      const fallback = data?.defaults.retry?.[key];
      return fallback === undefined || fallback === null
        ? 'Not saved — empty clears the stored value'
        : `Not saved — environment or default: ${String(fallback)}`;
    }
    const fallback = data?.defaults[field as keyof SettingsConfigValues];
    if (fallback === null || fallback === undefined || typeof fallback === 'object') {
      return 'Not saved — empty clears the stored value';
    }
    return `Not saved — environment or default: ${String(fallback)}`;
  };

  return (
    <div className="space-y-6">
      {section !== undefined && (
        <SettingsSectionHeader
          icon={section.icon}
          title={section.label}
          description={section.description}
        />
      )}
      {/* The card carries no duplicated section title — the header above is
          the section's one heading; the card holds the configuration form. */}
      <Card data-testid="settings-execution">
        <CardContent className="space-y-6">
          {initialLoading && (
            <SettingsLoading testid="settings-execution-loading">Loading the configuration…</SettingsLoading>
          )}

          {loadError !== null && (
            <SettingsErrorBanner
              testid="settings-execution-load-error"
              message={loadError}
              onRetry={() => void load()}
            />
          )}

          {data !== null && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/50 px-4 py-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium">Configuration file</div>
                  <code className="block truncate text-xs text-muted-foreground" data-testid="settings-config-path">
                    {data.configFile}
                  </code>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Global to this instance — read by the CLI, API recovery and launcher. Precedence
                    is environment variable, then this file, then the built-in default. No
                    credentials are stored here.
                  </p>
                </div>
                <Badge variant={data.exists ? 'success' : 'secondary'} data-testid="settings-config-exists">
                  {data.exists ? 'Saved' : 'Not created yet'}
                </Badge>
              </div>

              <section aria-labelledby="settings-model-defaults-heading" className="space-y-4">
                <div>
                  <h3 id="settings-model-defaults-heading" className="text-sm font-semibold">Model defaults</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Fallback endpoint, provider, model and agent used when a workflow stage&rsquo;s
                    agent has no assignment in{' '}
                    <Link
                      to="/settings/providers"
                      className="font-medium text-primary underline-offset-4 hover:underline"
                    >
                      Agent &amp; Model Providers
                    </Link>
                    , and by the CLI. Leaving a field empty clears it from the file.
                  </p>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <SettingsField
                    label="Endpoint"
                    testid="settings-endpoint-input"
                    value={form.endpoint ?? ''}
                    onChange={(value) => updateField('endpoint', value)}
                    hint={hintFor('endpoint')}
                    error={hasFieldError('endpoint') ? fieldErrors.endpoint : undefined}
                  />
                  <SettingsField
                    label="Provider"
                    testid="settings-provider-input"
                    value={form.provider ?? ''}
                    onChange={(value) => updateField('provider', value)}
                    hint={hintFor('provider')}
                  />
                  <SettingsField
                    label="Model ID"
                    testid="settings-modelid-input"
                    value={form.modelId ?? ''}
                    onChange={(value) => updateField('modelId', value)}
                    hint={hintFor('modelId')}
                  />
                  <SettingsField
                    label="Model name"
                    testid="settings-modelname-input"
                    value={form.modelName ?? ''}
                    onChange={(value) => updateField('modelName', value)}
                    hint={hintFor('modelName')}
                  />
                  <SettingsField
                    label="Agent"
                    testid="settings-agent-input"
                    value={form.agent ?? ''}
                    onChange={(value) => updateField('agent', value)}
                    hint={hintFor('agent')}
                  />
                </div>
              </section>

              <section aria-labelledby="settings-runtime-policy-heading" className="space-y-4">
                <div>
                  <h3 id="settings-runtime-policy-heading" className="text-sm font-semibold">Runtime policy</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Startup readiness timeout, task lease lifetime and the background recovery pass
                    that reconciles interrupted work.
                  </p>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <SettingsField
                    label="Startup timeout (ms)"
                    testid="settings-startup-input"
                    value={form.startupTimeoutMs ?? ''}
                    onChange={(value) => updateField('startupTimeoutMs', value)}
                    hint={hintFor('startupTimeoutMs')}
                    error={hasFieldError('startupTimeoutMs') ? fieldErrors.startupTimeoutMs : undefined}
                    numeric
                  />
                  <SettingsField
                    label="Task lease TTL (ms)"
                    testid="settings-lease-input"
                    value={form.taskLeaseTtlMs ?? ''}
                    onChange={(value) => updateField('taskLeaseTtlMs', value)}
                    hint={hintFor('taskLeaseTtlMs')}
                    error={hasFieldError('taskLeaseTtlMs') ? fieldErrors.taskLeaseTtlMs : undefined}
                    numeric
                  />
                  <SettingsField
                    label="Recovery check interval (ms)"
                    testid="settings-recovery-interval-input"
                    value={form.recoveryCheckIntervalMs ?? ''}
                    onChange={(value) => updateField('recoveryCheckIntervalMs', value)}
                    hint={hintFor('recoveryCheckIntervalMs')}
                    error={hasFieldError('recoveryCheckIntervalMs') ? fieldErrors.recoveryCheckIntervalMs : undefined}
                    numeric
                  />
                  <label className="block">
                    <span className="text-sm font-medium">Recover interrupted work on start</span>
                    <select
                      data-testid="settings-recover-onstart-select"
                      value={form.recoverOnStart ?? ''}
                      onChange={(event) => updateField('recoverOnStart', event.target.value)}
                      className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                    >
                      <option value="">
                        Follow the default ({String(data.defaults.recoverOnStart)})
                      </option>
                      <option value="true">Enabled</option>
                      <option value="false">Disabled</option>
                    </select>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      Runs recovery and retry passes when the orchestrator starts.
                    </span>
                  </label>
                </div>
              </section>

              <section aria-labelledby="settings-retry-policy-heading" className="space-y-4">
                <div>
                  <h3 id="settings-retry-policy-heading" className="text-sm font-semibold">Retry policy</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Backoff schedule for failed tasks. Set all three values or leave all three
                    empty; the maximum delay must be at least the base delay.
                  </p>
                </div>
                <fieldset className="rounded-lg border p-4">
                  <legend className="sr-only">Retry policy values</legend>
                  <div className="grid gap-4 sm:grid-cols-3">
                    <SettingsField
                      label="Max attempts"
                      testid="settings-retry-attempts-input"
                      value={form.retryMaxAttempts ?? ''}
                      onChange={(value) => updateField('retryMaxAttempts', value)}
                      hint={hintFor('retryMaxAttempts')}
                      error={hasFieldError('retryMaxAttempts') ? fieldErrors.retryMaxAttempts : undefined}
                      numeric
                    />
                    <SettingsField
                      label="Base delay (ms)"
                      testid="settings-retry-base-input"
                      value={form.retryBaseMs ?? ''}
                      onChange={(value) => updateField('retryBaseMs', value)}
                      hint={hintFor('retryBaseMs')}
                      error={hasFieldError('retryBaseMs') ? fieldErrors.retryBaseMs : undefined}
                      numeric
                    />
                    <SettingsField
                      label="Maximum delay (ms)"
                      testid="settings-retry-max-input"
                      value={form.retryMaxMs ?? ''}
                      onChange={(value) => updateField('retryMaxMs', value)}
                      hint={hintFor('retryMaxMs')}
                      error={hasFieldError('retryMaxMs') ? fieldErrors.retryMaxMs : undefined}
                      numeric
                    />
                  </div>
                  {fieldErrors.retry !== undefined && (
                    <p className="mt-2 text-xs text-destructive" data-testid="settings-retry-error" role="alert">
                      {fieldErrors.retry}
                    </p>
                  )}
                </fieldset>
              </section>

              <details
                className="rounded-lg border p-4"
                data-testid="settings-advanced"
              >
                <summary className="cursor-pointer text-sm font-semibold">
                  Advanced — discovery limits
                </summary>
                <p className="mt-2 text-xs text-muted-foreground">
                  Bounds for discovery runs (how many proposals and areas a run may produce).
                  Usually left at the documented defaults.
                </p>
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <SettingsField
                    label="Discovery max proposals"
                    testid="settings-discovery-proposals-input"
                    value={form.discoveryMaxProposals ?? ''}
                    onChange={(value) => updateField('discoveryMaxProposals', value)}
                    hint={hintFor('discoveryMaxProposals')}
                    error={hasFieldError('discoveryMaxProposals') ? fieldErrors.discoveryMaxProposals : undefined}
                    numeric
                  />
                  <SettingsField
                    label="Discovery max areas"
                    testid="settings-discovery-areas-input"
                    value={form.discoveryMaxAreas ?? ''}
                    onChange={(value) => updateField('discoveryMaxAreas', value)}
                    hint={hintFor('discoveryMaxAreas')}
                    error={hasFieldError('discoveryMaxAreas') ? fieldErrors.discoveryMaxAreas : undefined}
                    numeric
                  />
                </div>
              </details>

              {saveError !== null && (
                <SettingsErrorBanner testid="settings-save-error" message={saveError} />
              )}
              {importError !== null && (
                <SettingsErrorBanner testid="settings-import-error" message={importError} />
              )}
              {notice !== null && (
                <SettingsNotice testid="settings-notice">{notice}</SettingsNotice>
              )}

              <div className="flex flex-wrap items-center gap-3 border-t pt-4">
                <Button data-testid="settings-save-btn" onClick={() => void save()} disabled={!isDirty || saving}>
                  {saving ? 'Saving…' : 'Save configuration'}
                </Button>
                <Button variant="outline" data-testid="settings-discard-btn" onClick={discard} disabled={!isDirty || saving}>
                  Discard
                </Button>
                <div className="ml-auto flex items-center gap-2">
                  <Button
                    variant="outline"
                    data-testid="settings-import-btn"
                    onClick={() => importInputRef.current?.click()}
                    disabled={saving}
                  >
                    <Upload className="mr-2 h-4 w-4" />
                    Import
                  </Button>
                  <input
                    ref={importInputRef}
                    type="file"
                    accept="application/json,.json"
                    data-testid="settings-import-input"
                    className="hidden"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file !== undefined) void importConfig(file);
                      event.target.value = '';
                    }}
                  />
                  <Button variant="outline" data-testid="settings-export-btn" onClick={exportConfig} disabled={saving}>
                    <Download className="mr-2 h-4 w-4" />
                    Export
                  </Button>
                </div>
              </div>

              <p className="text-xs text-muted-foreground">
                Changes apply when the orchestrator next resolves its configuration. Environment
                variables override saved values; fields left empty fall back to the environment or
                the documented default. The configuration file never stores credentials — provider
                keys live in the model registry, encrypted.
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}



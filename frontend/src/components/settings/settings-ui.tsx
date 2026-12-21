/**
 * Shared building blocks for the Settings sections.
 *
 * The five Settings sections were implemented independently and drifted in
 * hierarchy, loading indicators, banners, scope notes, empty states, form
 * fields and destructive confirmation. Every section renders through these
 * primitives so the configuration center reads as one product:
 *
 *  - `SettingsSectionHeader`  — the section-level h2 (nav label + description)
 *  - `SettingsScopeNotes`     — the muted definition list stating scope/impact
 *  - `SettingsLoading`        — the single Loader2-based loading row
 *  - `SettingsErrorBanner`    — destructive banner with optional Retry
 *  - `SettingsNotice`         — emerald status notice
 *  - `SettingsField`          — labelled input with hint / error / trailing slot
 *  - `SettingsReadOnlyBadge`  — the read-only indication for fact displays
 *  - `SettingsEmptyState`     — boxed empty state
 *  - `SettingsConfirmStrip`   — inline destructive confirmation (no native dialog)
 *
 * Deliberate differences stay local: the Execution config-file bar shows live
 * file state, and the import/navigation guards use native confirmations
 * because they replace stored data or discard edits rather than delete a row.
 */

import { type ChangeEvent, type ReactNode } from 'react';
import { AlertCircle, Loader2, type LucideIcon } from 'lucide-react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../../theme/hooks';

/** Section-level header: the navigation label as an h2 plus its description. */
export function SettingsSectionHeader({
  icon: Icon,
  title,
  description,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
}) {
  return (
    <div className="flex items-start gap-3">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/60 text-foreground">
        <Icon className="h-4 w-4" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
        <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}

export interface SettingsScopeNote {
  label: string;
  content: ReactNode;
}

/** The muted scope/source notes every editable section states up front. */
export function SettingsScopeNotes({
  testid,
  notes,
}: {
  testid: string;
  notes: SettingsScopeNote[];
}) {
  return (
    <dl
      className="space-y-2 rounded-lg bg-muted/50 px-4 py-3 text-xs text-muted-foreground"
      data-testid={testid}
    >
      {notes.map((note) => (
        <div key={note.label} className="flex gap-2">
          <dt className="shrink-0 font-medium text-foreground">{note.label}</dt>
          <dd>{note.content}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The one loading indicator: a spinner row with a status role. */
export function SettingsLoading({ testid, children }: { testid: string; children: ReactNode }) {
  return (
    <div
      className="flex items-center gap-2 text-sm text-muted-foreground"
      data-testid={testid}
      role="status"
    >
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      {children}
    </div>
  );
}

/**
 * The destructive banner. `onRetry` renders the outline Retry button every
 * error banner that can recover carries, so recovery is always one click
 * from the message itself.
 */
export function SettingsErrorBanner({
  testid,
  message,
  onRetry,
}: {
  testid: string;
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      className="flex items-center justify-between gap-3 rounded-lg border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive"
      data-testid={testid}
      role="alert"
    >
      <span className="flex items-center gap-2">
        <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{message}</span>
      </span>
      {onRetry !== undefined && (
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** The success notice: one emerald status style for every section. */
export function SettingsNotice({ testid, children }: { testid: string; children: ReactNode }) {
  return (
    <div
      className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm"
      data-testid={testid}
      role="status"
    >
      {children}
    </div>
  );
}

/** Read-only facts are labelled as such — no control implies an edit path. */
export function SettingsReadOnlyBadge({ testid }: { testid?: string }) {
  return (
    <Badge variant="secondary" data-testid={testid}>
      Read-only
    </Badge>
  );
}

/** The boxed empty state used wherever a list can be empty. */
export function SettingsEmptyState({ testid, children }: { testid: string; children: ReactNode }) {
  return (
    <div
      className="rounded-lg border bg-muted/50 p-6 text-center text-sm text-muted-foreground"
      data-testid={testid}
    >
      {children}
    </div>
  );
}

export interface SettingsFieldProps {
  label: string;
  testid: string;
  value: string;
  /** Omitted for read-only fields (e.g. picker-filled path inputs). */
  onChange?: (value: string) => void;
  hint?: string;
  error?: string;
  numeric?: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  placeholder?: string;
  type?: 'text' | 'password';
  autoComplete?: string;
  /** Monospace presentation for paths, ids and URLs. */
  mono?: boolean;
  /** A control rendered next to the input (e.g. the folder Browse button). */
  trailing?: ReactNode;
}

/**
 * The labelled form field. The error element keeps the `${testid}-error`
 * contract the E2E suites assert, and the hint/error live inside the label so
 * the label's accessible name carries the field's full state.
 */
export function SettingsField({
  label,
  testid,
  value,
  onChange,
  hint,
  error,
  numeric,
  readOnly,
  disabled,
  placeholder,
  type = 'text',
  autoComplete,
  mono,
  trailing,
}: SettingsFieldProps) {
  const inputClassName = cn(
    'rounded-md border bg-background px-3 py-2',
    mono ? 'font-mono text-xs' : 'text-sm',
  );
  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (onChange !== undefined) onChange(event.target.value);
  };
  return (
    <label className="block">
      <span className="text-sm font-medium">{label}</span>
      {trailing !== undefined ? (
        <div className="mt-1 flex gap-2">
          <input
            data-testid={testid}
            type={type}
            inputMode={numeric ? 'numeric' : undefined}
            value={value}
            onChange={handleChange}
            placeholder={placeholder}
            readOnly={readOnly}
            disabled={disabled}
            autoComplete={autoComplete}
            aria-invalid={error !== undefined}
            className={cn(inputClassName, 'min-w-0 flex-1')}
          />
          {trailing}
        </div>
      ) : (
        <input
          data-testid={testid}
          type={type}
          inputMode={numeric ? 'numeric' : undefined}
          value={value}
          onChange={handleChange}
          placeholder={placeholder}
          readOnly={readOnly}
          disabled={disabled}
          autoComplete={autoComplete}
          aria-invalid={error !== undefined}
          className={cn(inputClassName, 'mt-1 w-full')}
        />
      )}
      {hint !== undefined && <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>}
      {error !== undefined && (
        <span className="mt-1 block text-xs text-destructive" data-testid={`${testid}-error`} role="alert">
          {error}
        </span>
      )}
    </label>
  );
}

export interface SettingsConfirmStripProps {
  testid: string;
  cancelTestid: string;
  confirmTestid: string;
  ariaLabel: string;
  message: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Inline destructive confirmation. Destructive actions confirm in place with
 * a visible Cancel/Delete pair instead of a native dialog, so the question
 * and the consequence stay on screen together.
 */
export function SettingsConfirmStrip({
  testid,
  cancelTestid,
  confirmTestid,
  ariaLabel,
  message,
  confirmLabel,
  busy,
  onConfirm,
  onCancel,
}: SettingsConfirmStripProps) {
  return (
    <div
      className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2"
      data-testid={testid}
      role="alertdialog"
      aria-label={ariaLabel}
    >
      <span className="text-sm">{message}</span>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" onClick={onCancel} disabled={busy} data-testid={cancelTestid}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          size="sm"
          onClick={onConfirm}
          disabled={busy}
          data-testid={confirmTestid}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
/**
 * SSE and JSON payloads cross the API boundary as `unknown`. This helper turns
 * such a value into readable text without ever producing the
 * `[object Object]` that `String()` on an object gives.
 */

/** The value as text, or `fallback` when it is not a primitive. */
export function textOr(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return String(value);
  return fallback;
}

/**
 * `value` when it is a non-empty string, otherwise `fallback`.
 *
 * `||` would express the same thing, but it hides legitimate values in other
 * contexts. Naming the rule makes the "empty means missing" behaviour of the
 * UI placeholders explicit.
 */
export function displayText(value: string | null | undefined, fallback: string): string {
  return value?.length ? value : fallback;
}

/**
 * `value` when it is a non-empty string, otherwise `undefined`.
 * Used where an empty string means "not set" rather than a real value.
 */
export function nonEmpty(value: string | null | undefined): string | undefined {
  return value?.length ? value : undefined;
}

/**
 * Human-readable creation date in the viewer's local timezone.
 *
 * The timestamp is the workflow's own persisted `createdAt` — never an execution
 * or modification time. A missing, empty, or unparseable value degrades to an
 * em dash instead of fabricating a date or rendering "Invalid Date", so the row
 * never implies a timestamp that was never persisted.
 */
export function formatCreationDate(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

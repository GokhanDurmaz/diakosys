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

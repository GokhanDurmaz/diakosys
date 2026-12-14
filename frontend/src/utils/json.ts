/**
 * Runtime narrowing helpers for JSON that crosses a network, SSE or storage
 * boundary. Values arrive as `unknown`; these guards turn a successful shape
 * check into a precise type instead of asserting the shape blindly.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

export function readNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

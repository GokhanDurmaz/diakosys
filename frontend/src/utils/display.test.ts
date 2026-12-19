import { describe, it, expect } from 'vitest';
import { formatCreationDate } from './display';

/**
 * Unit tests for the workflow creation-date formatter: local-timezone
 * formatting and graceful handling of missing/invalid timestamps (the listing
 * must never fabricate or substitute a timestamp).
 */
describe('formatCreationDate', () => {
  it('formats a valid numeric timestamp in the local timezone', () => {
    const ts = Date.UTC(2026, 0, 15, 12, 30, 0);
    const formatted = formatCreationDate(ts);
    // Local-timezone rendering: exactly what the local clock shows for ts.
    expect(formatted).toBe(new Date(ts).toLocaleString());
    expect(formatted).not.toContain('Invalid');
    expect(formatted).toContain(String(new Date(ts).getFullYear()));
  });

  it('formats an ISO string timestamp the same way', () => {
    const iso = '2026-01-15T12:30:00.000Z';
    expect(formatCreationDate(iso)).toBe(new Date(iso).toLocaleString());
  });

  it('degrades missing timestamps to an em dash without fabricating a date', () => {
    expect(formatCreationDate(null)).toBe('—');
    expect(formatCreationDate(undefined)).toBe('—');
    expect(formatCreationDate('')).toBe('—');
  });

  it('degrades unparseable timestamps to an em dash', () => {
    expect(formatCreationDate('not-a-date')).toBe('—');
    expect(formatCreationDate(Number.NaN)).toBe('—');
    expect(formatCreationDate('2026-13-45')).toBe('—');
  });
});
/**
 * Presentation helpers: relative timestamps, truncation, compact counters and
 * the scan ETA readout.
 */

import {
  compactNumber,
  estimateRemaining,
  formatRelative,
  truncate,
} from '../src/format';

describe('truncate', () => {
  it('leaves short strings alone', () => {
    expect(truncate('abc', 10)).toBe('abc');
    expect(truncate('', 10)).toBe('');
  });

  it('cuts to exactly n characters including the ellipsis', () => {
    expect(truncate('abcdefghij', 5)).toBe('abcd…');
    expect(truncate('abcdefghij', 5)).toHaveLength(5);
  });

  it('survives a degenerate limit', () => {
    expect(truncate('abc', 1)).toBe('…');
  });
});

describe('formatRelative', () => {
  const now = Date.parse('2026-06-01T12:00:00.000Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it('buckets seconds, minutes, hours and days', () => {
    expect(formatRelative(ago(5 * 1000), now)).toBe('just now');
    expect(formatRelative(ago(59 * 1000), now)).toBe('just now');
    expect(formatRelative(ago(60 * 1000), now)).toBe('1m ago');
    expect(formatRelative(ago(59 * 60 * 1000), now)).toBe('59m ago');
    expect(formatRelative(ago(60 * 60 * 1000), now)).toBe('1h ago');
    expect(formatRelative(ago(23 * 60 * 60 * 1000), now)).toBe('23h ago');
    expect(formatRelative(ago(48 * 60 * 60 * 1000), now)).toBe('2d ago');
    expect(formatRelative(ago(40 * 24 * 60 * 60 * 1000), now)).toMatch(/\d/);
  });

  it('returns empty strings for missing or invalid timestamps', () => {
    expect(formatRelative(null, now)).toBe('');
    expect(formatRelative(undefined, now)).toBe('');
    expect(formatRelative('not a date', now)).toBe('');
  });

  it('does not produce negative ages from clock skew', () => {
    expect(formatRelative(ago(-60_000), now)).toBe('just now');
  });
});

describe('compactNumber', () => {
  it('keeps small numbers exact and shortens big ones', () => {
    expect(compactNumber(0)).toBe('0');
    expect(compactNumber(999)).toBe('999');
    expect(compactNumber(1500)).toBe('1.5k');
    expect(compactNumber(12_500)).toBe('13k');
    expect(compactNumber(2_400_000)).toBe('2.4M');
  });
});

describe('estimateRemaining', () => {
  it('is blank before the first result and after the last', () => {
    expect(estimateRemaining(0, 100, 10_000)).toBe('');
    expect(estimateRemaining(100, 100, 10_000)).toBe('');
    expect(estimateRemaining(5, 0, 10_000)).toBe('');
  });

  it('formats seconds, minutes and hours', () => {
    // 10 done in 10s -> 1s each -> 90s left.
    expect(estimateRemaining(10, 100, 10_000)).toBe('~90s left');
    expect(estimateRemaining(10, 100, 60_000)).toBe('~9m left');
    expect(estimateRemaining(10, 100, 3_600_000)).toBe('~9h 0m left');
  });
});

/**
 * Node has full ICU; Chrome has no Macedonian data. The fallback must say
 * what a complete Intl would say.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelative,
  formatTtl,
} from '../../src/client/lib/format';
import {
  mkDateTime,
  mkNumber,
  mkRelative,
  mkUnit,
  type TimeUnit,
} from '../../src/client/lib/formatMk';

const UNITS: TimeUnit[] = ['second', 'minute', 'hour', 'day'];
const VALUES = [0, 1, 2, 5, 11, 21, 100, 101, 1500];
const DATES = [new Date(2026, 4, 1, 9, 30), new Date(2026, 11, 24, 22, 43)].concat(
  Array.from({ length: 12 }, (_, month) => new Date(2026, month, 3, 0, 7)),
);

describe('Macedonian without the browser’s Intl data', () => {
  afterEach(() => vi.restoreAllMocks());

  it('matches full ICU for numbers, percentages and units', () => {
    for (const value of [0, 999, 1000, 1234.5, 10000, 1234567.89]) {
      expect(mkNumber(value)).toBe(new Intl.NumberFormat('mk').format(value));
    }
    for (const value of [0, 0.45, 1]) {
      const options = { style: 'percent', maximumFractionDigits: 0 } as const;
      expect(mkNumber(value, options)).toBe(new Intl.NumberFormat('mk', options).format(value));
    }
    for (const unit of UNITS) {
      for (const unitDisplay of ['narrow', 'long'] as const) {
        const intl = new Intl.NumberFormat('mk', { style: 'unit', unit, unitDisplay });
        for (const value of VALUES) {
          expect(mkUnit(value, unit, unitDisplay)).toBe(intl.format(value));
        }
      }
    }
  });

  it('matches full ICU for dates and relative times', () => {
    const date = new Intl.DateTimeFormat('mk', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    for (const value of DATES) expect(mkDateTime(value.getTime())).toBe(date.format(value));
    const relative = new Intl.RelativeTimeFormat('mk', { numeric: 'auto' });
    for (const unit of UNITS) {
      for (const value of VALUES.flatMap((n) => [n, -n]).concat(3, -3)) {
        expect(mkRelative(value, unit)).toBe(relative.format(value, unit));
      }
    }
  });

  it('is used when the browser lacks the data', () => {
    for (const format of [Intl.NumberFormat, Intl.DateTimeFormat, Intl.RelativeTimeFormat]) {
      vi.spyOn(format, 'supportedLocalesOf').mockReturnValue([]);
    }
    const now = new Date(2026, 11, 23, 22, 0).getTime();
    expect(formatBytes(3_300_000, 'mk')).toBe('3,3 MB');
    expect(formatPercent(0.45, 'mk')).toBe('45\u00a0%');
    expect(formatDuration(125, 'mk')).toBe('2 м.');
    expect(formatTtl(86_400, 'mk')).toBe('24 часа');
    expect(formatDateTime(now, 'mk')).toBe('23 дек., во 22:00');
    expect(formatRelative(now + 86_400_000, now, 'mk')).toBe('утре');
    expect(formatBytes(3_300_000, 'en')).toBe('3.3 MB');
  });
});

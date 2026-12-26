/**
 * Macedonian numbers, units and dates for browsers that have no Macedonian
 * data. Chrome ships none for NumberFormat, DateTimeFormat or
 * RelativeTimeFormat and quietly answers in English (it does have the plural
 * rules). The output matches a full-ICU Intl: see tests/client/format-mk.test.ts.
 */
export type TimeUnit = 'second' | 'minute' | 'hour' | 'day';

/** True when this browser would format Macedonian as English. */
export function needsMkFallback(locale: string): boolean {
  return (
    locale === 'mk' &&
    (Intl.NumberFormat.supportedLocalesOf(['mk']).length === 0 ||
      Intl.DateTimeFormat.supportedLocalesOf(['mk']).length === 0 ||
      Intl.RelativeTimeFormat.supportedLocalesOf(['mk']).length === 0)
  );
}

/* German writes numbers and percentages the way Macedonian does: 1.234,5 and 45 %. */
export const mkNumber = (value: number, options?: Intl.NumberFormatOptions) =>
  new Intl.NumberFormat('de-DE', options).format(value);

const NARROW: Record<TimeUnit, string> = { second: 'с.', minute: 'м.', hour: 'ч.', day: 'д.' };
/* [one, other]: 1 and 21 take the first form. */
const LONG: Record<TimeUnit, [string, string]> = {
  second: ['секунда', 'секунди'],
  minute: ['минута', 'минути'],
  hour: ['час', 'часа'],
  day: ['ден', 'дена'],
};

export function mkUnit(value: number, unit: TimeUnit, display: 'narrow' | 'long'): string {
  if (display === 'narrow') return `${mkNumber(value)} ${NARROW[unit]}`;
  const one = new Intl.PluralRules('mk').select(value) === 'one';
  return `${mkNumber(value)} ${LONG[unit][one ? 0 : 1]}`;
}

const MONTHS = [
  'јан.',
  'фев.',
  'мар.',
  'апр.',
  'мај',
  'јун.',
  'јул.',
  'авг.',
  'сеп.',
  'окт.',
  'ное.',
  'дек.',
];
const two = (value: number) => String(value).padStart(2, '0');

/** "24 дек., во 22:43" */
export function mkDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getDate()} ${MONTHS[date.getMonth()]}, во ${two(date.getHours())}:${two(date.getMinutes())}`;
}

const NOW: Record<TimeUnit, string> = {
  second: 'сега',
  minute: 'оваа минута',
  hour: 'овој час',
  day: 'денес',
};
const NEAR_DAYS: Record<number, string> = {
  [-2]: 'завчера',
  [-1]: 'вчера',
  1: 'утре',
  2: 'задутре',
};

/** As RelativeTimeFormat with `numeric: 'auto'`: "за 2 часа", "вчера". */
export function mkRelative(value: number, unit: TimeUnit): string {
  if (value === 0) return NOW[unit];
  if (unit === 'day' && NEAR_DAYS[value]) return NEAR_DAYS[value];
  return `${value < 0 ? 'пред' : 'за'} ${mkUnit(Math.abs(value), unit, 'long')}`;
}

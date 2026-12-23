// A moment as the reader reads it. Pure, unit-tested; the text UI uses it too.
import { timeOf } from './sort.ts';

const formats = new Map<string, Intl.DateTimeFormat>();

/** One formatter for each locale, zone and set of options: making one costs far more than using it. */
function format(options: Intl.DateTimeFormatOptions, locale?: string, timeZone?: string): Intl.DateTimeFormat {
  // The machine's own zone can change while the app runs, as on a journey. Then its offset does.
  const key = JSON.stringify([locale, timeZone ?? new Date().getTimezoneOffset(), options]);
  let f = formats.get(key);
  if (!f) formats.set(key, (f = new Intl.DateTimeFormat(locale, { ...options, timeZone })));
  return f;
}

/** A locale from outside the page, such as the one of the region: undefined, which is the default, unless it is one that can be used. */
export function knownLocale(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(raw)[0];
  } catch {
    return undefined;
  }
}

/**
 * A moment as a short date, with the year when it is not the current one, and in full with the time. Both are in the
 * reader's time zone and in the format of `locale`, by default the language of the app. Undefined with no date, or
 * one that does not parse. Only tests set `now` and `timeZone`.
 */
export function shortDate(iso: string | undefined, { now = new Date(), locale, timeZone }: { now?: Date; locale?: string; timeZone?: string } = {}): { text: string; full: string } | undefined {
  const t = timeOf(iso);
  if (t === undefined) return undefined;
  const as = (o: Intl.DateTimeFormatOptions) => format(o, locale, timeZone);
  const year = as({ year: 'numeric' });
  return {
    text: as({ day: 'numeric', month: 'short', ...(year.format(t) !== year.format(now) && { year: 'numeric' }) }).format(t),
    full: as({ dateStyle: 'full', timeStyle: 'short' }).format(t),
  };
}

/** `2026-12-23 13:12`: a moment to the minute, in the reader's time zone. One that does not parse is shown as it is. Only tests set `timeZone`. */
export function localMinute(iso: string, timeZone?: string): string {
  const t = timeOf(iso);
  // Swedish writes a date and a time in this very shape.
  return t === undefined ? iso : format({ year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, 'sv-SE', timeZone).format(t);
}

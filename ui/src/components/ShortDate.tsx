import { knownLocale, shortDate } from '../lib/date.ts';

/** The locale of the reader's region, from the desktop app. In a browser tab there is none, and dates follow its language. */
const REGION = typeof window === 'undefined' ? undefined : knownLocale(window.strandLocale);

/** A date in a table, short, with the full date and time under the pointer. Nothing for no date. */
export function ShortDate({ iso }: { iso?: string }) {
  const d = shortDate(iso, { locale: REGION });
  return d ? <time dateTime={iso} title={d.full}>{d.text}</time> : null;
}

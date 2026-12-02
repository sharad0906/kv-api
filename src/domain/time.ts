/** IST (Asia/Kolkata, UTC+05:30, no DST) wall-clock helpers shared by domain rules. */
export const IST_MS = 330 * 60_000;
export const DAY_MS = 86_400_000;

/** 'YYYY-MM-DD' + 'HH:MM' on the IST wall clock -> the UTC instant. */
export function istToUtc(date: string, hhmm: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm) - IST_MS);
}
/** ISO weekday (1 = Monday ... 7 = Sunday) of an IST calendar date string. */
export function isoWeekday(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return wd === 0 ? 7 : wd;
}
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * DAY_MS).toISOString().slice(0, 10);
}
export function istDateOf(at: Date): string { return new Date(at.getTime() + IST_MS).toISOString().slice(0, 10); }
export function istTimeOf(at: Date): string { return new Date(at.getTime() + IST_MS).toISOString().slice(11, 16); }
export const overlaps = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) => aStart < bEnd && bStart < aEnd;

/** Calendar-month addition on an IST date string, clamping the day (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = m - 1 + n;
  const yy = y + Math.floor(t / 12); const mm = ((t % 12) + 12) % 12;
  const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  return `${yy}-${String(mm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

import { addDays, istDateOf, isoWeekday, istTimeOf, istToUtc, overlaps } from './time';
import { ScheduleEntry } from './sessions-gen';

/** Weekly repeat: the same IST wall-clock time every 7 days from `start` through `untilDate` (inclusive, IST date). */
export function weeklyOccurrences(start: Date, untilDate: string | undefined): Date[] {
  const out = [start];
  if (!untilDate) return out;
  const time = istTimeOf(start);
  for (let day = addDays(istDateOf(start), 7); day <= untilDate; day = addDays(day, 7)) out.push(istToUtc(day, time));
  return out;
}

/** True when [start,end) hits the weekly pattern of a batch (only dates inside the batch's own date range count). */
export function overlapsBatchPattern(
  start: Date, end: Date, schedule: ScheduleEntry[], batchStart: string, batchEnd: string | null,
): boolean {
  // a slot can straddle midnight IST: test the day it starts on and the next day
  for (const day of [istDateOf(start), istDateOf(end)]) {
    if (day < batchStart || (batchEnd && day > batchEnd)) continue;
    for (const e of schedule) {
      if (e.weekday !== isoWeekday(day)) continue;
      const s = istToUtc(day, e.startTime);
      if (overlaps(start, end, s, new Date(s.getTime() + e.durationMin * 60_000))) return true;
    }
  }
  return false;
}

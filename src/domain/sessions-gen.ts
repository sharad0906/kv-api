import { addDays, istDateOf, isoWeekday, istToUtc } from './time';

export interface ScheduleEntry { weekday: number; startTime: string; durationMin: number }
export interface GeneratedSession { startsAt: Date; endsAt: Date }

/**
 * BR-16: sessions for a batch's weekly pattern over a rolling window of `weeks` weeks from today (IST),
 * limited to [startDate, endDate]. Sessions that have already started are never produced.
 */
export function generateSessions(
  schedule: ScheduleEntry[], startDate: string, endDate: string | null, now: Date, weeks = 8,
): GeneratedSession[] {
  const today = istDateOf(now);
  const first = startDate > today ? startDate : today;
  const windowLast = addDays(today, weeks * 7 - 1);
  const last = endDate && endDate < windowLast ? endDate : windowLast;
  const out: GeneratedSession[] = [];
  for (let day = first; day <= last; day = addDays(day, 1)) {
    const wd = isoWeekday(day);
    for (const e of schedule) {
      if (e.weekday !== wd) continue;
      const startsAt = istToUtc(day, e.startTime);
      if (startsAt <= now) continue;
      out.push({ startsAt, endsAt: new Date(startsAt.getTime() + e.durationMin * 60_000) });
    }
  }
  return out.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/** Overlap check of entries inside one batch (same weekday, intersecting minutes). */
export function scheduleSelfOverlap(schedule: ScheduleEntry[]): string | null {
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  for (let i = 0; i < schedule.length; i++) {
    for (let j = i + 1; j < schedule.length; j++) {
      const a = schedule[i]; const b = schedule[j];
      if (a.weekday !== b.weekday) continue;
      if (mins(a.startTime) < mins(b.startTime) + b.durationMin && mins(b.startTime) < mins(a.startTime) + a.durationMin) {
        return `entries ${i + 1} and ${j + 1} overlap on weekday ${a.weekday}`;
      }
    }
  }
  return null;
}

const DAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function hm12(t: string): { h: number; m: number; ap: string } {
  const h = Number(t.slice(0, 2)); const m = Number(t.slice(3));
  return { h: h % 12 === 0 ? 12 : h % 12, m, ap: h < 12 ? 'AM' : 'PM' };
}
/** 'Mon · Wed · Fri  6–8 PM' (shared time range) or per-day times when they differ. */
export function scheduleLabel(schedule: ScheduleEntry[]): string {
  const sorted = [...schedule].sort((a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime));
  const range = (e: ScheduleEntry) => {
    const s = hm12(e.startTime);
    const endMin = Number(e.startTime.slice(0, 2)) * 60 + Number(e.startTime.slice(3)) + e.durationMin;
    const eh = Math.floor(endMin / 60) % 24; const em = endMin % 60;
    const en = hm12(`${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`);
    const f = (x: { h: number; m: number }) => (x.m ? `${x.h}:${String(x.m).padStart(2, '0')}` : `${x.h}`);
    return s.ap === en.ap ? `${f(s)}–${f(en)} ${en.ap}` : `${f(s)} ${s.ap}–${f(en)} ${en.ap}`;
  };
  const ranges = new Set(sorted.map(range));
  if (ranges.size === 1) return `${[...new Set(sorted.map((e) => DAYS[e.weekday]))].join(' · ')}  ${[...ranges][0]}`;
  return sorted.map((e) => `${DAYS[e.weekday]} ${range(e)}`).join(' · ');
}

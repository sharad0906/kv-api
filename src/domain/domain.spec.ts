import { generateSessions, scheduleLabel, scheduleSelfOverlap } from './sessions-gen';
import { seatsLeft } from './seats';
import { overlapsBatchPattern, weeklyOccurrences } from './slots';
import { istToUtc, isoWeekday } from './time';

describe('time helpers', () => {
  it('converts IST wall clock to UTC and back', () => {
    expect(istToUtc('2026-03-02', '06:00').toISOString()).toBe('2026-03-02T00:30:00.000Z');
    expect(istToUtc('2026-03-02', '00:10').toISOString()).toBe('2026-03-01T18:40:00.000Z');
    expect(isoWeekday('2026-03-02')).toBe(1); // Monday
    expect(isoWeekday('2026-03-01')).toBe(7); // Sunday
  });
});

describe('BR-16 session generation', () => {
  const sched = [{ weekday: 1, startTime: '18:00', durationMin: 90 }, { weekday: 3, startTime: '18:00', durationMin: 90 }];
  const now = new Date('2026-03-02T00:00:00Z'); // Mon 05:30 IST
  it('covers 8 weeks from today', () => {
    const s = generateSessions(sched, '2026-01-01', null, now);
    expect(s).toHaveLength(16);
    expect(s[0].startsAt.toISOString()).toBe('2026-03-02T12:30:00.000Z'); // Mon 18:00 IST
    expect(s[0].endsAt.getTime() - s[0].startsAt.getTime()).toBe(90 * 60_000);
    expect(s[15].startsAt.toISOString()).toBe('2026-04-22T12:30:00.000Z'); // last Wed in window (day 55)
  });
  it('respects start/end dates and skips sessions already started', () => {
    expect(generateSessions(sched, '2026-03-09', '2026-03-15', now).map((x) => x.startsAt.toISOString())).toEqual([
      '2026-03-09T12:30:00.000Z', '2026-03-11T12:30:00.000Z',
    ]);
    const late = new Date('2026-03-02T13:00:00Z'); // after Monday's session started
    expect(generateSessions(sched, '2026-01-01', '2026-03-04', late)).toHaveLength(1);
  });
  it('is stable across the UTC/IST date boundary', () => {
    const early = [{ weekday: 2, startTime: '00:30', durationMin: 60 }]; // Tue 00:30 IST = Mon 19:00 UTC
    const r = generateSessions(early, '2026-01-01', '2026-03-10', now);
    expect(r[0].startsAt.toISOString()).toBe('2026-03-02T19:00:00.000Z');
    expect(r).toHaveLength(2);
  });
  it('detects overlapping entries and labels schedules', () => {
    expect(scheduleSelfOverlap([{ weekday: 1, startTime: '18:00', durationMin: 60 }, { weekday: 1, startTime: '18:30', durationMin: 60 }])).toMatch(/overlap/);
    expect(scheduleSelfOverlap(sched)).toBeNull();
    expect(scheduleLabel([{ weekday: 5, startTime: '18:00', durationMin: 120 }, { weekday: 1, startTime: '18:00', durationMin: 120 }, { weekday: 3, startTime: '18:00', durationMin: 120 }])).toBe('Mon · Wed · Fri  6–8 PM');
    expect(scheduleLabel([{ weekday: 6, startTime: '07:00', durationMin: 90 }, { weekday: 2, startTime: '18:30', durationMin: 60 }])).toBe('Tue 6:30–7:30 PM · Sat 7–8:30 AM');
  });
});

describe('BR-19 seats', () => {
  const now = new Date('2026-03-02T10:00:00Z');
  it('counts ACTIVE, OFFERED and live PENDING_PAYMENT holds only', () => {
    const rows = [
      { status: 'ACTIVE' }, { status: 'OFFERED' }, { status: 'WAITLISTED' }, { status: 'CANCELLED' }, { status: 'LAPSED' },
      { status: 'PENDING_PAYMENT', holdExpiresAt: new Date('2026-03-02T10:05:00Z') },
      { status: 'PENDING_PAYMENT', holdExpiresAt: new Date('2026-03-02T09:59:00Z') },
    ];
    expect(seatsLeft(10, rows, now)).toBe(7);
    expect(seatsLeft(2, rows, now)).toBe(0);
  });
});

describe('slot rules (BR-18)', () => {
  it('weekly repeat keeps IST wall time and includes the until date', () => {
    const start = new Date('2026-03-02T00:30:00Z'); // Mon 06:00 IST
    const occ = weeklyOccurrences(start, '2026-03-16').map((d) => d.toISOString());
    expect(occ).toEqual(['2026-03-02T00:30:00.000Z', '2026-03-09T00:30:00.000Z', '2026-03-16T00:30:00.000Z']);
    expect(weeklyOccurrences(start, undefined)).toHaveLength(1);
  });
  it('overlaps a batch weekly pattern only inside the batch date range', () => {
    const sched = [{ weekday: 1, startTime: '18:00', durationMin: 90 }];
    const slotStart = istToUtc('2026-03-09', '19:00');
    const slotEnd = new Date(slotStart.getTime() + 60 * 60_000);
    expect(overlapsBatchPattern(slotStart, slotEnd, sched, '2026-01-01', null)).toBe(true);
    expect(overlapsBatchPattern(slotStart, slotEnd, sched, '2026-03-10', null)).toBe(false);
    expect(overlapsBatchPattern(slotStart, slotEnd, sched, '2026-01-01', '2026-03-08')).toBe(false);
    const after = istToUtc('2026-03-09', '19:30'); // adjacent, no overlap
    expect(overlapsBatchPattern(after, new Date(after.getTime() + 1_800_000), sched, '2026-01-01', null)).toBe(false);
  });
});

import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { AppError } from '../../common/problem';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import { overlapsBatchPattern, weeklyOccurrences } from '../../domain/slots';
import { istDateOf, overlaps } from '../../domain/time';
import { CoachService } from '../coach/coach.service';
import { SessionsService } from '../batches/sessions.service';
import { NotificationsService } from '../notifications/notifications.service';

const MAX_SERIES = 60; // ~14 months of weekly slots
const slotSchema = z.object({
  sportCode: z.string().min(1),
  venueId: z.string().uuid(),
  startsAt: z.string().datetime({ offset: true }),
  durationMin: z.union([z.literal(30), z.literal(45), z.literal(60), z.literal(90)]),
  bufferMin: z.number().int().min(0).max(30).optional(),
  pricePaise: z.number().int().min(0).max(5_000_000),
  repeatWeeklyUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
const timeOffSchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
  reason: z.string().trim().min(2).max(300),
  venueId: z.string().uuid().optional(),
});

@Injectable()
export class SlotsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly coach: CoachService,
    private readonly sessions: SessionsService,
    private readonly notifications: NotificationsService,
  ) {}

  slotDto(s: any) {
    return {
      id: s.id, sportCode: s.sport_code, venueId: s.venue_id, startsAt: s.starts_at.toISOString(), durationMin: s.duration_min,
      pricePaise: s.price_paise, status: s.status, repeatGroupId: s.repeat_group_id ?? null,
    };
  }

  /** BR-18: 30/45/60/90 min slots with a buffer; weekly repeat; 409 on overlap with sessions, batch patterns or other slots. */
  async create(user: AuthUser, body: unknown) {
    const b = parse(slotSchema, body);
    const coach = await this.coach.coachOf(user.id);
    if (!(await this.prisma.coach_sports.findUnique({ where: { coach_id_sport_code: { coach_id: coach.id, sport_code: b.sportCode } } }))) {
      throw new AppError('VALIDATION_FAILED', 'Add this sport to your profile first', 422, [{ field: 'sportCode', message: 'not one of your sports' }]);
    }
    await this.coach.assertVenueForSport(coach, b.venueId, b.sportCode);
    const now = this.clock.now();
    const start = new Date(b.startsAt);
    if (start <= now) throw new AppError('VALIDATION_FAILED', 'Slots must start in the future', 422, [{ field: 'startsAt', message: 'must be in the future' }]);
    if (b.repeatWeeklyUntil && b.repeatWeeklyUntil < istDateOf(start)) {
      throw new AppError('VALIDATION_FAILED', 'repeatWeeklyUntil is before the first slot', 422, [{ field: 'repeatWeeklyUntil', message: 'must be on or after the first slot date' }]);
    }
    const starts = weeklyOccurrences(start, b.repeatWeeklyUntil);
    if (starts.length > MAX_SERIES) throw new AppError('VALIDATION_FAILED', `At most ${MAX_SERIES} repeats`, 422, [{ field: 'repeatWeeklyUntil', message: `max ${MAX_SERIES} weekly slots` }]);
    const buffer = b.bufferMin ?? 0;
    const span = (d: Date) => ({ s: d, e: new Date(d.getTime() + (b.durationMin + buffer) * 60_000) });
    const first = starts[0]; const last = span(starts[starts.length - 1]).e;

    const [sessions, slots, off, batches] = await Promise.all([
      this.prisma.sessions.findMany({ where: { coach_id: coach.id, status: 'SCHEDULED', starts_at: { lt: last }, ends_at: { gt: first } }, select: { starts_at: true, ends_at: true } }),
      this.prisma.slots.findMany({ where: { coach_id: coach.id, status: { not: 'CANCELLED' }, starts_at: { lt: last, gte: new Date(first.getTime() - 3 * 3600_000) } } }),
      this.prisma.coach_time_off.findMany({ where: { coach_id: coach.id, starts_at: { lt: last }, ends_at: { gt: first }, OR: [{ venue_id: null }, { venue_id: b.venueId }] } }),
      this.prisma.batches.findMany({ where: { coach_id: coach.id, status: { in: ['ACTIVE', 'PAUSED'] } } }),
    ]);
    const patterns = await Promise.all(batches.map(async (x) => ({ x, sched: await this.sessions.scheduleOf(x.id) })));
    const clashes: { field: string; message: string }[] = [];
    let code: 'SLOT_OVERLAP' | 'SLOT_UNAVAILABLE' = 'SLOT_OVERLAP';
    for (const d of starts) {
      const { s, e } = span(d);
      const day = istDateOf(d);
      if (off.some((o) => overlaps(s, e, o.starts_at, o.ends_at))) { code = clashes.length ? code : 'SLOT_UNAVAILABLE'; clashes.push({ field: 'startsAt', message: `${day}: you have time off then` }); continue; }
      if (sessions.some((x) => overlaps(s, e, x.starts_at, x.ends_at))
        || patterns.some(({ x, sched }) => x.status === 'ACTIVE' && overlapsBatchPattern(s, e, sched, istDateOf(x.start_date), x.end_date ? istDateOf(x.end_date) : null))) {
        clashes.push({ field: 'startsAt', message: `${day}: overlaps a batch session` }); continue;
      }
      if (slots.some((x) => overlaps(s, e, x.starts_at, new Date(x.starts_at.getTime() + (x.duration_min + x.buffer_min) * 60_000)))) {
        clashes.push({ field: 'startsAt', message: `${day}: overlaps another slot` });
      }
    }
    if (clashes.length) throw new AppError(code, 'Slot overlaps your existing schedule', 409, clashes);

    const group = starts.length > 1 ? newId() : null;
    const rows = starts.map((d) => ({
      id: newId(), coach_id: coach.id, sport_code: b.sportCode, venue_id: b.venueId, starts_at: d, duration_min: b.durationMin,
      buffer_min: buffer, price_paise: b.pricePaise, repeat_group_id: group, created_at: now,
    }));
    // serialise concurrent slot creation for one coach so two requests cannot both pass the overlap check
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'slots:' + coach.id}))`;
      const again = await tx.slots.findMany({ where: { coach_id: coach.id, status: { not: 'CANCELLED' }, starts_at: { lt: last, gte: new Date(first.getTime() - 3 * 3600_000) } } });
      for (const d of starts) {
        const { s, e } = span(d);
        if (again.some((x) => overlaps(s, e, x.starts_at, new Date(x.starts_at.getTime() + (x.duration_min + x.buffer_min) * 60_000)))) {
          throw new AppError('SLOT_OVERLAP', 'Slot overlaps another slot', 409, [{ field: 'startsAt', message: `${istDateOf(d)}: overlaps another slot` }]);
        }
      }
      await tx.slots.createMany({ data: rows });
    });
    const created = await this.prisma.slots.findMany({ where: { id: { in: rows.map((r) => r.id) } }, orderBy: { starts_at: 'asc' } });
    return created.map((s) => this.slotDto(s));
  }

  /** Slots are soft-cancelled. Only OPEN slots can go; a HELD/BOOKED slot is a 409 (cancel the booking first). */
  async remove(user: AuthUser, id: string, allInSeries: boolean) {
    const coach = await this.coach.coachOf(user.id);
    const slot = await this.prisma.slots.findUnique({ where: { id } });
    if (!slot || slot.coach_id !== coach.id) throw new AppError('NOT_FOUND', 'Slot not found', 404);
    if (slot.status === 'HELD' || slot.status === 'BOOKED') throw new AppError('CONFLICT', 'This slot is booked. Cancel the booking first', 409);
    if (allInSeries && slot.repeat_group_id) {
      await this.prisma.slots.updateMany({
        where: { repeat_group_id: slot.repeat_group_id, coach_id: coach.id, status: { in: ['OPEN', 'BLOCKED'] }, starts_at: { gte: slot.starts_at } },
        data: { status: 'CANCELLED' },
      });
    } else {
      await this.prisma.slots.update({ where: { id }, data: { status: 'CANCELLED' } });
    }
  }

  /**
   * US-SLOT-01 / BR-17: block a time range (optionally one venue). Overlapping SCHEDULED sessions are cancelled and their
   * players' parents notified; OPEN slots become BLOCKED; booked 1-on-1 slots are blocked and their bookings cancelled by coach.
   */
  async timeOff(user: AuthUser, body: unknown) {
    const b = parse(timeOffSchema, body);
    const coach = await this.coach.coachOf(user.id);
    const from = new Date(b.from); const to = new Date(b.to);
    if (to <= from) throw new AppError('VALIDATION_FAILED', '`to` must be after `from`', 422, [{ field: 'to', message: 'must be after from' }]);
    if (to <= this.clock.now()) throw new AppError('VALIDATION_FAILED', 'Time off must end in the future', 422, [{ field: 'to', message: 'must be in the future' }]);
    if (to.getTime() - from.getTime() > 120 * 86_400_000) throw new AppError('VALIDATION_FAILED', 'Time off can span at most 120 days', 422, [{ field: 'to', message: 'range too long' }]);
    if (b.venueId) await this.assertOwnVenue(coach, b.venueId);
    const venueFilter = b.venueId ? { venue_id: b.venueId } : {};

    const sessions = await this.prisma.sessions.findMany({ where: { coach_id: coach.id, status: 'SCHEDULED', starts_at: { lt: to }, ends_at: { gt: from }, ...venueFilter }, select: { id: true } });
    const slots = await this.prisma.slots.findMany({
      where: { coach_id: coach.id, status: { in: ['OPEN', 'HELD', 'BOOKED'] }, starts_at: { lt: to }, ...venueFilter },
    });
    const hit = slots.filter((s) => overlaps(from, to, s.starts_at, new Date(s.starts_at.getTime() + s.duration_min * 60_000)));
    const bookings = await this.prisma.bookings.findMany({
      where: { slot_id: { in: hit.map((s) => s.id) }, status: { in: ['HELD', 'CONFIRMED'] } },
    });
    await this.prisma.$transaction([
      this.prisma.coach_time_off.create({ data: { id: newId(), coach_id: coach.id, venue_id: b.venueId ?? null, starts_at: from, ends_at: to, reason: b.reason, created_at: this.clock.now() } }),
      this.prisma.slots.updateMany({ where: { id: { in: hit.map((s) => s.id) } }, data: { status: 'BLOCKED', block_reason: b.reason } }),
      this.prisma.bookings.updateMany({ where: { id: { in: bookings.map((x) => x.id) } }, data: { status: 'CANCELLED_BY_COACH' } }),
    ]);
    await this.sessions.cancelSessions(sessions.map((s) => s.id), b.reason);
    for (const bk of bookings) {
      await this.notifications.notify({
        userId: bk.booked_by_user_id, event: 'BOOKING_CANCELLED_BY_COACH', title: '1-on-1 session cancelled',
        body: `Your coach is unavailable: ${b.reason}`, deepLink: `khelveer://bookings/${bk.id}`,
      });
    }
    return { cancelledSessionIds: sessions.map((s) => s.id), blockedSlotIds: hit.map((s) => s.id) };
  }

  private async assertOwnVenue(coach: { id: string; academy_id: string | null }, venueId: string) {
    const v = await this.prisma.venues.findFirst({ where: { id: venueId, OR: [{ owner_coach_id: coach.id }, ...(coach.academy_id ? [{ academy_id: coach.academy_id }] : [])] } });
    if (!v) throw new AppError('VALIDATION_FAILED', 'Unknown venue', 422, [{ field: 'venueId', message: 'not one of your venues' }]);
  }
}


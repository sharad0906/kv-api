import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AppConfig } from '../../common/app-config.service';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { AppError } from '../../common/problem';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import { checkEligibility } from '../../domain/eligibility';
import { seatsLeft } from '../../domain/seats';
import { addDays, istDateOf } from '../../domain/time';
import { BatchesService } from '../batches/batches.service';
import { SessionsService } from '../batches/sessions.service';
import { dateStr } from '../me/presenters';
import { NotificationsService } from '../notifications/notifications.service';
import { PlayersService } from '../players/players.service';
import { cycleFor, planAllowed, priceFor, Plan } from './pricing';

const createSchema = z.object({
  batchId: z.string().uuid(),
  playerId: z.string().uuid(),
  plan: z.enum(['MONTHLY', 'QUARTERLY', 'PER_SESSION', 'PACKAGE']),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  joinWaitlistIfFull: z.boolean().default(true),
});
const STATUSES = ['WAITLISTED', 'OFFERED', 'PENDING_PAYMENT', 'ACTIVE', 'RENEWAL_DUE', 'LAPSED', 'CANCELLED', 'EXPIRED'] as const;
const listSchema = z.object({ playerId: z.string().uuid().optional(), status: z.enum(STATUSES).optional() });
const LIVE = ['WAITLISTED', 'OFFERED', 'PENDING_PAYMENT', 'ACTIVE', 'RENEWAL_DUE'] as const;
const SEAT = ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'OFFERED'] as const;
const MAX_START_AHEAD_DAYS = 60;

@Injectable()
export class EnrolmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly players: PlayersService,
    private readonly batches: BatchesService,
    private readonly sessions: SessionsService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------- create ----------
  async create(user: AuthUser, body: unknown) {
    const b = parse(createSchema, body);
    await this.expireDue();
    const player = await this.prisma.players.findFirst({ where: { id: b.playerId, owner_user_id: user.id, deleted_at: null } });
    if (!player) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const batch = await this.prisma.batches.findUnique({ where: { id: b.batchId }, include: { coaches: true } });
    if (!batch) throw new AppError('NOT_FOUND', 'Batch not found', 404);
    if (batch.coaches.user_id === user.id) throw new AppError('FORBIDDEN', 'You cannot enrol in your own batch', 403);
    if (batch.status !== 'ACTIVE') throw new AppError('VALIDATION_FAILED', 'This batch is not open for enrolment', 422);
    const cs = await this.prisma.coach_sports.findUnique({ where: { coach_id_sport_code: { coach_id: batch.coach_id, sport_code: batch.sport_code } } });
    if (cs?.status !== 'VERIFIED') throw new AppError('COACH_NOT_VERIFIED', 'This coach is not verified for this sport yet', 422);
    const now = this.clock.now();
    const elig = checkEligibility({ age: ageOn(dateStr(player.dob), now), gender: player.gender }, { minAge: batch.min_age, maxAge: batch.max_age, gender: batch.gender });
    if (elig) throw new AppError(elig, elig === 'NOT_ELIGIBLE_AGE' ? `This batch is for ages ${batch.min_age}-${batch.max_age}` : 'This batch is not open to this player', 422);
    await this.players.assertConsentComplete(player);
    const plan = b.plan as Plan;
    if (!planAllowed(batch, plan)) throw new AppError('VALIDATION_FAILED', 'Plan not offered by this batch', 422, [{ field: 'plan', message: `this batch is ${batch.fee_type}${batch.quarterly_enabled ? ' (quarterly available)' : ''}` }]);

    const today = istDateOf(now);
    const batchStart = istDateOf(batch.start_date);
    const start = b.startDate ?? (batchStart > today ? batchStart : today);
    if (start < today || start < batchStart) throw new AppError('VALIDATION_FAILED', 'Start date is in the past or before the batch starts', 422, [{ field: 'startDate', message: 'too early' }]);
    if (start > addDays(today, MAX_START_AHEAD_DAYS) || (batch.end_date && start > istDateOf(batch.end_date))) throw new AppError('VALIDATION_FAILED', 'Start date is too far ahead or after the batch ends', 422, [{ field: 'startDate', message: 'too late' }]);

    const live = await this.prisma.enrolments.findFirst({ where: { batch_id: batch.id, player_id: player.id, status: { in: [...LIVE] } } });
    if (live) throw new AppError('ALREADY_ENROLLED', 'This player already has an enrolment or waitlist spot in this batch', 409);

    const { totalPaise } = priceFor(batch, plan);
    const cyc = cycleFor(batch, plan, start);
    const holdMin = await this.cfg.get<number>('ENROLMENT_HOLD_MINUTES', 15);
    const id = newId();
    let outcome: 'HELD' | 'WAITLISTED' | 'FREE';
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM batches WHERE id = ${batch.id}::uuid FOR UPDATE`; // BR-19: serialise seat counting per batch
        const [rows, waiting] = await Promise.all([
          tx.enrolments.findMany({ where: { batch_id: batch.id, status: { in: [...SEAT] } }, select: { status: true, hold_expires_at: true } }),
          tx.enrolments.count({ where: { batch_id: batch.id, status: 'WAITLISTED' } }),
        ]);
        const left = seatsLeft(batch.capacity, rows.map((r) => ({ status: r.status, holdExpiresAt: r.hold_expires_at })), now);
        await tx.player_sports.createMany({ data: [{ player_id: player.id, sport_code: batch.sport_code }], skipDuplicates: true }); // D-81: enrolling adds the sport
        const base = { id, batch_id: batch.id, player_id: player.id, enrolled_by_user_id: user.id, plan, created_at: now, updated_at: now };
        if (left > 0 && waiting === 0) {
          const free = totalPaise === 0;
          await tx.enrolments.create({ data: {
            ...base, status: free ? 'ACTIVE' : 'PENDING_PAYMENT', hold_expires_at: free ? null : new Date(now.getTime() + holdMin * 60_000),
            cycle_start: new Date(`${cyc.cycleStart}T00:00:00Z`), cycle_end: cyc.cycleEnd ? new Date(`${cyc.cycleEnd}T00:00:00Z`) : null, sessions_remaining: cyc.sessions,
          } });
          return free ? 'FREE' : 'HELD';
        }
        if (!b.joinWaitlistIfFull) throw new AppError('SEAT_UNAVAILABLE', 'This batch is full', 409);
        const maxPos = (await tx.enrolments.aggregate({ where: { batch_id: batch.id, status: 'WAITLISTED' }, _max: { waitlist_position: true } }))._max.waitlist_position ?? 0;
        await tx.enrolments.create({ data: {
          ...base, status: 'WAITLISTED', waitlist_position: maxPos + 1,
          cycle_start: new Date(`${cyc.cycleStart}T00:00:00Z`), cycle_end: cyc.cycleEnd ? new Date(`${cyc.cycleEnd}T00:00:00Z`) : null, sessions_remaining: cyc.sessions,
        } });
        return 'WAITLISTED';
      });
    } catch (e: any) {
      if (e?.code === 'P2002') throw new AppError('ALREADY_ENROLLED', 'This player already has an enrolment or waitlist spot in this batch', 409);
      throw e;
    }
    if (outcome === 'FREE') await this.activated(id);
    return this.dto(id);
  }

  // ---------- payment hook ----------
  /** Called once payment is captured (BE-24) or directly for free enrolments. Idempotent. */
  async confirm(enrolmentId: string): Promise<void> {
    const e = await this.prisma.enrolments.findUnique({ where: { id: enrolmentId }, include: { batches: true } });
    if (!e) throw new AppError('NOT_FOUND', 'Enrolment not found', 404);
    if (e.status === 'ACTIVE') return;
    const now = this.clock.now();
    if (!['PENDING_PAYMENT', 'OFFERED', 'EXPIRED', 'RENEWAL_DUE'].includes(e.status)) throw new AppError('CONFLICT', `Cannot confirm an enrolment that is ${e.status}`, 409);
    const wasRenewal = e.status === 'RENEWAL_DUE';
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM batches WHERE id = ${e.batch_id}::uuid FOR UPDATE`;
      if (e.status === 'EXPIRED') { // paid after the hold ran out: only if the seat is still free
        const rows = await tx.enrolments.findMany({ where: { batch_id: e.batch_id, status: { in: [...SEAT] } }, select: { status: true, hold_expires_at: true } });
        if (seatsLeft(e.batches.capacity, rows.map((r) => ({ status: r.status, holdExpiresAt: r.hold_expires_at })), now) <= 0) throw new AppError('SEAT_UNAVAILABLE', 'The seat was released and is no longer free', 409);
      }
      let cycle: { cycle_start?: Date; cycle_end?: Date | null; sessions_remaining?: number | null } = {};
      if (wasRenewal && e.cycle_end) { // renewal: the next cycle starts the day after the old one ends
        const start = addDays(dateStr(e.cycle_end), 1);
        const c = cycleFor(e.batches, e.plan as Plan, start);
        cycle = { cycle_start: new Date(`${start}T00:00:00Z`), cycle_end: c.cycleEnd ? new Date(`${c.cycleEnd}T00:00:00Z`) : null, sessions_remaining: c.sessions };
      }
      await tx.enrolments.update({ where: { id: e.id }, data: { status: 'ACTIVE', hold_expires_at: null, offer_expires_at: null, waitlist_position: null, ...cycle, updated_at: now } });
    });
    if (!wasRenewal) await this.activated(e.id);
    else await this.sessions.syncParticipants(e.batch_id, e.id);
  }

  private async activated(enrolmentId: string) {
    const e = await this.prisma.enrolments.findUniqueOrThrow({ where: { id: enrolmentId }, include: { batches: { include: { coaches: true } }, players: true } });
    await this.sessions.syncParticipants(e.batch_id, e.id);
    const name = `${e.players.first_name} ${e.players.last_name.charAt(0)}`;
    await this.notifications.notify({ userId: e.enrolled_by_user_id, event: 'ENROLMENT_CONFIRMED', title: 'Enrolment confirmed', body: `${name} is enrolled in ${e.batches.title}.`, deepLink: `khelveer://enrolments/${e.id}` });
    await this.notifications.notify({ userId: e.batches.coaches.user_id, event: 'ENROLMENT_CONFIRMED', title: 'New student', body: `${name} joined ${e.batches.title}.`, deepLink: `khelveer://batches/${e.batch_id}` });
  }

  // ---------- waitlist (BR-34) ----------
  /** FIFO: while a seat is free, offer it to the first waitlisted player with a 24 h hold. */
  async promote(batchId: string): Promise<number> {
    const now = this.clock.now();
    const hours = await this.cfg.get<number>('WAITLIST_OFFER_HOURS', 24);
    const offered: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM batches WHERE id = ${batchId}::uuid FOR UPDATE`;
      const batch = await tx.batches.findUnique({ where: { id: batchId } });
      if (!batch || batch.status !== 'ACTIVE') return;
      for (;;) {
        const rows = await tx.enrolments.findMany({ where: { batch_id: batchId, status: { in: [...SEAT] } }, select: { status: true, hold_expires_at: true } });
        if (seatsLeft(batch.capacity, rows.map((r) => ({ status: r.status, holdExpiresAt: r.hold_expires_at })), now) <= 0) break;
        const next = await tx.enrolments.findFirst({ where: { batch_id: batchId, status: 'WAITLISTED' }, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] });
        if (!next) break;
        await tx.enrolments.update({ where: { id: next.id }, data: { status: 'OFFERED', offer_expires_at: new Date(now.getTime() + hours * 3_600_000), waitlist_position: null, updated_at: now } });
        offered.push(next.id);
      }
    });
    for (const id of offered) {
      const e = await this.prisma.enrolments.findUniqueOrThrow({ where: { id }, include: { batches: true, players: true } });
      await this.notifications.notify({
        userId: e.enrolled_by_user_id, event: 'WAITLIST_OFFER', title: 'A seat opened up',
        body: `${e.players.first_name} can join ${e.batches.title}. Pay within ${hours} hours to keep the seat.`, deepLink: `khelveer://enrolments/${e.id}`, expiresAt: e.offer_expires_at ?? undefined,
      });
    }
    await this.alertSeatOpen(batchId);
    return offered.length;
  }

  /** US-DISC-02: seat alerts are one-shot. Fired when a seat is free and nobody is waiting for it. */
  private async alertSeatOpen(batchId: string) {
    const watchers = await this.prisma.favourites.findMany({ where: { seat_alert_batch_id: batchId }, select: { user_id: true, coach_id: true } });
    if (!watchers.length) return;
    const batch = await this.prisma.batches.findUnique({ where: { id: batchId } });
    if (!batch || batch.status !== 'ACTIVE') return;
    const now = this.clock.now();
    const rows = await this.prisma.enrolments.findMany({ where: { batch_id: batchId, status: { in: [...SEAT] } }, select: { status: true, hold_expires_at: true } });
    if (seatsLeft(batch.capacity, rows.map((r) => ({ status: r.status, holdExpiresAt: r.hold_expires_at })), now) <= 0) return;
    if (await this.prisma.enrolments.count({ where: { batch_id: batchId, status: 'WAITLISTED' } })) return;
    for (const w of watchers) {
      const r = await this.prisma.favourites.updateMany({ where: { user_id: w.user_id, coach_id: w.coach_id, seat_alert_batch_id: batchId }, data: { seat_alert_batch_id: null } });
      if (r.count) await this.notifications.notify({ userId: w.user_id, event: 'SEAT_OPENED', title: 'A seat opened up', body: `${batch.title} has a seat available now.`, deepLink: `khelveer://batches/${batchId}` });
    }
  }

  /** Job body (every minute): expire holds and offers, close stopped renewals at cycle end, hand free seats to the waitlist. */
  async expireDue(): Promise<{ expired: number; ended: number; offered: number }> {
    const now = this.clock.now();
    const today = istDateOf(now);
    const touched = new Set<string>();
    const held = await this.prisma.enrolments.findMany({ where: { OR: [{ status: 'PENDING_PAYMENT', hold_expires_at: { lte: now } }, { status: 'OFFERED', offer_expires_at: { lte: now } }] }, select: { id: true, batch_id: true, status: true } });
    let expired = 0;
    for (const h of held) {
      const r = await this.prisma.enrolments.updateMany({ where: { id: h.id, status: h.status }, data: { status: 'EXPIRED', hold_expires_at: null, offer_expires_at: null, updated_at: now } });
      expired += r.count; touched.add(h.batch_id);
    }
    const stopped = await this.prisma.enrolments.findMany({ where: { status: { in: ['ACTIVE', 'RENEWAL_DUE'] }, ends_at_cycle_end: true, cycle_end: { lt: new Date(`${today}T00:00:00Z`) } }, select: { id: true, batch_id: true } });
    let ended = 0;
    for (const s of stopped) {
      const r = await this.prisma.enrolments.updateMany({ where: { id: s.id, status: { in: ['ACTIVE', 'RENEWAL_DUE'] } }, data: { status: 'CANCELLED', autopay_mandate_id: null, updated_at: now } });
      if (r.count) { ended += 1; touched.add(s.batch_id); await this.sessions.dropParticipants(s.id); }
    }
    const waiting = await this.prisma.enrolments.findMany({ where: { status: 'WAITLISTED' }, distinct: ['batch_id'], select: { batch_id: true } });
    waiting.forEach((w) => touched.add(w.batch_id));
    let offered = 0;
    for (const id of touched) offered += await this.promote(id);
    return { expired, ended, offered };
  }

  // ---------- read / cancel ----------
  async list(user: AuthUser, query: Record<string, any>) {
    const q = parse(listSchema, query);
    const mine = await this.prisma.players.findMany({ where: { owner_user_id: user.id, deleted_at: null }, select: { id: true } });
    const ids = mine.map((p) => p.id);
    if (q.playerId && !ids.includes(q.playerId)) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const rows = await this.prisma.enrolments.findMany({
      where: { player_id: q.playerId ? q.playerId : { in: ids }, ...(q.status ? { status: q.status } : {}) }, orderBy: { created_at: 'desc' }, select: { id: true }, take: 200,
    });
    return Promise.all(rows.map((r) => this.dto(r.id)));
  }

  async get(user: AuthUser, id: string) {
    const e = await this.prisma.enrolments.findUnique({ where: { id }, include: { players: true, batches: { include: { coaches: true } } } });
    const admin = user.roles.includes('PLATFORM_ADMIN');
    if (!e || !(e.players.owner_user_id === user.id || e.batches.coaches.user_id === user.id || admin)) throw new AppError('NOT_FOUND', 'Enrolment not found', 404);
    await this.expireDue();
    return this.dto(id, user);
  }

  /** WAITLISTED/OFFERED/PENDING_PAYMENT: leave and release the seat. ACTIVE/RENEWAL_DUE: stop renewal, keep access until cycle end. */
  async cancel(user: AuthUser, id: string) {
    const e = await this.prisma.enrolments.findUnique({ where: { id }, include: { players: true } });
    if (!e || e.players.owner_user_id !== user.id) throw new AppError('NOT_FOUND', 'Enrolment not found', 404);
    const now = this.clock.now();
    if (['WAITLISTED', 'OFFERED', 'PENDING_PAYMENT'].includes(e.status)) {
      const r = await this.prisma.enrolments.updateMany({ where: { id, status: e.status }, data: { status: 'CANCELLED', hold_expires_at: null, offer_expires_at: null, waitlist_position: null, updated_at: now } });
      if (r.count && e.status !== 'WAITLISTED') await this.promote(e.batch_id);
    } else if (['ACTIVE', 'RENEWAL_DUE'].includes(e.status)) {
      await this.prisma.enrolments.update({ where: { id }, data: { ends_at_cycle_end: true, autopay_mandate_id: null, updated_at: now } });
    } else {
      throw new AppError('CONFLICT', `Cannot cancel an enrolment that is ${e.status}`, 409);
    }
    return this.dto(id);
  }

  async dto(id: string, viewer?: AuthUser) {
    const e = await this.prisma.enrolments.findUniqueOrThrow({ where: { id }, include: { players: { include: { cities: true } }, batches: true } });
    const [batch, [player], attended, reviews, ahead] = await Promise.all([
      this.batches.dto(e.batch_id),
      this.players.dtos([e.players]),
      this.prisma.attendance.count({ where: { player_id: e.player_id, status: 'PRESENT', sessions: { batch_id: e.batch_id } } }),
      this.prisma.reviews.count({ where: { enrolment_id: id } }),
      e.status === 'WAITLISTED'
        ? this.prisma.enrolments.count({ where: { batch_id: e.batch_id, status: 'WAITLISTED', OR: [{ created_at: { lt: e.created_at } }, { created_at: e.created_at, id: { lt: e.id } }] } })
        : Promise.resolve(0),
    ]);
    const owner = !viewer || viewer.id === e.players.owner_user_id;
    const { totalPaise, breakdown } = priceFor(e.batches, e.plan as Plan);
    const due = ['PENDING_PAYMENT', 'OFFERED', 'RENEWAL_DUE'].includes(e.status) ? totalPaise : 0;
    return {
      id: e.id, status: e.status, plan: e.plan, batch, player: owner ? player : PlayersService.coachView(player),
      cycleStart: e.cycle_start ? dateStr(e.cycle_start) : null, cycleEnd: e.cycle_end ? dateStr(e.cycle_end) : null,
      amountDuePaise: due, priceBreakdown: breakdown,
      waitlistPosition: e.status === 'WAITLISTED' ? ahead + 1 : null,
      offerExpiresAt: e.offer_expires_at?.toISOString() ?? null, holdExpiresAt: e.hold_expires_at?.toISOString() ?? null,
      autopayActive: !!e.autopay_mandate_id, endsAtCycleEnd: e.ends_at_cycle_end, attendedSessions: attended,
      canReview: attended >= 4 && reviews === 0 && ['ACTIVE', 'RENEWAL_DUE', 'LAPSED', 'CANCELLED'].includes(e.status),
    };
  }
}

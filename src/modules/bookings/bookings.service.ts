import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { Hooks } from '../../common/hooks';
import { AppConfig } from '../../common/app-config.service';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { AppError } from '../../common/problem';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import { checkEligibility } from '../../domain/eligibility';
import { seatsLeft } from '../../domain/seats';
import { istDateOf } from '../../domain/time';
import { NotificationsService } from '../notifications/notifications.service';
import { dateStr } from '../me/presenters';
import { PlayersService } from '../players/players.service';

const createSchema = z.object({
  type: z.enum(['TRIAL', 'ONE_ON_ONE']),
  playerId: z.string().uuid(),
  sessionId: z.string().uuid().optional(),
  slotId: z.string().uuid().optional(),
}).superRefine((v, ctx) => {
  if (!!v.sessionId === !!v.slotId) ctx.addIssue({ code: 'custom', path: ['sessionId'], message: 'provide exactly one of sessionId or slotId' });
  if (v.type === 'ONE_ON_ONE' && v.sessionId) ctx.addIssue({ code: 'custom', path: ['sessionId'], message: '1-on-1 bookings use slotId' });
});
const cancelSchema = z.object({ reason: z.string().trim().max(300).optional() }).optional();
const WINDOW_DAYS = 14;
const FULL_REFUND_HOURS = 12;
const LIVE_ENROLMENT = ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'OFFERED'] as const;

@Injectable()
export class BookingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly players: PlayersService,
    private readonly notifications: NotificationsService,
    @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  /** Release HELD bookings past their hold (BR hold: 10 min). Slots return to OPEN. Job runs every minute; create() also calls it. */
  async expireHolds(): Promise<number> {
    const now = this.clock.now();
    const due = await this.prisma.bookings.findMany({ where: { status: 'HELD', hold_expires_at: { lte: now } }, select: { id: true, slot_id: true } });
    for (const b of due) {
      const r = await this.prisma.bookings.updateMany({ where: { id: b.id, status: 'HELD' }, data: { status: 'EXPIRED' } });
      if (r.count && b.slot_id) await this.prisma.slots.updateMany({ where: { id: b.slot_id, status: 'HELD' }, data: { status: 'OPEN' } });
    }
    return due.length;
  }

  private coachVerified(coachId: string, sportCode: string) {
    return this.prisma.coach_sports.findUnique({ where: { coach_id_sport_code: { coach_id: coachId, sport_code: sportCode } } });
  }

  async create(user: AuthUser, body: unknown) {
    const b = parse(createSchema, body);
    await this.expireHolds();
    const player = await this.prisma.players.findFirst({ where: { id: b.playerId, owner_user_id: user.id, deleted_at: null } });
    if (!player) throw new AppError('NOT_FOUND', 'Player not found', 404);
    await this.players.assertConsentComplete(player);
    const now = this.clock.now();
    const windowEnd = new Date(now.getTime() + WINDOW_DAYS * 86_400_000);
    const age = ageOn(dateStr(player.dob), now);
    const holdMin = await this.cfg.get<number>('BOOKING_HOLD_MINUTES', 10);

    let coachId: string; let sportCode: string; let price = 0; let startsAt: Date;
    let session: any = null; let slot: any = null;

    if (b.sessionId) {
      session = await this.prisma.sessions.findUnique({ where: { id: b.sessionId }, include: { batches: true } });
      if (!session || session.kind !== 'BATCH' || !session.batches) throw new AppError('NOT_FOUND', 'Session not found', 404);
      const batch = session.batches;
      if (session.status !== 'SCHEDULED' || session.starts_at <= now || session.starts_at > windowEnd || batch.status !== 'ACTIVE') {
        throw new AppError('VALIDATION_FAILED', 'This session cannot be booked', 422, [{ field: 'sessionId', message: 'session is not open for trial booking (must be scheduled within the next 14 days)' }]);
      }
      if (!batch.trial_allowed) throw new AppError('VALIDATION_FAILED', 'This batch does not offer trials', 422, [{ field: 'sessionId', message: 'trials not allowed for this batch' }]);
      const elig = checkEligibility({ age, gender: player.gender }, { minAge: batch.min_age, maxAge: batch.max_age, gender: batch.gender });
      if (elig) throw new AppError(elig, elig === 'NOT_ELIGIBLE_AGE' ? `This batch is for ages ${batch.min_age}-${batch.max_age}` : 'This batch is not open to this player', 422);
      coachId = session.coach_id; sportCode = session.sport_code; price = batch.trial_fee_paise; startsAt = session.starts_at;
    } else {
      slot = await this.prisma.slots.findUnique({ where: { id: b.slotId! } });
      if (!slot) throw new AppError('NOT_FOUND', 'Slot not found', 404);
      if (slot.status !== 'OPEN' || slot.starts_at <= now || slot.starts_at > windowEnd) {
        throw new AppError('SLOT_UNAVAILABLE', 'This slot is no longer available', 409);
      }
      const cs = await this.coachVerified(slot.coach_id, slot.sport_code);
      if (cs && ((cs.min_age != null && age < cs.min_age) || (cs.max_age != null && age > cs.max_age))) {
        throw new AppError('NOT_ELIGIBLE_AGE', `This coach teaches ages ${cs.min_age ?? 'any'}-${cs.max_age ?? 'any'}`, 422);
      }
      coachId = slot.coach_id; sportCode = slot.sport_code; startsAt = slot.starts_at;
      price = b.type === 'TRIAL' ? 0 : slot.price_paise; // a trial on a 1-on-1 slot is free (BR-32 default)
    }

    const coach = await this.prisma.coaches.findUniqueOrThrow({ where: { id: coachId } });
    if (coach.user_id === user.id) throw new AppError('FORBIDDEN', 'You cannot book your own session', 403);
    const cs = await this.coachVerified(coachId, sportCode);
    if (cs?.status !== 'VERIFIED') throw new AppError('COACH_NOT_VERIFIED', 'This coach is not verified for this sport yet', 422);

    if (b.type === 'TRIAL') {
      const used = await this.prisma.bookings.count({ where: { player_id: player.id, coach_id: coachId, sport_code: sportCode, type: 'TRIAL', status: { in: ['HELD', 'CONFIRMED', 'COMPLETED', 'NO_SHOW'] } } });
      if (used) throw new AppError('TRIAL_ALREADY_USED', 'A trial with this coach for this sport was already used', 409);
    }
    const free = price === 0;
    const id = newId();
    try {
      await this.prisma.$transaction(async (tx) => {
        if (session) {
          // serialise seat counting for the batch so parallel trial requests cannot oversell the session
          await tx.$executeRaw`SELECT id FROM batches WHERE id = ${session.batch_id}::uuid FOR UPDATE`;
          const [enrol, trials] = await Promise.all([
            tx.enrolments.findMany({ where: { batch_id: session.batch_id!, status: { in: [...LIVE_ENROLMENT] } }, select: { status: true, hold_expires_at: true } }),
            tx.bookings.count({ where: { session_id: session.id, type: 'TRIAL', OR: [{ status: 'CONFIRMED' }, { status: 'HELD', hold_expires_at: { gt: now } }] } }),
          ]);
          const left = seatsLeft(session.batches.capacity, enrol.map((e) => ({ status: e.status, holdExpiresAt: e.hold_expires_at })), now) - trials;
          if (left <= 0) throw new AppError('SEAT_UNAVAILABLE', 'No seats left in this session', 409);
        } else {
          const taken = await tx.slots.updateMany({ where: { id: slot.id, status: 'OPEN' }, data: { status: free ? 'BOOKED' : 'HELD' } });
          if (taken.count !== 1) throw new AppError('SLOT_UNAVAILABLE', 'This slot was just taken', 409);
        }
        await tx.bookings.create({ data: {
          id, type: b.type, player_id: player.id, booked_by_user_id: user.id, coach_id: coachId, sport_code: sportCode,
          session_id: session?.id ?? null, slot_id: slot?.id ?? null, price_paise: price, status: free ? 'CONFIRMED' : 'HELD',
          hold_expires_at: free ? null : new Date(now.getTime() + holdMin * 60_000), created_at: now,
        } });
        await tx.player_sports.createMany({ data: [{ player_id: player.id, sport_code: sportCode }], skipDuplicates: true }); // D-81: trial adds the sport
        if (free) await this.materialise(tx, id);
      });
    } catch (e: any) {
      if (e?.code === 'P2002') throw new AppError('TRIAL_ALREADY_USED', 'A trial with this coach for this sport was already used', 409);
      throw e;
    }
    if (free) await this.notifyConfirmed(id, startsAt);
    return this.dto(id, user.id);
  }

  /** Creates what a confirmed booking needs: roster entry (batch trial) or a ONE_ON_ONE session (slot). */
  private async materialise(tx: any, bookingId: string) {
    const bk = await tx.bookings.findUniqueOrThrow({ where: { id: bookingId }, include: { slots: true } });
    if (bk.session_id) {
      await tx.session_participants.upsert({
        where: { session_id_player_id: { session_id: bk.session_id, player_id: bk.player_id } }, update: { booking_id: bk.id, is_trial: bk.type === 'TRIAL' },
        create: { session_id: bk.session_id, player_id: bk.player_id, booking_id: bk.id, is_trial: bk.type === 'TRIAL' },
      });
    } else if (bk.slots) {
      const sid = newId();
      await tx.sessions.create({ data: {
        id: sid, kind: 'ONE_ON_ONE', batch_id: null, coach_id: bk.coach_id, sport_code: bk.sport_code, venue_id: bk.slots.venue_id,
        starts_at: bk.slots.starts_at, ends_at: new Date(bk.slots.starts_at.getTime() + bk.slots.duration_min * 60_000),
      } });
      await tx.session_participants.create({ data: { session_id: sid, player_id: bk.player_id, booking_id: bk.id, is_trial: bk.type === 'TRIAL' } });
      await tx.bookings.update({ where: { id: bk.id }, data: { session_id: sid } });
    }
  }

  private async notifyConfirmed(bookingId: string, startsAt: Date) {
    const bk = await this.prisma.bookings.findUniqueOrThrow({ where: { id: bookingId }, include: { players: true, coaches: true } });
    const sport = await this.prisma.sports.findUnique({ where: { code: bk.sport_code } });
    const vars = { player: `${bk.players.first_name} ${bk.players.last_name.charAt(0)}`, what: sport?.name ?? bk.sport_code, when: istDateOf(startsAt) };
    const event = 'TRIAL_BOOKED';
    await this.notifications.notify({ userId: bk.booked_by_user_id, event, vars: { ...vars, what: `${vars.what} ${bk.type === 'TRIAL' ? 'trial' : '1-on-1'}` }, deepLink: `khelveer://bookings/${bk.id}` });
    await this.notifications.notify({ userId: bk.coaches.user_id, event: 'TRIAL_BOOKED_COACH', vars: { ...vars, what: `${vars.what} ${bk.type === 'TRIAL' ? 'trial' : '1-on-1'}` }, deepLink: `khelveer://bookings/${bk.id}` });
  }

  /** Called by the payments flow once the gateway webhook confirms capture (BE-24), or directly for free bookings. */
  async confirm(bookingId: string): Promise<void> {
    const now = this.clock.now();
    const bk = await this.prisma.bookings.findUnique({ where: { id: bookingId }, include: { slots: true, sessions: true } });
    if (!bk) throw new AppError('NOT_FOUND', 'Booking not found', 404);
    if (bk.status === 'CONFIRMED') return; // idempotent
    if (bk.status !== 'HELD' || (bk.hold_expires_at && bk.hold_expires_at <= now)) throw new AppError('HOLD_EXPIRED', 'The booking hold expired', 409);
    await this.prisma.$transaction(async (tx) => {
      const up = await tx.bookings.updateMany({ where: { id: bookingId, status: 'HELD' }, data: { status: 'CONFIRMED', hold_expires_at: null } });
      if (up.count !== 1) return;
      if (bk.slot_id) await tx.slots.update({ where: { id: bk.slot_id }, data: { status: 'BOOKED' } });
      await this.materialise(tx, bookingId);
    });
    await this.notifyConfirmed(bookingId, bk.sessions?.starts_at ?? bk.slots!.starts_at);
  }

  async get(user: AuthUser, id: string) {
    await this.expireHolds();
    const bk = await this.prisma.bookings.findUnique({ where: { id }, include: { coaches: true } });
    if (!bk) throw new AppError('NOT_FOUND', 'Booking not found', 404);
    const isBooker = bk.booked_by_user_id === user.id;
    const isCoach = bk.coaches.user_id === user.id;
    const isAdmin = user.roles.includes('PLATFORM_ADMIN');
    if (!isBooker && !isCoach && !isAdmin) throw new AppError('NOT_FOUND', 'Booking not found', 404);
    return this.dto(id, user.id);
  }

  /** Student/parent: any time before start (full refund eligibility >= 12 h before). Coach: any time with notice. */
  async cancel(user: AuthUser, id: string, body: unknown) {
    const b = parse(cancelSchema, body) ?? {};
    await this.expireHolds();
    const bk = await this.prisma.bookings.findUnique({ where: { id }, include: { coaches: true, sessions: true, slots: true, players: true } });
    if (!bk) throw new AppError('NOT_FOUND', 'Booking not found', 404);
    const byCoach = bk.coaches.user_id === user.id;
    if (!byCoach && bk.booked_by_user_id !== user.id) throw new AppError('NOT_FOUND', 'Booking not found', 404);
    if (bk.status !== 'HELD' && bk.status !== 'CONFIRMED') throw new AppError('CONFLICT', `A ${bk.status} booking cannot be cancelled`, 409);
    const now = this.clock.now();
    const startsAt = bk.sessions?.starts_at ?? bk.slots!.starts_at;
    if (startsAt <= now) throw new AppError('CONFLICT', 'This session has already started', 409);
    const hoursBefore = (startsAt.getTime() - now.getTime()) / 3_600_000;
    const refundEligible = bk.price_paise > 0 && (byCoach || hoursBefore >= FULL_REFUND_HOURS);

    await this.prisma.$transaction(async (tx) => {
      const up = await tx.bookings.updateMany({ where: { id, status: { in: ['HELD', 'CONFIRMED'] } }, data: { status: byCoach ? 'CANCELLED_BY_COACH' : 'CANCELLED_BY_STUDENT', hold_expires_at: null } });
      if (up.count !== 1) throw new AppError('CONFLICT', 'Booking already changed', 409);
      if (bk.slot_id) await tx.slots.update({ where: { id: bk.slot_id }, data: { status: byCoach ? 'CANCELLED' : 'OPEN' } });
      if (bk.session_id) {
        if (bk.sessions!.kind === 'ONE_ON_ONE') {
          await tx.session_participants.deleteMany({ where: { session_id: bk.session_id } });
          await tx.sessions.update({ where: { id: bk.session_id }, data: { status: 'CANCELLED', cancel_reason: b.reason ?? (byCoach ? 'Cancelled by coach' : 'Cancelled by student') } });
        } else {
          await tx.session_participants.deleteMany({ where: { booking_id: id } });
        }
      }
    });
    const sameDay = istDateOf(startsAt) === istDateOf(now);
    if (byCoach) {
      await this.notifications.notify({ userId: bk.booked_by_user_id, event: 'BOOKING_CANCELLED_BY_COACH', title: 'Booking cancelled by your coach', body: b.reason ?? 'Your coach cancelled this booking.', deepLink: `khelveer://bookings/${id}`, sameDay });
    } else {
      await this.notifications.notify({ userId: bk.coaches.user_id, event: 'BOOKING_CANCELLED', title: 'Booking cancelled', body: `${bk.players.first_name} ${bk.players.last_name.charAt(0)} cancelled a booking on ${istDateOf(startsAt)}.`, deepLink: `khelveer://bookings/${id}` });
    }
    if (refundEligible) await Hooks.emit('booking.cancelled', id); // paid booking: refund goes out (BE-26)
    const out: any = await this.dto(id, user.id);
    out.refundEligible = refundEligible;
    return out;
  }

  async dto(id: string, viewerUserId: string) {
    const bk = await this.prisma.bookings.findUniqueOrThrow({
      where: { id },
      include: { coaches: true, slots: true, sessions: { include: { venues: true, batches: true } }, players: { include: { cities: true, player_sports: true } } },
    });
    const [pdto] = await this.players.dtos([bk.players]);
    const ownerView = bk.booked_by_user_id === viewerUserId || bk.players.owner_user_id === viewerUserId;
    const c = bk.coaches;
    const s = bk.sessions;
    return {
      id: bk.id, type: bk.type, status: bk.status,
      player: ownerView ? pdto : PlayersService.coachView(pdto),
      coach: { id: c.id, displayName: c.display_name, initials: c.display_name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase(), photoUrl: c.photo_key ? await this.storage.presignGet(c.photo_key) : null },
      sportCode: bk.sport_code,
      ...(s ? { session: {
        id: s.id, kind: s.kind, batchId: s.batch_id, title: s.batches?.title ?? '1-on-1 session', sportCode: s.sport_code,
        venue: { id: s.venues.id, name: s.venues.name, lat: Number(s.venues.lat), lng: Number(s.venues.lng) },
        startsAt: s.starts_at.toISOString(), endsAt: s.ends_at.toISOString(), status: s.status, cancelReason: s.cancel_reason ?? null,
      } } : {}),
      ...(bk.slots ? { slot: { id: bk.slots.id, sportCode: bk.slots.sport_code, venueId: bk.slots.venue_id, startsAt: bk.slots.starts_at.toISOString(), durationMin: bk.slots.duration_min, pricePaise: bk.slots.price_paise, status: bk.slots.status, repeatGroupId: bk.slots.repeat_group_id ?? null } } : {}),
      pricePaise: bk.price_paise,
      holdExpiresAt: bk.hold_expires_at?.toISOString() ?? null,
    };
  }
}

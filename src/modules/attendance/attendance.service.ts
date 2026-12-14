import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { AppConfig } from '../../common/app-config.service';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock } from '../../common/clock';
import { env } from '../../common/env';
import { Hooks } from '../../common/hooks';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { istDateOf } from '../../domain/time';
import { SessionsService } from '../batches/sessions.service';
import { BookingsService } from '../bookings/bookings.service';
import { dateStr } from '../me/presenters';
import { NotificationsService } from '../notifications/notifications.service';

const MIN = 60_000;
const OPEN_BEFORE_MIN = 30; const CLOSE_AFTER_H = 24;           // BR-44 marking window
const QR_BEFORE_MIN = 15; const QR_AFTER_MIN = 30;              // BR-45 QR window
const entriesSchema = z.object({
  entries: z.array(z.object({ playerId: z.string().uuid(), status: z.enum(['PRESENT', 'ABSENT', 'EXCUSED']) })).min(1).max(200),
});
const checkinSchema = z.object({ token: z.string().min(10).max(300), playerId: z.string().uuid() });
const cancelSchema = z.object({ reason: z.string().trim().min(3).max(300) });

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly notifications: NotificationsService,
    private readonly sessions: SessionsService,
    private readonly bookings: BookingsService,
  ) {}

  // ---------- access ----------
  private async load(user: AuthUser, sessionId: string, opts: { allowAdmin?: boolean } = { allowAdmin: true }) {
    const s = await this.prisma.sessions.findUnique({ where: { id: sessionId }, include: { venues: true, batches: true, coaches: true } });
    const admin = !!opts.allowAdmin && user.roles.includes('PLATFORM_ADMIN');
    if (!s || !(s.coaches.user_id === user.id || admin)) throw new AppError('NOT_FOUND', 'Session not found', 404);
    return { s, admin };
  }

  private window(s: { starts_at: Date; ends_at: Date }, now: Date) {
    return now.getTime() >= s.starts_at.getTime() - OPEN_BEFORE_MIN * MIN && now.getTime() <= s.ends_at.getTime() + CLOSE_AFTER_H * 3_600_000;
  }

  // ---------- roster ----------
  async roster(user: AuthUser, sessionId: string) {
    const { s } = await this.load(user, sessionId);
    return this.rosterDto(s);
  }

  private async rosterDto(s: any) {
    const now = this.clock.now();
    const parts = await this.prisma.session_participants.findMany({ where: { session_id: s.id }, include: { players: true } });
    const att = await this.prisma.attendance.findMany({ where: { session_id: s.id } });
    const entries = parts.map((p) => {
      const a = att.find((x) => x.player_id === p.player_id);
      const first = p.players.first_name; const last = p.players.last_name;
      return {
        playerId: p.player_id, displayName: `${first} ${last.charAt(0)}`, initials: `${first.charAt(0)}${last.charAt(0)}`.toUpperCase(),
        age: ageOn(dateStr(p.players.dob), now), isTrial: p.is_trial, status: a?.status ?? null, source: a?.source ?? null,
      };
    }).sort((a, b) => a.displayName.localeCompare(b.displayName));
    return {
      session: {
        id: s.id, kind: s.kind, batchId: s.batch_id, title: s.batches?.title ?? '1-on-1 session', sportCode: s.sport_code,
        venue: { id: s.venues.id, name: s.venues.name, lat: Number(s.venues.lat), lng: Number(s.venues.lng) },
        startsAt: s.starts_at.toISOString(), endsAt: s.ends_at.toISOString(), status: s.status, cancelReason: s.cancel_reason ?? null,
      },
      windowOpen: s.status !== 'CANCELLED' && this.window(s, now), entries,
    };
  }

  // ---------- bulk marking (BR-44) ----------
  async mark(user: AuthUser, sessionId: string, body: unknown) {
    const b = parse(entriesSchema, body);
    const { s, admin } = await this.load(user, sessionId);
    const now = this.clock.now();
    if (s.status === 'CANCELLED') throw new AppError('CONFLICT', 'This session was cancelled', 409);
    const isCoach = s.coaches.user_id === user.id;
    if (!this.window(s, now) && !admin) throw new AppError('ATTENDANCE_WINDOW_CLOSED', 'Attendance can be marked from 30 minutes before the session until 24 hours after it ends. Ask an admin to edit it.', 409);
    const parts = await this.prisma.session_participants.findMany({ where: { session_id: sessionId }, include: { players: true } });
    const byPlayer = new Map(parts.map((p) => [p.player_id, p]));
    const bad = b.entries.filter((e) => !byPlayer.has(e.playerId));
    if (bad.length) throw new AppError('VALIDATION_FAILED', 'Some players are not on this session roster', 422, bad.map((e) => ({ field: 'entries.playerId', message: `${e.playerId} is not on the roster` })));
    const last = new Map(b.entries.map((e) => [e.playerId, e.status])); // last write wins inside one request
    const before = await this.prisma.attendance.findMany({ where: { session_id: sessionId, player_id: { in: [...last.keys()] } } });
    const source = isCoach ? 'COACH' : 'ADMIN';
    const changed: { playerId: string; status: string }[] = [];
    await this.prisma.$transaction(async (tx) => {
      for (const [playerId, status] of last) {
        const prev = before.find((x) => x.player_id === playerId);
        await tx.attendance.upsert({
          where: { session_id_player_id: { session_id: sessionId, player_id: playerId } },
          update: { status, source, marked_by_user_id: user.id, marked_at: now },
          create: { session_id: sessionId, player_id: playerId, status, source, marked_by_user_id: user.id, marked_at: now },
        });
        if (prev?.status !== status) { changed.push({ playerId, status }); await this.packageUsage(tx, s.batch_id, playerId, prev?.status ?? null, status); }
        const bookingId = byPlayer.get(playerId)!.booking_id;
        if (bookingId && status !== 'EXCUSED') await tx.bookings.updateMany({ where: { id: bookingId, status: { in: ['CONFIRMED', 'COMPLETED', 'NO_SHOW'] } }, data: { status: status === 'PRESENT' ? 'COMPLETED' : 'NO_SHOW' } });
      }
      if (s.ends_at <= now && s.status === 'SCHEDULED') await tx.sessions.update({ where: { id: sessionId }, data: { status: 'COMPLETED' } });
    });
    await this.audit(user, sessionId, changed, admin && !isCoach);
    await this.notifyParents(s, changed.filter((c) => c.status !== 'EXCUSED'), byPlayer);
    return this.rosterDto(await this.prisma.sessions.findUniqueOrThrow({ where: { id: sessionId }, include: { venues: true, batches: true, coaches: true } }));
  }

  /** D-60: PACKAGE / PER_SESSION enrolments use one session when a player becomes PRESENT; correcting it away from PRESENT gives it back. */
  private async packageUsage(db: Pick<PrismaService, '$executeRaw'>, batchId: string | null, playerId: string, prev: string | null, next: string) {
    if (!batchId) return;
    const delta = next === 'PRESENT' && prev !== 'PRESENT' ? -1 : prev === 'PRESENT' && next !== 'PRESENT' ? 1 : 0;
    if (!delta) return;
    await db.$executeRaw`UPDATE enrolments SET sessions_remaining = GREATEST(0, sessions_remaining + ${delta}), updated_at = now()
      WHERE batch_id = ${batchId}::uuid AND player_id = ${playerId}::uuid AND plan IN ('PACKAGE', 'PER_SESSION')
        AND status IN ('ACTIVE', 'RENEWAL_DUE') AND sessions_remaining IS NOT NULL`;
  }

  private async audit(user: AuthUser, sessionId: string, changed: { playerId: string; status: string }[], byAdmin: boolean) {
    if (byAdmin && changed.length) await this.prisma.audit_log.create({ data: { actor_user_id: user.id, action: 'ATTENDANCE_ADMIN_EDIT', entity_type: 'session', entity_id: sessionId, after: { changed } as any, created_at: this.clock.now() } });
  }

  /** BR-46: a parent hears about PRESENT/ABSENT for a child (category ATTENDANCE, switchable in notification prefs). */
  private async notifyParents(s: any, changed: { playerId: string; status: string }[], byPlayer: Map<string, any>) {
    for (const c of changed) {
      const p = byPlayer.get(c.playerId)!.players;
      let to: string | null = p.owner_user_id;
      if (p.is_self) { // adults are not notified about themselves; a teen's parent is (D-204)
        const link = await this.prisma.parent_links.findFirst({ where: { teen_user_id: p.owner_user_id, status: 'ACTIVE' } });
        to = link?.parent_user_id ?? null;
      }
      if (!to) continue;
      const what = s.batches?.title ?? '1-on-1 session';
      await this.notifications.notify({
        userId: to, event: 'ATTENDANCE_MARKED',
        title: c.status === 'PRESENT' ? `${p.first_name} was marked present` : `${p.first_name} was marked absent`,
        body: `${what} on ${istDateOf(s.starts_at)}.`, deepLink: `khelveer://sessions/${s.id}`,
      });
    }
  }

  // ---------- QR (BR-45) ----------
  private async ttl() { return (await this.cfg.get<number>('QR_TOKEN_TTL_SECONDS', 60)) * 1000; }
  private sig(sessionId: string, bucket: number) { return createHmac('sha256', env.jwtSecret).update(`qr:${sessionId}:${bucket}`).digest('base64url').slice(0, 22); }

  private qrWindow(s: { starts_at: Date; ends_at: Date; status: string }, now: Date) {
    return s.status === 'SCHEDULED' && now.getTime() >= s.starts_at.getTime() - QR_BEFORE_MIN * MIN && now.getTime() <= s.starts_at.getTime() + QR_AFTER_MIN * MIN;
  }

  async qr(user: AuthUser, sessionId: string) {
    const { s } = await this.load(user, sessionId, { allowAdmin: false });
    const now = this.clock.now();
    if (!this.qrWindow(s, now)) throw new AppError('ATTENDANCE_WINDOW_CLOSED', 'The QR code is available from 15 minutes before to 30 minutes after the session starts', 409);
    const ttl = await this.ttl();
    const bucket = Math.floor(now.getTime() / ttl);
    const [expected, checkedIn] = await Promise.all([
      this.prisma.session_participants.count({ where: { session_id: sessionId } }),
      this.prisma.attendance.count({ where: { session_id: sessionId, status: 'PRESENT' } }),
    ]);
    return { token: `${sessionId}.${bucket}.${this.sig(sessionId, bucket)}`, expiresAt: new Date((bucket + 1) * ttl).toISOString(), checkedIn, expected };
  }

  /** A student or parent scans the coach's QR for one of their players. */
  async checkin(user: AuthUser, body: unknown) {
    const b = parse(checkinSchema, body);
    const parts = b.token.split('.');
    if (parts.length !== 3 || !/^[0-9a-f-]{36}$/.test(parts[0]) || !/^\d+$/.test(parts[1])) throw new AppError('VALIDATION_FAILED', 'Not a KhelVeer QR code', 400, [{ field: 'token', message: 'malformed' }]);
    const [sessionId, bucketStr, given] = parts; const bucket = Number(bucketStr);
    const good = Buffer.from(this.sig(sessionId, bucket)); const got = Buffer.from(given);
    if (good.length !== got.length || !timingSafeEqual(good, got)) throw new AppError('VALIDATION_FAILED', 'Not a KhelVeer QR code', 400, [{ field: 'token', message: 'invalid signature' }]);
    const now = this.clock.now(); const ttl = await this.ttl();
    if (now.getTime() >= (bucket + 1) * ttl) throw new AppError('QR_EXPIRED', 'This QR code expired. Ask your coach to refresh it.', 410);
    const player = await this.prisma.players.findFirst({ where: { id: b.playerId, owner_user_id: user.id, deleted_at: null } });
    if (!player) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const s = await this.prisma.sessions.findUnique({ where: { id: sessionId } });
    if (!s) throw new AppError('NOT_FOUND', 'Session not found', 404);
    if (!this.qrWindow(s, now)) throw new AppError('ATTENDANCE_WINDOW_CLOSED', 'Check-in is open from 15 minutes before to 30 minutes after the session starts', 409);
    if (!(await this.prisma.session_participants.count({ where: { session_id: sessionId, player_id: player.id } }))) throw new AppError('FORBIDDEN', 'This player is not booked into this session', 403);
    const prev = await this.prisma.attendance.findUnique({ where: { session_id_player_id: { session_id: sessionId, player_id: player.id } } });
    if (prev && prev.source !== 'QR') {
      if (prev.status === 'PRESENT') return { sessionId, playerId: player.id, status: 'PRESENT', checkedInAt: prev.marked_at.toISOString() };
      throw new AppError('CONFLICT', 'Your coach already marked attendance for this session', 409);
    }
    const row = await this.prisma.attendance.upsert({
      where: { session_id_player_id: { session_id: sessionId, player_id: player.id } },
      update: {}, create: { session_id: sessionId, player_id: player.id, status: 'PRESENT', source: 'QR', marked_by_user_id: user.id, marked_at: now },
    });
    if (!prev) await this.packageUsage(this.prisma, s.batch_id, player.id, null, 'PRESENT');
    const part = await this.prisma.session_participants.findUnique({ where: { session_id_player_id: { session_id: sessionId, player_id: player.id } } });
    if (part?.booking_id) await this.prisma.bookings.updateMany({ where: { id: part.booking_id, status: 'CONFIRMED' }, data: { status: 'COMPLETED' } });
    return { sessionId, playerId: player.id, status: 'PRESENT', checkedInAt: row.marked_at.toISOString() };
  }

  // ---------- coach cancels a session (BR-17) ----------
  async cancel(user: AuthUser, sessionId: string, body: unknown) {
    const b = parse(cancelSchema, body);
    const { s } = await this.load(user, sessionId, { allowAdmin: false });
    if (s.status !== 'SCHEDULED') throw new AppError('CONFLICT', `A ${s.status.toLowerCase()} session cannot be cancelled`, 409);
    if (s.starts_at <= this.clock.now()) throw new AppError('CONFLICT', 'This session has already started', 409);
    if (s.kind === 'ONE_ON_ONE') {
      const bk = await this.prisma.bookings.findFirst({ where: { session_id: sessionId, status: { in: ['HELD', 'CONFIRMED'] } } });
      if (bk) await this.bookings.cancel(user, bk.id, { reason: b.reason });
      else await this.sessions.cancelSessions([sessionId], b.reason);
    } else {
      await this.sessions.cancelSessions([sessionId], b.reason);
      const trials = await this.prisma.bookings.findMany({ where: { session_id: sessionId, status: { in: ['HELD', 'CONFIRMED'] } }, select: { id: true, price_paise: true } });
      for (const t of trials) {
        await this.prisma.bookings.updateMany({ where: { id: t.id, status: { in: ['HELD', 'CONFIRMED'] } }, data: { status: 'CANCELLED_BY_COACH', hold_expires_at: null } });
        if (t.price_paise > 0) await Hooks.emit('booking.cancelled', t.id);
      }
    }
    await this.prisma.audit_log.create({ data: { actor_user_id: user.id, action: 'SESSION_CANCELLED', entity_type: 'session', entity_id: sessionId, after: { reason: b.reason }, created_at: this.clock.now() } });
    return (await this.rosterDto(await this.prisma.sessions.findUniqueOrThrow({ where: { id: sessionId }, include: { venues: true, batches: true, coaches: true } }))).session;
  }

  /** Job (every 15 min): sessions that ended are COMPLETED. */
  async completeEnded(opts: { batchId?: string } = {}) {
    const r = await this.prisma.sessions.updateMany({ where: { status: 'SCHEDULED', ends_at: { lt: this.clock.now() }, ...(opts.batchId ? { batch_id: opts.batchId } : {}) }, data: { status: 'COMPLETED' } });
    return r.count;
  }
}

import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { PAYMENT_GATEWAY, PaymentGateway } from '../../adapters/payments/payment-gateway';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { Hooks } from '../../common/hooks';
import { PrismaService } from '../../common/prisma.service';

const DAY = 86_400_000;
export const PURGE_AFTER_DAYS = 30;

/** DPDP: data export, effects of a deletion request / consent withdrawal (BR-40), and the purge job that anonymises after 30 days. */
@Injectable()
export class DpdpService implements OnModuleInit {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway) {}

  onModuleInit() {
    Hooks.on('account.deletion_requested', 'dpdp', (userId) => this.onDeletionRequested(userId));
    Hooks.on('consent.withdrawn', 'dpdp', (playerId) => this.onConsentWithdrawn(playerId));
  }

  // ---------- export (data principal right) ----------
  async exportData(user: AuthUser) {
    const id = user.id;
    const u = await this.prisma.users.findUniqueOrThrow({ where: { id }, include: { user_roles: true, cities: true } });
    const players = await this.prisma.players.findMany({ where: { owner_user_id: id }, include: { player_sports: true } });
    const pids = players.map((p) => p.id);
    const [consents, enrolments, bookings, payments, attendance, assessments, reviews, messages, notifications, prefs, reports] = await Promise.all([
      this.prisma.consents.findMany({ where: { player_id: { in: pids } }, orderBy: { created_at: 'asc' } }),
      this.prisma.enrolments.findMany({ where: { player_id: { in: pids } }, include: { batches: { select: { title: true, sport_code: true } } } }),
      this.prisma.bookings.findMany({ where: { player_id: { in: pids } } }),
      this.prisma.payments.findMany({ where: { payer_user_id: id }, include: { refunds: true, invoices: true } }),
      this.prisma.attendance.findMany({ where: { player_id: { in: pids } }, include: { sessions: { select: { starts_at: true, sport_code: true } } } }),
      this.prisma.assessments.findMany({ where: { player_id: { in: pids } }, include: { assessment_scores: true } }),
      this.prisma.reviews.findMany({ where: { author_user_id: id } }),
      this.prisma.chat_messages.findMany({ where: { sender_user_id: id }, orderBy: { created_at: 'asc' } }),
      this.prisma.notifications.findMany({ where: { user_id: id }, orderBy: { created_at: 'desc' }, take: 500 }),
      this.prisma.notification_prefs.findMany({ where: { user_id: id } }),
      this.prisma.reports.findMany({ where: { reporter_user_id: id } }),
    ]);
    const d = (x: Date | null) => (x ? x.toISOString() : null);
    return {
      exportedAt: this.clock.now().toISOString(),
      account: { id: u.id, phone: u.phone_e164, name: u.name, email: u.email, language: u.language, city: u.cities?.name ?? null, roles: u.user_roles.map((r) => r.role), whatsappOptIn: u.whatsapp_opt_in, kycStatus: u.kyc_status, createdAt: d(u.created_at) },
      players: players.map((p) => ({ id: p.id, isSelf: p.is_self, firstName: p.first_name, lastName: p.last_name, dob: p.dob.toISOString().slice(0, 10), gender: p.gender, heightCm: p.height_cm, weightKg: p.weight_kg, sports: p.player_sports.map((s) => ({ sportCode: s.sport_code, level: s.level, attributes: s.attributes })) })),
      consents: consents.map((c) => ({ playerId: c.player_id, type: c.type, granted: c.granted, textVersion: c.text_version, method: c.method, at: d(c.created_at) })),
      enrolments: enrolments.map((e) => ({ id: e.id, playerId: e.player_id, batch: e.batches.title, sportCode: e.batches.sport_code, status: e.status, plan: e.plan, cycleStart: e.cycle_start?.toISOString().slice(0, 10) ?? null, cycleEnd: e.cycle_end?.toISOString().slice(0, 10) ?? null })),
      bookings: bookings.map((b) => ({ id: b.id, playerId: b.player_id, type: b.type, status: b.status, createdAt: d(b.created_at) })),
      payments: payments.map((p) => ({ id: p.id, amountPaise: p.amount_paise, status: p.status, purpose: p.purpose, capturedAt: d(p.captured_at), invoiceNumbers: p.invoices ? [p.invoices.number] : [], refundsPaise: p.refunds.filter((r) => r.status === 'PROCESSED').map((r) => r.approved_paise) })),
      attendance: attendance.map((a) => ({ playerId: a.player_id, status: a.status, sportCode: a.sessions.sport_code, sessionStart: d(a.sessions.starts_at) })),
      assessments: assessments.map((a) => ({ playerId: a.player_id, sportCode: a.sport_code, month: a.period_month.toISOString().slice(0, 10), note: a.note, scores: a.assessment_scores.map((s) => ({ skillCode: s.skill_code, score: s.score })) })),
      reviews: reviews.map((r) => ({ id: r.id, stars: r.stars, tags: r.tags, body: r.body, createdAt: d(r.created_at) })),
      chatMessages: messages.map((m) => ({ threadId: m.thread_id, body: m.body, createdAt: d(m.created_at) })),
      notifications: notifications.map((n) => ({ event: n.event, title: n.title, body: n.body, createdAt: d(n.created_at) })),
      notificationPrefs: prefs.map((p) => ({ category: p.category, enabled: p.enabled })),
      reports: reports.map((r) => ({ targetType: r.target_type, reason: r.reason, status: r.status, createdAt: d(r.created_at) })),
    };
  }

  // ---------- effects ----------
  /** Stop everything that touches the person or their children: AutoPay, running enrolments (end at cycle end), open requests, coach listings. */
  private async stopActivity(playerIds: string[], now: Date) {
    const enr = await this.prisma.enrolments.findMany({ where: { player_id: { in: playerIds }, status: { in: ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'WAITLISTED', 'OFFERED'] } } });
    for (const e of enr) {
      if (e.autopay_mandate_id) await this.gateway.cancelMandate(e.autopay_mandate_id).catch(() => undefined);
      if (['ACTIVE', 'RENEWAL_DUE'].includes(e.status)) await this.prisma.enrolments.update({ where: { id: e.id }, data: { ends_at_cycle_end: true, autopay_mandate_id: null, updated_at: now } });
      else await this.prisma.enrolments.update({ where: { id: e.id }, data: { status: 'CANCELLED', waitlist_position: null, updated_at: now } });
    }
    await this.prisma.bookings.updateMany({ where: { player_id: { in: playerIds }, status: 'HELD' }, data: { status: 'CANCELLED_BY_STUDENT' } });
    return enr.length;
  }

  async onDeletionRequested(userId: string) {
    const now = this.clock.now();
    const players = await this.prisma.players.findMany({ where: { owner_user_id: userId }, select: { id: true } });
    await this.stopActivity(players.map((p) => p.id), now);
    const coach = await this.prisma.coaches.findUnique({ where: { user_id: userId } });
    if (coach) await this.prisma.coach_sports.updateMany({ where: { coach_id: coach.id, status: 'VERIFIED' }, data: { status: 'SUSPENDED' } }); // off search and leaderboards
    await this.prisma.devices.deleteMany({ where: { user_id: userId } });
  }

  /** BR-40: DATA_PROCESSING withdrawn -> running enrolments end at cycle end; child data deleted after 30 days (see purgeDue). */
  async onConsentWithdrawn(playerId: string) {
    const now = this.clock.now();
    await this.stopActivity([playerId], now);
    await this.prisma.audit_log.create({ data: { actor_user_id: null, action: 'CHILD_DELETION_SCHEDULED', entity_type: 'player', entity_id: playerId, after: { purgeAfterDays: PURGE_AFTER_DAYS } as any, created_at: now } });
  }

  // ---------- purge job (daily) ----------
  async purgeDue(opts: { userId?: string; playerId?: string } = {}) {
    const now = this.clock.now(); const cutoff = new Date(now.getTime() - PURGE_AFTER_DAYS * DAY);
    let accounts = 0; let children = 0;
    // children whose DATA_PROCESSING consent is still withdrawn 30 days after the withdrawal
    const sched = opts.userId ? [] : await this.prisma.audit_log.findMany({ where: { action: 'CHILD_DELETION_SCHEDULED', created_at: { lte: cutoff }, ...(opts.playerId ? { entity_id: opts.playerId } : {}) } });
    for (const s of sched) {
      const p = await this.prisma.players.findUnique({ where: { id: s.entity_id } });
      if (!p || p.deleted_at) continue;
      const latest = await this.prisma.consents.findFirst({ where: { player_id: p.id, type: 'DATA_PROCESSING' }, orderBy: { created_at: 'desc' } });
      if (latest?.granted) continue; // re-granted since
      await this.purgePlayer(p.id, now); children++;
    }
    const users = opts.playerId ? [] : await this.prisma.users.findMany({ where: { deleted_at: { lte: cutoff }, NOT: { phone_e164: { startsWith: 'X' } }, ...(opts.userId ? { id: opts.userId } : {}) } });
    for (const u of users) { children += await this.purgeUser(u.id, now); accounts++; }
    // D-207: a teen whose parent revoked consent is purged like a deleted account after 30 days
    const revoked = opts.playerId ? [] : await this.prisma.parent_links.findMany({ where: { status: 'REVOKED', revoked_at: { lte: cutoff }, ...(opts.userId ? { teen_user_id: opts.userId } : {}) } });
    for (const l of revoked) {
      const t = await this.prisma.users.findUnique({ where: { id: l.teen_user_id } });
      if (!t || t.phone_e164.startsWith('X')) continue;
      children += await this.purgeUser(t.id, now); accounts++;
    }
    return { accounts, children };
  }

  private async purgePlayer(playerId: string, now: Date) {
    await this.prisma.$transaction([
      this.prisma.assessment_scores.deleteMany({ where: { assessments: { player_id: playerId } } }),
      this.prisma.assessments.deleteMany({ where: { player_id: playerId } }),
      this.prisma.player_badges.deleteMany({ where: { player_id: playerId } }),
      this.prisma.player_ratings.deleteMany({ where: { player_id: playerId } }),
      this.prisma.player_sports.deleteMany({ where: { player_id: playerId } }),
      // attendance rows stay for the coach's session records but no longer point to a named person
      this.prisma.players.update({ where: { id: playerId }, data: { first_name: 'Deleted', last_name: 'Player', avatar_key: null, height_cm: null, weight_kg: null, deleted_at: now, updated_at: now } }),
      this.prisma.audit_log.create({ data: { actor_user_id: null, action: 'PLAYER_PURGED', entity_type: 'player', entity_id: playerId, created_at: now } }),
    ]);
  }

  private async purgeUser(userId: string, now: Date): Promise<number> {
    const players = await this.prisma.players.findMany({ where: { owner_user_id: userId, deleted_at: null }, select: { id: true } });
    for (const p of players) await this.purgePlayer(p.id, now);
    const coach = await this.prisma.coaches.findUnique({ where: { user_id: userId } });
    await this.prisma.$transaction([
      ...(coach ? [this.prisma.coaches.update({ where: { id: coach.id }, data: { display_name: 'Former coach', bio: null, photo_key: null, gstin: null, payout_ref: null, payout_masked: null, payout_verified: false } })] : []),
      this.prisma.chat_messages.updateMany({ where: { sender_user_id: userId }, data: { body: '[message deleted]', image_key: null } }),
      this.prisma.devices.deleteMany({ where: { user_id: userId } }),
      this.prisma.notifications.deleteMany({ where: { user_id: userId } }),
      this.prisma.notification_prefs.deleteMany({ where: { user_id: userId } }),
      this.prisma.refresh_tokens.deleteMany({ where: { user_id: userId } }),
      this.prisma.uploads.deleteMany({ where: { owner_user_id: userId } }),
      // invoices and payments stay (tax law); the account itself loses every identifier
      this.prisma.users.update({ where: { id: userId }, data: { phone_e164: `X${userId.replace(/-/g, '').slice(0, 14)}`, name: null, email: null, avatar_key: null, kyc_ref: null, whatsapp_opt_in: false, updated_at: now } }),
      this.prisma.audit_log.create({ data: { actor_user_id: null, action: 'ACCOUNT_PURGED', entity_type: 'user', entity_id: userId, created_at: now } }),
    ]);
    return players.length;
  }
}

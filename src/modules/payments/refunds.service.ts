import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { PAYMENT_GATEWAY, PaymentGateway } from '../../adapters/payments/payment-gateway';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { Hooks } from '../../common/hooks';
import { newId } from '../../common/ids';
import { buildPage, parsePage } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { closureRefund, refundQuote } from '../../domain/refund';
import { istDateOf } from '../../domain/time';
import { SessionsService } from '../batches/sessions.service';
import { EnrolmentsService } from '../enrolments/enrolments.service';
import { NotificationsService } from '../notifications/notifications.service';

const COACH_WINDOW_HOURS = 48;
const STATUSES = ['REQUESTED', 'PENDING_COACH', 'PENDING_ADMIN', 'APPROVED', 'REJECTED', 'PROCESSED', 'FAILED'] as const;
const requestSchema = z.object({ enrolmentId: z.string().uuid(), reason: z.string().trim().max(300).optional() });
const decisionSchema = z.object({ approve: z.boolean(), approvedPaise: z.number().int().min(1).optional(), note: z.string().trim().max(300).optional() });
const listSchema = z.object({ status: z.enum(STATUSES).optional() });
const OPEN = ['REQUESTED', 'PENDING_COACH', 'PENDING_ADMIN', 'APPROVED', 'PROCESSED'] as const;
const inr = (p: number) => `Rs ${(p / 100).toFixed(2)}`;

@Injectable()
export class RefundsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly notifications: NotificationsService,
    private readonly enrolments: EnrolmentsService,
    private readonly sessions: SessionsService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  onModuleInit() {
    Hooks.on('batch.closed', 'refunds', (id) => this.refundClosedBatch(id));
    Hooks.on('booking.cancelled', 'refunds', (id) => this.refundBooking(id));
  }

  // ---------- quote ----------
  private async refundable(user: AuthUser | null, enrolmentId: string) {
    const e = await this.prisma.enrolments.findUnique({ where: { id: enrolmentId }, include: { players: true, batches: true } });
    if (!e || (user && e.players.owner_user_id !== user.id)) throw new AppError('NOT_FOUND', 'Enrolment not found', 404);
    const payment = await this.prisma.payments.findFirst({ where: { enrolment_id: enrolmentId, status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } }, orderBy: { captured_at: 'desc' } });
    return { e, payment };
  }

  /** Sessions this enrolment was expected at in the current cycle (cancelled ones do not count). */
  private async sessionCounts(enrolmentId: string) {
    const now = this.clock.now();
    const rows = await this.prisma.session_participants.findMany({ where: { enrolment_id: enrolmentId, is_trial: false, sessions: { status: { not: 'CANCELLED' } } }, select: { sessions: { select: { ends_at: true } } } });
    return { inCycle: rows.length, held: rows.filter((r) => r.sessions.ends_at <= now).length };
  }

  private async compute(e: { id: string; cycle_start: Date | null; status: string }, amount: number) {
    const { inCycle, held } = await this.sessionCounts(e.id);
    const today = istDateOf(this.clock.now());
    const start = e.cycle_start ? e.cycle_start.toISOString().slice(0, 10) : today;
    const days = Math.round((new Date(`${today}T00:00:00Z`).getTime() - new Date(`${start}T00:00:00Z`).getTime()) / 86_400_000);
    return { ...refundQuote({ feePaise: amount, daysIntoCycle: days, sessionsInCycle: inCycle, sessionsHeld: held }), inCycle, held, days, prorata: inCycle ? Math.round((amount * Math.max(0, inCycle - held)) / inCycle) : amount };
  }

  async quote(user: AuthUser, enrolmentId: string) {
    const { e, payment } = await this.refundable(user, enrolmentId);
    if (!payment || !['ACTIVE', 'RENEWAL_DUE'].includes(e.status)) {
      return { eligible: false, amountPaise: 0, rule: 'AFTER_7_DAYS_NEEDS_APPROVAL', explanation: payment ? `This enrolment is ${e.status.toLowerCase()}, so there is nothing to refund.` : 'No payment was made for this enrolment.' };
    }
    const q = await this.compute(e, payment.amount_paise);
    const explanation = q.rule === 'BEFORE_START_FULL' ? 'Your cycle has not started yet, so you get a full refund.'
      : q.eligible ? `Within the first 7 days: ${q.inCycle - q.held} of ${q.inCycle} sessions are still to come, so you get ${inr(q.amountPaise)}.`
      : 'More than 7 days into the cycle. You can still ask, and your coach or our team will review the request.';
    return { eligible: q.eligible && q.amountPaise > 0, amountPaise: q.amountPaise, rule: q.rule, explanation };
  }

  // ---------- request ----------
  async request(user: AuthUser, body: unknown) {
    const b = parse(requestSchema, body);
    const { e, payment } = await this.refundable(user, b.enrolmentId);
    if (!payment || !['ACTIVE', 'RENEWAL_DUE'].includes(e.status)) throw new AppError('REFUND_NOT_ALLOWED', 'There is no refundable payment for this enrolment', 422);
    if (await this.prisma.refunds.count({ where: { payment_id: payment.id, status: { in: [...OPEN] } } })) throw new AppError('REFUND_NOT_ALLOWED', 'A refund for this payment is already in progress or done', 409);
    const q = await this.compute(e, payment.amount_paise);
    const auto = q.eligible && q.amountPaise > 0;
    const id = newId(); const now = this.clock.now();
    await this.prisma.refunds.create({ data: {
      id, payment_id: payment.id, requested_by_user_id: user.id, computed_paise: q.amountPaise, approved_paise: auto ? q.amountPaise : null,
      status: auto ? 'APPROVED' : 'PENDING_COACH', reason: b.reason ?? null, created_at: now, updated_at: now,
    } });
    if (auto) await this.process(id);
    else {
      const batch = await this.prisma.batches.findUniqueOrThrow({ where: { id: e.batch_id }, include: { coaches: true } });
      await this.notifications.notify({ userId: batch.coaches.user_id, event: 'REFUND_REQUESTED', title: 'Refund request', body: `A student asked for a refund for ${e.batches.title}. Decide within ${COACH_WINDOW_HOURS} hours.`, deepLink: `khelveer://refunds/${id}` });
    }
    return this.dto(id);
  }

  // ---------- gateway ----------
  /** APPROVED -> gateway -> PROCESSED (or FAILED). Idempotent: only an APPROVED row is claimed. */
  async process(refundId: string): Promise<void> {
    const claimed = await this.prisma.refunds.updateMany({ where: { id: refundId, status: 'APPROVED' }, data: { status: 'PROCESSED', updated_at: this.clock.now() } });
    if (claimed.count !== 1) return;
    const r = await this.prisma.refunds.findUniqueOrThrow({ where: { id: refundId }, include: { payments: true } });
    const amount = r.approved_paise ?? r.computed_paise;
    try {
      const g = await this.gateway.refund(r.payments.gateway_payment_id ?? r.payments.id, amount, r.id);
      await this.prisma.refunds.update({ where: { id: r.id }, data: { gateway_refund_id: g.refundId } });
    } catch {
      await this.prisma.refunds.update({ where: { id: r.id }, data: { status: 'FAILED', decision_note: 'Gateway refund failed', updated_at: this.clock.now() } });
      return;
    }
    const done = await this.prisma.refunds.aggregate({ where: { payment_id: r.payment_id, status: 'PROCESSED' }, _sum: { approved_paise: true } });
    await this.prisma.payments.update({ where: { id: r.payment_id }, data: { status: (done._sum.approved_paise ?? 0) >= r.payments.amount_paise ? 'REFUNDED' : 'PARTIALLY_REFUNDED', updated_at: this.clock.now() } });
    await this.notifications.notify({ userId: r.payments.payer_user_id, event: 'REFUND_PROCESSED', title: 'Refund on its way', body: `${inr(amount)} is being refunded to your original payment method.`, deepLink: r.payments.enrolment_id ? `khelveer://enrolments/${r.payments.enrolment_id}` : undefined });
    // a refunded enrolment ends now and frees its seat (AUTO refunds for lost seats and batch-closure refunds keep the enrolment as is)
    if (r.payments.enrolment_id && !['AUTO:', 'BATCH_CLOSED'].some((x) => (r.reason ?? '').startsWith(x))) await this.endEnrolment(r.payments.enrolment_id);
  }

  private async endEnrolment(enrolmentId: string) {
    const e = await this.prisma.enrolments.findUnique({ where: { id: enrolmentId } });
    if (!e || !['ACTIVE', 'RENEWAL_DUE'].includes(e.status)) return;
    if (e.autopay_mandate_id) await this.gateway.cancelMandate(e.autopay_mandate_id).catch(() => undefined);
    await this.prisma.enrolments.update({ where: { id: enrolmentId }, data: { status: 'CANCELLED', autopay_mandate_id: null, updated_at: this.clock.now() } });
    await this.sessions.dropParticipants(enrolmentId);
    await this.enrolments.promote(e.batch_id);
  }

  // ---------- decisions (coach, then admin) ----------
  private async decide(actor: AuthUser, refundId: string, body: unknown, who: 'COACH' | 'ADMIN') {
    const d = parse(decisionSchema, body);
    const r = await this.prisma.refunds.findUnique({ where: { id: refundId }, include: { payments: { include: { coaches: true } } } });
    const mine = who === 'ADMIN' || r?.payments.coaches.user_id === actor.id;
    if (!r || !mine) throw new AppError('NOT_FOUND', 'Refund not found', 404);
    const open = who === 'COACH' ? ['PENDING_COACH'] : ['PENDING_COACH', 'PENDING_ADMIN', 'REQUESTED'];
    if (!open.includes(r.status)) throw new AppError('CONFLICT', `This refund is ${r.status}`, 409);
    const now = this.clock.now();
    if (!d.approve) {
      // a coach "no" goes to the admin for the final word; an admin "no" is final
      const status = who === 'COACH' ? 'PENDING_ADMIN' : 'REJECTED';
      await this.prisma.refunds.update({ where: { id: r.id }, data: { status, decision_note: d.note ?? null, updated_at: now } });
      if (status === 'REJECTED') await this.notifications.notify({ userId: r.payments.payer_user_id, event: 'REFUND_DECISION', title: 'Refund declined', body: d.note ? `Your refund request was declined: ${d.note}` : 'Your refund request was declined.', deepLink: r.payments.enrolment_id ? `khelveer://enrolments/${r.payments.enrolment_id}` : undefined });
    } else {
      const already = await this.prisma.refunds.aggregate({ where: { payment_id: r.payment_id, status: 'PROCESSED' }, _sum: { approved_paise: true } });
      const room = r.payments.amount_paise - (already._sum.approved_paise ?? 0);
      let amount = d.approvedPaise;
      if (amount == null) {
        if (r.computed_paise > 0) amount = r.computed_paise;
        else if (r.payments.enrolment_id) {
          const e = await this.prisma.enrolments.findUniqueOrThrow({ where: { id: r.payments.enrolment_id } });
          amount = (await this.compute(e, r.payments.amount_paise)).prorata;
        } else amount = room;
      }
      if (amount < 1 || amount > room) throw new AppError('VALIDATION_FAILED', `Approved amount must be between 1 and ${room} paise`, 422, [{ field: 'approvedPaise', message: `1..${room}` }]);
      await this.prisma.refunds.update({ where: { id: r.id }, data: { status: 'APPROVED', approved_paise: amount, decision_note: d.note ?? null, updated_at: now } });
      await this.process(r.id);
    }
    await this.prisma.audit_log.create({ data: { actor_user_id: actor.id, action: d.approve ? 'REFUND_APPROVED' : 'REFUND_DECLINED', entity_type: 'refund', entity_id: r.id, before: { status: r.status }, after: { by: who, approve: d.approve, approvedPaise: d.approvedPaise ?? null }, created_at: now } });
    return this.dto(r.id);
  }
  coachDecision(u: AuthUser, id: string, b: unknown) { return this.decide(u, id, b, 'COACH'); }
  adminDecision(u: AuthUser, id: string, b: unknown) { return this.decide(u, id, b, 'ADMIN'); }

  // ---------- lists ----------
  private async page(query: Record<string, any>, where: any) {
    const q = parse(listSchema, query);
    const { limit, cursor } = parsePage(query);
    const rows = await this.prisma.refunds.findMany({
      where: { ...where, ...(q.status ? { status: q.status } : {}), ...(cursor?.t ? { OR: [{ created_at: { lt: new Date(cursor.t) } }, { created_at: new Date(cursor.t), id: { lt: String(cursor.id) } }] } : {}) },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: limit + 1, select: { id: true, created_at: true },
    });
    const p = buildPage(rows, limit, (r) => ({ t: r.created_at.toISOString(), id: r.id }));
    return { items: await Promise.all(p.items.map((r) => this.dto(r.id))), nextCursor: p.nextCursor };
  }
  adminList(query: Record<string, any>) { return this.page(query, {}); }
  async coachList(user: AuthUser, query: Record<string, any>) {
    const coach = await this.prisma.coaches.findUnique({ where: { user_id: user.id } });
    if (!coach) throw new AppError('FORBIDDEN', 'Coach profile required', 403);
    return this.page(query, { payments: { coach_id: coach.id } });
  }

  async dto(id: string) {
    const r = await this.prisma.refunds.findUniqueOrThrow({ where: { id }, include: { payments: { include: { enrolments: { include: { batches: true, players: true } } } } } });
    const e = r.payments.enrolments;
    return {
      id: r.id, paymentId: r.payment_id, computedPaise: r.computed_paise, approvedPaise: r.approved_paise, status: r.status, reason: r.reason, createdAt: r.created_at.toISOString(),
      paymentAmountPaise: r.payments.amount_paise, enrolmentId: r.payments.enrolment_id, batchTitle: e?.batches.title ?? null,
      playerName: e ? `${e.players.first_name} ${e.players.last_name.charAt(0)}` : null, decisionNote: r.decision_note,
    };
  }

  // ---------- automatic refunds ----------
  /** Job (every minute): process APPROVED rows (incl. late-payment refunds from BE-24) and escalate stale coach requests after 48 h. */
  async runPending() {
    const now = this.clock.now();
    const approved = await this.prisma.refunds.findMany({ where: { status: 'APPROVED' }, select: { id: true } });
    for (const a of approved) await this.process(a.id);
    const esc = await this.prisma.refunds.updateMany({ where: { status: 'PENDING_COACH', created_at: { lte: new Date(now.getTime() - COACH_WINDOW_HOURS * 3_600_000) } }, data: { status: 'PENDING_ADMIN', updated_at: now } });
    return { processed: approved.length, escalated: esc.count };
  }

  /** BR-38: the coach closes the batch -> 100% of the unused (cancelled) portion of the current cycle, automatically. */
  async refundClosedBatch(batchId: string) {
    const live = await this.prisma.enrolments.findMany({ where: { batch_id: batchId, status: { in: ['WAITLISTED', 'OFFERED', 'PENDING_PAYMENT'] } }, select: { id: true } });
    for (const w of live) await this.prisma.enrolments.update({ where: { id: w.id }, data: { status: 'CANCELLED', hold_expires_at: null, offer_expires_at: null, waitlist_position: null, updated_at: this.clock.now() } });
    const active = await this.prisma.enrolments.findMany({ where: { batch_id: batchId, status: { in: ['ACTIVE', 'RENEWAL_DUE'] } } });
    let refunded = 0;
    for (const e of active) {
      const payment = await this.prisma.payments.findFirst({ where: { enrolment_id: e.id, status: 'CAPTURED' }, orderBy: { captured_at: 'desc' } });
      if (e.autopay_mandate_id) await this.gateway.cancelMandate(e.autopay_mandate_id).catch(() => undefined);
      await this.prisma.enrolments.update({ where: { id: e.id }, data: { ends_at_cycle_end: true, autopay_mandate_id: null, updated_at: this.clock.now() } });
      if (!payment || await this.prisma.refunds.count({ where: { payment_id: payment.id, reason: 'BATCH_CLOSED' } })) continue;
      const total = await this.prisma.session_participants.count({ where: { enrolment_id: e.id, is_trial: false } });
      const cancelled = await this.prisma.session_participants.count({ where: { enrolment_id: e.id, is_trial: false, sessions: { status: 'CANCELLED' } } });
      const amount = closureRefund(payment.amount_paise, total, cancelled);
      if (amount <= 0) continue;
      const id = newId(); const now = this.clock.now();
      await this.prisma.refunds.create({ data: { id, payment_id: payment.id, computed_paise: amount, approved_paise: amount, status: 'APPROVED', reason: 'BATCH_CLOSED', created_at: now, updated_at: now } });
      await this.process(id);
      refunded++;
    }
    return refunded;
  }

  /** A confirmed, paid booking was cancelled with a refund right (student >= 12 h before, or coach). */
  async refundBooking(bookingId: string) {
    const payment = await this.prisma.payments.findFirst({ where: { booking_id: bookingId, status: 'CAPTURED' } });
    if (!payment || await this.prisma.refunds.count({ where: { payment_id: payment.id, status: { in: [...OPEN] } } })) return;
    const id = newId(); const now = this.clock.now();
    await this.prisma.refunds.create({ data: { id, payment_id: payment.id, computed_paise: payment.amount_paise, approved_paise: payment.amount_paise, status: 'APPROVED', reason: 'BOOKING_CANCELLED', created_at: now, updated_at: now } });
    await this.process(id);
  }
}

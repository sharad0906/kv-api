import { Inject, Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { PAYMENT_GATEWAY, PaymentGateway, GatewayEvent } from '../../adapters/payments/payment-gateway';
import { AppConfig } from '../../common/app-config.service';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { env } from '../../common/env';
import { newId } from '../../common/ids';
import { pctOf } from '../../common/money';
import { buildPage, parsePage } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { RedisService } from '../../common/redis.service';
import { parse } from '../../common/validation';
import { istDateOf } from '../../domain/time';
import { BookingsService } from '../bookings/bookings.service';
import { cycleFor, priceFor, Plan } from '../enrolments/pricing';
import { EnrolmentsService } from '../enrolments/enrolments.service';
import { NotificationsService } from '../notifications/notifications.service';
import { simplePdf } from './pdf';

const orderSchema = z.object({
  enrolmentId: z.string().uuid().optional(),
  bookingId: z.string().uuid().optional(),
  enableAutopay: z.boolean().default(false),
}).superRefine((v, ctx) => {
  if (!!v.enrolmentId === !!v.bookingId) ctx.addIssue({ code: 'custom', path: ['enrolmentId'], message: 'provide exactly one of enrolmentId or bookingId' });
});
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FILE_TTL_SEC = 300;

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly redis: RedisService,
    private readonly enrolments: EnrolmentsService,
    private readonly bookings: BookingsService,
    private readonly notifications: NotificationsService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  // ---------- orders ----------
  async createOrder(user: AuthUser, body: unknown, idemKey: string) {
    const b = parse(orderSchema, body);
    const now = this.clock.now();
    let purpose: 'ENROLMENT' | 'TRIAL' | 'ONE_ON_ONE' | 'RENEWAL'; let coachId: string; let amount: number;
    let autopayMax: number | null = null;
    if (b.enrolmentId) {
      await this.enrolments.expireDue();
      const e = await this.prisma.enrolments.findUnique({ where: { id: b.enrolmentId }, include: { players: true, batches: true } });
      if (!e || e.players.owner_user_id !== user.id) throw new AppError('NOT_FOUND', 'Enrolment not found', 404);
      if (!['PENDING_PAYMENT', 'OFFERED', 'RENEWAL_DUE'].includes(e.status)) {
        throw e.status === 'EXPIRED' ? new AppError('HOLD_EXPIRED', 'The seat hold expired. Enrol again.', 409) : new AppError('CONFLICT', `Nothing to pay: enrolment is ${e.status}`, 409);
      }
      amount = priceFor(e.batches, e.plan as Plan).totalPaise;
      if (amount <= 0) throw new AppError('CONFLICT', 'This enrolment is free', 409);
      purpose = e.status === 'RENEWAL_DUE' ? 'RENEWAL' : 'ENROLMENT'; coachId = e.batches.coach_id;
      if (b.enableAutopay) {
        if (e.plan !== 'MONTHLY') throw new AppError('VALIDATION_FAILED', 'UPI AutoPay is available on monthly plans only', 422, [{ field: 'enableAutopay', message: 'monthly plans only' }]);
        autopayMax = Math.round(amount * 1.2);
      }
    } else {
      await this.bookings.expireHolds();
      const bk = await this.prisma.bookings.findUnique({ where: { id: b.bookingId! } });
      if (!bk || bk.booked_by_user_id !== user.id) throw new AppError('NOT_FOUND', 'Booking not found', 404);
      if (bk.status !== 'HELD') throw bk.status === 'EXPIRED' ? new AppError('HOLD_EXPIRED', 'The booking hold expired', 409) : new AppError('CONFLICT', `Nothing to pay: booking is ${bk.status}`, 409);
      amount = bk.price_paise ?? 0;
      if (amount <= 0) throw new AppError('CONFLICT', 'This booking is free', 409);
      if (b.enableAutopay) throw new AppError('VALIDATION_FAILED', 'AutoPay applies to enrolments only', 422, [{ field: 'enableAutopay', message: 'enrolments only' }]);
      purpose = bk.type === 'TRIAL' ? 'TRIAL' : 'ONE_ON_ONE'; coachId = bk.coach_id;
    }
    const target = b.enrolmentId ? { enrolment_id: b.enrolmentId } : { booking_id: b.bookingId };
    // one open order per target: a retry with a new key resumes it; a failed one starts a fresh order
    const open = await this.prisma.payments.findFirst({ where: { ...target, status: { in: ['CREATED', 'AUTHORIZED'] } }, orderBy: { created_at: 'desc' } });
    if (open) {
      if (open.autopay_requested !== !!autopayMax) await this.prisma.payments.update({ where: { id: open.id }, data: { autopay_requested: !!autopayMax } });
      return this.orderDto(open.id, user, autopayMax);
    }
    if (purpose !== 'RENEWAL' && await this.prisma.payments.count({ where: { ...target, status: 'CAPTURED' } })) throw new AppError('CONFLICT', 'Already paid', 409);

    const id = newId();
    const order = await this.gateway.createOrder(amount, id);
    await this.prisma.payments.create({ data: {
      id, payer_user_id: user.id, purpose, ...target, coach_id: coachId, amount_paise: amount, status: 'CREATED', gateway: 'razorpay',
      gateway_order_id: order.orderId, idempotency_key: `${user.id}:${idemKey}`, autopay_requested: !!autopayMax, created_at: now, updated_at: now,
    } });
    return this.orderDto(id, user, autopayMax, order.keyId);
  }

  private async orderDto(id: string, user: AuthUser, autopayMax: number | null, keyId?: string) {
    const p = await this.prisma.payments.findUniqueOrThrow({ where: { id } });
    const u = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id }, include: { players: { where: { is_self: true }, take: 1 } } });
    const self = u.players[0];
    return {
      paymentId: p.id, gateway: p.gateway, gatewayOrderId: p.gateway_order_id, gatewayKeyId: keyId ?? (await this.gateway.createOrder(p.amount_paise, p.id)).keyId,
      amountPaise: p.amount_paise, currency: 'INR',
      mandate: autopayMax ? { maxAmountPaise: autopayMax, frequency: 'MONTHLY' } : null,
      prefill: { name: self ? `${self.first_name} ${self.last_name}` : 'Whistle-Up user', contact: u.phone_e164 },
    };
  }

  // ---------- webhook (the only source of payment truth) ----------
  async handleWebhook(raw: Buffer, signature: string | undefined) {
    const ev = this.gateway.verifyWebhook(raw, signature);
    const first = await this.redis.client.set(`wh:pay:${ev.eventId}`, '1', 'EX', 7 * 86400, 'NX');
    if (first !== 'OK') return { received: true, duplicate: true };
    try { await this.apply(ev); } catch (e) { await this.redis.client.del(`wh:pay:${ev.eventId}`); throw e; }
    return { received: true };
  }

  async apply(ev: GatewayEvent) {
    const p = await this.prisma.payments.findUnique({ where: { gateway_order_id: ev.orderId }, include: { coaches: true } });
    if (!p) return; // not ours; acknowledge so the provider stops retrying
    const now = this.clock.now();
    if (ev.type === 'payment.failed') {
      const r = await this.prisma.payments.updateMany({ where: { id: p.id, status: { in: ['CREATED', 'AUTHORIZED'] } }, data: { status: 'FAILED', failure_reason: ev.failureReason ?? 'Payment failed', method: ev.method ?? null, updated_at: now } });
      if (r.count) await this.notifications.notify({ userId: p.payer_user_id, event: 'PAYMENT_FAILED', title: 'Payment failed', body: `${ev.failureReason ?? 'Your payment did not go through'}. You can try again before your seat hold ends.`, deepLink: this.link(p) });
      return;
    }
    if (p.status === 'CAPTURED' || p.status === 'REFUNDED' || p.status === 'PARTIALLY_REFUNDED') return;
    const freeDays = await this.cfg.get<number>('COMMISSION_FREE_DAYS', 90);
    const pct = await this.cfg.get<number>('COMMISSION_PCT', 10);
    const free = p.coaches.first_verified_at && now.getTime() - p.coaches.first_verified_at.getTime() < freeDays * 86_400_000;
    const commission = free ? 0 : pctOf(p.amount_paise, pct); // BR-37
    const up = await this.prisma.payments.updateMany({
      where: { id: p.id, status: { in: ['CREATED', 'AUTHORIZED', 'FAILED'] } },
      data: { status: 'CAPTURED', gateway_payment_id: ev.paymentId, method: ev.method ?? null, failure_reason: null, captured_at: now, commission_paise: commission, updated_at: now },
    });
    if (up.count !== 1) return;
    await this.createInvoice(p.id, p.coaches.gstin, p.amount_paise, now);
    await this.notifications.notify({ userId: p.payer_user_id, event: 'PAYMENT_SUCCESS', title: 'Payment received', body: `We received your payment of Rs ${(p.amount_paise / 100).toFixed(2)}.`, deepLink: this.link(p) });
    try {
      if (p.enrolment_id) {
        await this.enrolments.confirm(p.enrolment_id);
        if (p.autopay_requested) await this.createMandate(p.enrolment_id, p.amount_paise, p.payer_user_id);
      }
      if (p.booking_id) await this.bookings.confirm(p.booking_id);
    } catch (e: any) {
      // money was taken but the seat/slot is gone (hold ran out and someone else got it): queue a full refund for BE-26 to process
      if (!(e instanceof AppError) || ![409].includes(e.getStatus())) throw e;
      await this.prisma.refunds.create({ data: { id: newId(), payment_id: p.id, computed_paise: p.amount_paise, approved_paise: p.amount_paise, status: 'APPROVED', reason: `AUTO: ${e.code} after payment`, created_at: now, updated_at: now } });
      await this.prisma.audit_log.create({ data: { action: 'PAYMENT_UNFULFILLED', entity_type: 'payment', entity_id: p.id, after: { code: e.code }, created_at: now } });
      await this.notifications.notify({ userId: p.payer_user_id, event: 'PAYMENT_FAILED', title: 'We could not reserve your spot', body: 'Your payment arrived after the hold ended and the spot was taken. A full refund is on its way.', deepLink: this.link(p) });
    }
  }

  /** US-PAY-02: the payer opted in, so register a UPI AutoPay mandate (max = 1.2 x fee) once the first payment is captured. */
  private async createMandate(enrolmentId: string, amount: number, userId: string) {
    const e = await this.prisma.enrolments.findUnique({ where: { id: enrolmentId } });
    if (!e || e.autopay_mandate_id) return;
    const m = await this.gateway.createMandate(enrolmentId, Math.round(amount * 1.2));
    await this.prisma.enrolments.update({ where: { id: enrolmentId }, data: { autopay_mandate_id: m.mandateId, updated_at: this.clock.now() } });
    await this.notifications.notify({ userId, event: 'AUTOPAY_ACTIVATED', title: 'UPI AutoPay is on', body: 'Your monthly fee will be debited automatically. You can cancel anytime from Payments.', deepLink: `khelveer://enrolments/${enrolmentId}` });
  }

  /** DELETE /autopay/mandates/{enrolmentId} */
  async cancelMandate(user: AuthUser, enrolmentId: string) {
    const e = await this.prisma.enrolments.findUnique({ where: { id: enrolmentId }, include: { players: true } });
    if (!e || e.players.owner_user_id !== user.id || !e.autopay_mandate_id) throw new AppError('NOT_FOUND', 'No active AutoPay for this enrolment', 404);
    await this.gateway.cancelMandate(e.autopay_mandate_id);
    await this.prisma.enrolments.update({ where: { id: enrolmentId }, data: { autopay_mandate_id: null, updated_at: this.clock.now() } });
  }

  private link(p: { enrolment_id: string | null; booking_id: string | null; id: string }) {
    return p.enrolment_id ? `khelveer://enrolments/${p.enrolment_id}` : `khelveer://bookings/${p.booking_id}`;
  }

  /** Dev/mock only: finish an order by sending ourselves the same signed webhook a gateway would. */
  async devFinish(paymentId: string, result: 'succeed' | 'fail') {
    const p = await this.prisma.payments.findUnique({ where: { id: paymentId } });
    if (!p?.gateway_order_id) throw new AppError('NOT_FOUND', 'Payment not found', 404);
    const body = Buffer.from(JSON.stringify({
      id: `evt_dev_${newId()}`, event: result === 'succeed' ? 'payment.captured' : 'payment.failed',
      payload: { orderId: p.gateway_order_id, paymentId: `pay_dev_${p.id.slice(-12)}`, method: 'upi', reason: result === 'fail' ? 'Declined by bank (dev)' : undefined },
    }));
    return this.handleWebhook(body, this.gateway.signWebhook(body));
  }

  // ---------- invoices ----------
  private async createInvoice(paymentId: string, gstin: string | null, amount: number, now: Date) {
    const fy = (() => { const d = istDateOf(now); const y = Number(d.slice(0, 4)); const start = d.slice(5) >= '04-01' ? y : y - 1; return `${start}-${String(start + 1).slice(2)}`; })();
    const prefix = `KV/${fy}/`;
    for (let attempt = 0; attempt < 6; attempt++) {
      const last = await this.prisma.invoices.findFirst({ where: { number: { startsWith: prefix } }, orderBy: { number: 'desc' } });
      const seq = (last ? Number(last.number.slice(prefix.length)) : 0) + 1 + attempt;
      try {
        await this.prisma.invoices.create({ data: { id: newId(), payment_id: paymentId, number: `${prefix}${String(seq).padStart(6, '0')}`, coach_gstin: gstin, amount_paise: amount, issued_at: now } });
        return;
      } catch (e: any) { if (e?.code !== 'P2002') throw e; if (await this.prisma.invoices.findUnique({ where: { payment_id: paymentId } })) return; }
    }
    throw new AppError('INTERNAL', 'Could not allocate an invoice number', 500);
  }

  private sign(invoiceId: string, exp: number) { return createHmac('sha256', env.jwtSecret).update(`invoice:${invoiceId}:${exp}`).digest('hex'); }

  /** GET /invoices/{id}/pdf: 302 to a short-lived signed URL served by this API (works in mock and live mode). */
  async invoiceRedirect(user: AuthUser, invoiceId: string): Promise<string> {
    const inv = await this.prisma.invoices.findUnique({ where: { id: invoiceId }, include: { payments: { include: { coaches: true } } } });
    const admin = user.roles.includes('PLATFORM_ADMIN');
    if (!inv || !(inv.payments.payer_user_id === user.id || inv.payments.coaches.user_id === user.id || admin)) throw new AppError('NOT_FOUND', 'Invoice not found', 404);
    const exp = Math.floor(this.clock.now().getTime() / 1000) + FILE_TTL_SEC;
    return `/v1/files/invoices/${invoiceId}.pdf?exp=${exp}&sig=${this.sign(invoiceId, exp)}`;
  }

  async invoicePdf(invoiceId: string, exp: string, sig: string): Promise<Buffer> {
    const e = Number(exp);
    const good = Buffer.from(this.sign(invoiceId, e), 'hex'); const given = Buffer.from(String(sig ?? ''), 'hex');
    if (!Number.isFinite(e) || e < this.clock.now().getTime() / 1000 || given.length !== good.length || !timingSafeEqual(given, good)) throw new AppError('FORBIDDEN', 'Link expired or invalid', 403);
    const inv = await this.prisma.invoices.findUnique({ where: { id: invoiceId }, include: { payments: { include: { coaches: true, users: true } } } });
    if (!inv) throw new AppError('NOT_FOUND', 'Invoice not found', 404);
    const p = inv.payments;
    const desc = await this.describe(p);
    const rs = (n: number) => `Rs ${(n / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    return simplePdf([
      { text: 'Whistle-Up', size: 20, bold: true }, { text: 'Tax invoice / receipt', size: 12, gap: 4 },
      { text: `Invoice no: ${inv.number}`, gap: 18, bold: true }, { text: `Date: ${istDateOf(inv.issued_at)}` },
      { text: `Billed to: ${p.users.phone_e164}`, gap: 8 }, { text: `Coach: ${p.coaches.display_name}` },
      { text: inv.coach_gstin ? `Coach GSTIN: ${inv.coach_gstin} (amount is GST-inclusive)` : 'GST not applicable (unregistered supplier)' },
      { text: desc, gap: 18 }, { text: `Amount paid: ${rs(inv.amount_paise)}`, bold: true, size: 13, gap: 4 },
      { text: `Payment ref: ${p.gateway_payment_id ?? '-'}  Method: ${p.method ?? '-'}`, gap: 4 },
    ]);
  }

  // ---------- reads ----------
  private async describe(p: { purpose: string; enrolment_id: string | null; booking_id: string | null; created_at: Date; coach_id: string }): Promise<string> {
    if (p.enrolment_id) {
      const e = await this.prisma.enrolments.findUnique({ where: { id: p.enrolment_id }, include: { batches: true } });
      if (e) { const d = e.cycle_start ?? p.created_at; return `${e.batches.title} · ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; }
    }
    if (p.booking_id) {
      const b = await this.prisma.bookings.findUnique({ where: { id: p.booking_id } });
      const sport = b ? await this.prisma.sports.findUnique({ where: { code: b.sport_code } }) : null;
      return `${sport?.name ?? 'Session'} ${p.purpose === 'TRIAL' ? 'trial' : '1-on-1 session'}`;
    }
    return 'Whistle-Up payment';
  }

  private async dto(p: any) {
    const inv = p.invoices ?? (await this.prisma.invoices.findUnique({ where: { payment_id: p.id } }));
    return {
      id: p.id, status: p.status, purpose: p.purpose, amountPaise: p.amount_paise, method: p.method, description: await this.describe(p),
      invoiceId: inv?.id ?? null, createdAt: p.created_at.toISOString(), failureReason: p.failure_reason,
    };
  }

  async get(user: AuthUser, id: string) {
    const p = await this.prisma.payments.findUnique({ where: { id }, include: { invoices: true } });
    if (!p || p.payer_user_id !== user.id) throw new AppError('NOT_FOUND', 'Payment not found', 404);
    return this.dto(p);
  }

  async listMine(user: AuthUser, query: Record<string, any>) {
    const { limit, cursor } = parsePage(query);
    const rows = await this.prisma.payments.findMany({
      where: { payer_user_id: user.id, status: { not: 'CREATED' }, ...(cursor?.t ? { OR: [{ created_at: { lt: new Date(cursor.t) } }, { created_at: new Date(cursor.t), id: { lt: String(cursor.id) } }] } : {}) },
      include: { invoices: true }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: limit + 1,
    });
    const page = buildPage(rows, limit, (r) => ({ t: r.created_at.toISOString(), id: r.id }));
    return { items: await Promise.all(page.items.map((r) => this.dto(r))), nextCursor: page.nextCursor };
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { PAYMENT_GATEWAY, PaymentGateway } from '../../adapters/payments/payment-gateway';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PrismaService } from '../../common/prisma.service';
import { RedisService } from '../../common/redis.service';
import { addDays, istDateOf } from '../../domain/time';
import { dateStr } from '../me/presenters';
import { EnrolmentsService } from '../enrolments/enrolments.service';
import { SessionsService } from '../batches/sessions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { priceFor, Plan } from '../enrolments/pricing';
import { PaymentsService } from './payments.service';

const LAPSE_AFTER_DAYS = 3;
const RENEWABLE = ['MONTHLY', 'QUARTERLY'];

/**
 * BR-35 renewals (daily job). D-3 the enrolment becomes RENEWAL_DUE; reminders at D-3, D-1, D0 (AutoPay: heads-up at D-2);
 * the mandate is debited on D0 (the last cycle day); unpaid 3 days after cycle end -> LAPSED and the seat is released.
 */
@Injectable()
export class RenewalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
    private readonly enrolments: EnrolmentsService,
    private readonly sessions: SessionsService,
    private readonly payments: PaymentsService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  private async once(key: string): Promise<boolean> {
    return (await this.redis.client.set(`renew:${key}`, '1', 'EX', 10 * 86400, 'NX')) === 'OK';
  }

  /** `opts.batchId` narrows the run to one batch (tests; the scheduled job runs unscoped). */
  async run(opts: { batchId?: string } = {}) {
    const now = this.clock.now();
    const today = istDateOf(now);
    const res = { due: 0, reminded: 0, charged: 0, chargeFailed: 0, lapsed: 0 };
    const rows = await this.prisma.enrolments.findMany({
      where: { status: { in: ['ACTIVE', 'RENEWAL_DUE'] }, plan: { in: RENEWABLE }, cycle_end: { not: null }, ends_at_cycle_end: false, ...(opts.batchId ? { batch_id: opts.batchId } : {}) },
      include: { batches: true, players: true },
    });
    for (const e of rows) {
      const end = dateStr(e.cycle_end!);
      const daysLeft = Math.round((new Date(`${end}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) / 86_400_000);
      if (daysLeft < -LAPSE_AFTER_DAYS) { if (await this.lapse(e.id, e.batch_id, e.enrolled_by_user_id, e.autopay_mandate_id)) res.lapsed++; continue; }
      if (daysLeft > 3) continue;
      if (e.status === 'ACTIVE') {
        const r = await this.prisma.enrolments.updateMany({ where: { id: e.id, status: 'ACTIVE' }, data: { status: 'RENEWAL_DUE', updated_at: now } });
        res.due += r.count;
      }
      const amount = priceFor(e.batches, e.plan as Plan).totalPaise;
      const link = `khelveer://enrolments/${e.id}`;
      const name = e.players.first_name;
      if (e.autopay_mandate_id) {
        if (daysLeft === 2 && (await this.once(`ap:${e.id}:${end}`))) { res.reminded++; await this.notifications.notify({ userId: e.enrolled_by_user_id, event: 'AUTOPAY_UPCOMING', title: 'AutoPay debit coming up', body: `Rs ${(amount / 100).toFixed(2)} for ${e.batches.title} (${name}) will be debited on ${end}.`, deepLink: link }); }
        if (daysLeft <= 0 && (await this.once(`charge:${e.id}:${end}`))) { if (await this.charge(e.id, e.autopay_mandate_id, amount, e.enrolled_by_user_id, end)) res.charged++; else res.chargeFailed++; }
      } else if ([3, 1, 0].includes(daysLeft) && (await this.once(`rd:${e.id}:${end}:${daysLeft}`))) {
        res.reminded++;
        await this.notifications.notify({ userId: e.enrolled_by_user_id, event: 'RENEWAL_DUE', title: 'Renewal due', body: `${name}'s ${e.batches.title} renews on ${addDays(end, 1)}. Pay Rs ${(amount / 100).toFixed(2)} to keep the seat.`, deepLink: link });
      }
    }
    return res;
  }

  /** Debit the mandate and feed the result through the same path as a webhook. */
  private async charge(enrolmentId: string, mandateId: string, amount: number, userId: string, cycleEnd: string): Promise<boolean> {
    const e = await this.prisma.enrolments.findUniqueOrThrow({ where: { id: enrolmentId }, include: { batches: true } });
    const id = newId();
    const now = this.clock.now();
    const r = await this.gateway.chargeMandate(mandateId, amount, id);
    await this.prisma.payments.create({ data: {
      id, payer_user_id: userId, purpose: 'RENEWAL', enrolment_id: enrolmentId, coach_id: e.batches.coach_id, amount_paise: amount, status: 'CREATED', gateway: 'razorpay',
      gateway_order_id: r.orderId, idempotency_key: `autopay:${enrolmentId}:${cycleEnd}`, created_at: now, updated_at: now,
    } });
    await this.payments.apply({ eventId: `mandate-${id}`, type: r.status === 'captured' ? 'payment.captured' : 'payment.failed', orderId: r.orderId, paymentId: r.paymentId, method: 'upi_autopay', failureReason: r.failureReason });
    return r.status === 'captured';
  }

  private async lapse(enrolmentId: string, batchId: string, userId: string, mandateId: string | null): Promise<boolean> {
    const r = await this.prisma.enrolments.updateMany({ where: { id: enrolmentId, status: { in: ['ACTIVE', 'RENEWAL_DUE'] } }, data: { status: 'LAPSED', autopay_mandate_id: null, updated_at: this.clock.now() } });
    if (!r.count) return false;
    if (mandateId) await this.gateway.cancelMandate(mandateId).catch(() => undefined);
    await this.sessions.dropParticipants(enrolmentId);
    await this.notifications.notify({ userId, event: 'ENROLMENT_LAPSED', title: 'Enrolment lapsed', body: 'We did not receive your renewal, so the seat was released. You can enrol again anytime.', deepLink: `khelveer://enrolments/${enrolmentId}` });
    await this.enrolments.promote(batchId);
    return true;
  }
}

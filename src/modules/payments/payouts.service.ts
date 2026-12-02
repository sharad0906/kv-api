import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PAYMENT_GATEWAY, PaymentGateway } from '../../adapters/payments/payment-gateway';
import { AppConfig } from '../../common/app-config.service';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { buildPage, PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { RedisService } from '../../common/redis.service';
import { parse } from '../../common/validation';
import { computePayout, cutoffMonday, meetsMinimum } from '../../domain/payouts';
import { addDays, istDateOf, isoWeekday, istToUtc } from '../../domain/time';
import { NotificationsService } from '../notifications/notifications.service';
import { simplePdf } from './pdf';
import { statementLink, statementLinkValid } from './statement-link';

const approveSchema = z.object({ payoutIds: z.array(z.string().uuid()).min(1).max(500) });
const rs = (n: number) => `Rs ${(n / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const payoutDto = (r: any, now: Date, payeeName?: string) => ({
  id: r.id, periodStart: r.period_start.toISOString().slice(0, 10), periodEnd: r.period_end.toISOString().slice(0, 10), netPaise: r.net_paise, status: r.status,
  scheduledFor: r.scheduled_for.toISOString().slice(0, 10), paidAt: r.paid_at ? r.paid_at.toISOString() : null,
  statementUrl: r.statement_key ? statementLink(r.id, now.getTime()) : null,
  ...(payeeName !== undefined ? { payeeName, grossPaise: r.gross_paise, commissionPaise: r.commission_paise, gstOnCommissionPaise: r.gst_on_commission_paise, refundsPaise: r.refunds_paise } : {}),
});

/** BR-39 weekly payouts: build (Friday 06:00 IST), admin approval, gateway transfer, settlement webhook, statement PDF. */
@Injectable()
export class PayoutsService {
  constructor(
    private readonly prisma: PrismaService, private readonly clock: Clock, private readonly config: AppConfig, private readonly notifications: NotificationsService,
    private readonly redis: RedisService, @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  // ---------- build ----------
  async build(opts: { coachId?: string } = {}) {
    const now = this.clock.now(); const today = istDateOf(now);
    const monday = cutoffMonday(today, isoWeekday(today), addDays);
    const cutoff = istToUtc(addDays(monday, 1), '00:00'); // payments captured before Tuesday 00:00 IST = up to Monday 23:59
    const [pct, gstPct, minPaise] = await Promise.all([this.config.get<number>('COMMISSION_PCT', 10), this.config.get<number>('GST_ON_COMMISSION_PCT', 18), this.config.get<number>('PAYOUT_MIN_PAISE', 10000)]);
    const coachFilter = opts.coachId ?? null;
    const pays = await this.prisma.$queryRaw<{ id: string; coach_id: string; amount_paise: number; commission_paise: number; captured_at: Date }[]>`
      SELECT p.id::text, p.coach_id::text, p.amount_paise, p.commission_paise, p.captured_at FROM payments p
      WHERE p.captured_at IS NOT NULL AND p.captured_at < ${cutoff} AND (${coachFilter}::uuid IS NULL OR p.coach_id = ${coachFilter}::uuid)
        AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.payment_id = p.id)`;
    const refs = await this.prisma.$queryRaw<{ id: string; coach_id: string; approved_paise: number }[]>`
      SELECT r.id::text, p.coach_id::text, r.approved_paise FROM refunds r JOIN payments p ON p.id = r.payment_id
      WHERE r.status = 'PROCESSED' AND r.approved_paise > 0 AND r.updated_at < ${cutoff} AND (${coachFilter}::uuid IS NULL OR p.coach_id = ${coachFilter}::uuid)
        AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.refund_id = r.id)`;
    const coachIds = [...new Set([...pays.map((p) => p.coach_id), ...refs.map((r) => r.coach_id)])];
    const coaches = await this.prisma.coaches.findMany({ where: { id: { in: coachIds } }, include: { academies: true } });
    // payee = the academy when it takes payouts for its coaches (BE-42), else the coach
    const payeeOf = (coachId: string) => { const c = coaches.find((x) => x.id === coachId)!; return c.academies?.payout_to_academy ? { academyId: c.academy_id!, coachId: null as string | null } : { academyId: null as string | null, coachId }; };
    const groups = new Map<string, { academyId: string | null; coachId: string | null; pays: typeof pays; refs: typeof refs }>();
    const keyOf = (cid: string) => { const p = payeeOf(cid); return p.academyId ? `A:${p.academyId}` : `C:${p.coachId}`; };
    for (const p of pays) { const k = keyOf(p.coach_id); const g = groups.get(k) ?? { ...payeeOf(p.coach_id), pays: [], refs: [] }; g.pays.push(p); groups.set(k, g); }
    for (const r of refs) { const k = keyOf(r.coach_id); const g = groups.get(k) ?? { ...payeeOf(r.coach_id), pays: [], refs: [] }; g.refs.push(r); groups.set(k, g); }
    let created = 0;
    for (const g of groups.values()) {
      // payout account must be verified (coach, or any verified coach of the academy)
      const members = g.academyId ? coaches.filter((c) => c.academy_id === g.academyId) : coaches.filter((c) => c.id === g.coachId);
      if (!members.some((m) => m.payout_verified && m.payout_ref)) continue;
      const m = computePayout({ capturedPaise: g.pays.map((p) => p.amount_paise), commissionPaise: g.pays.map((p) => p.commission_paise), refundsPaise: g.refs.map((r) => r.approved_paise), commissionPct: pct, gstOnCommissionPct: gstPct });
      if (!meetsMinimum(m.netPaise, minPaise)) continue; // rolls over: items stay unlinked
      const id = newId();
      const first = g.pays.length ? istDateOf(new Date(Math.min(...g.pays.map((p) => p.captured_at.getTime())))) : monday;
      await this.prisma.$transaction(async (tx) => {
        await tx.payouts.create({ data: {
          id, coach_id: g.coachId, academy_id: g.academyId, period_start: new Date(`${first}T00:00:00Z`), period_end: new Date(`${monday}T00:00:00Z`),
          gross_paise: m.grossPaise, commission_paise: m.commissionPaise, gst_on_commission_paise: m.gstOnCommissionPaise, refunds_paise: m.refundsPaise, net_paise: m.netPaise,
          status: 'PENDING', statement_key: `statements/${id}.pdf`, scheduled_for: new Date(`${today}T00:00:00Z`), created_at: now,
        } });
        for (const p of g.pays) await tx.$executeRaw`INSERT INTO payout_items (payout_id, payment_id, amount_paise) VALUES (${id}::uuid, ${p.id}::uuid, ${p.amount_paise})`;
        for (const r of g.refs) await tx.$executeRaw`INSERT INTO payout_items (payout_id, refund_id, amount_paise) VALUES (${id}::uuid, ${r.id}::uuid, ${-r.approved_paise})`;
      });
      created++;
    }
    return created;
  }

  // ---------- admin ----------
  private async names(rows: any[]) {
    const coachIds = rows.map((r) => r.coach_id).filter(Boolean); const acIds = rows.map((r) => r.academy_id).filter(Boolean);
    const [cs, as] = await Promise.all([this.prisma.coaches.findMany({ where: { id: { in: coachIds } }, select: { id: true, display_name: true } }), this.prisma.academies.findMany({ where: { id: { in: acIds } }, select: { id: true, name: true } })]);
    return (r: any) => (r.academy_id ? as.find((a) => a.id === r.academy_id)?.name : cs.find((c) => c.id === r.coach_id)?.display_name) ?? '';
  }

  async adminList(q: Record<string, any>, page: PageParams) {
    if (q.status && !['PENDING', 'APPROVED', 'PROCESSING', 'PAID', 'FAILED'].includes(q.status)) throw new AppError('VALIDATION_FAILED', 'Invalid status', 400, [{ field: 'status', message: 'unknown status' }]);
    if (q.scheduledFor && !/^\d{4}-\d{2}-\d{2}$/.test(q.scheduledFor)) throw new AppError('VALIDATION_FAILED', 'Invalid date', 400, [{ field: 'scheduledFor', message: 'YYYY-MM-DD' }]);
    const c = page.cursor;
    const rows = await this.prisma.payouts.findMany({
      where: { ...(q.status ? { status: q.status } : {}), ...(q.scheduledFor ? { scheduled_for: new Date(`${q.scheduledFor}T00:00:00Z`) } : {}), ...(c ? { OR: [{ scheduled_for: { lt: new Date(c.d) } }, { scheduled_for: new Date(c.d), id: { lt: c.id } }] } : {}) },
      orderBy: [{ scheduled_for: 'desc' }, { id: 'desc' }], take: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, (r) => ({ d: r.scheduled_for.toISOString(), id: r.id }));
    const name = await this.names(p.items); const now = this.clock.now();
    return { items: p.items.map((r) => payoutDto(r, now, name(r))), nextCursor: p.nextCursor };
  }

  /** PENDING (or FAILED, as a retry) payouts go to the gateway and wait in PROCESSING for the settlement webhook */
  async approve(admin: AuthUser, raw: unknown) {
    const { payoutIds } = parse(approveSchema, raw);
    const rows = await this.prisma.payouts.findMany({ where: { id: { in: payoutIds } } });
    if (rows.length !== new Set(payoutIds).size) throw new AppError('NOT_FOUND', 'Some payouts do not exist', 404);
    const bad = rows.filter((r) => !['PENDING', 'FAILED'].includes(r.status));
    if (bad.length) throw new AppError('CONFLICT', `Only PENDING or FAILED payouts can be approved (${bad.map((b) => b.id).join(', ')})`, 409);
    const now = this.clock.now(); let sent = 0; let failed = 0;
    for (const r of rows) {
      const coach = await this.prisma.coaches.findFirst({ where: r.academy_id ? { academy_id: r.academy_id, payout_verified: true, payout_ref: { not: null } } : { id: r.coach_id!, payout_verified: true, payout_ref: { not: null } } });
      if (!coach) throw new AppError('VALIDATION_FAILED', 'Payout account is not verified', 422, [{ field: 'payoutIds', message: `${r.id}: no verified payout account` }]);
      await this.prisma.payouts.update({ where: { id: r.id }, data: { status: 'APPROVED' } });
      try {
        const out = await this.gateway.payout(coach.payout_ref!, r.net_paise, r.id);
        await this.prisma.payouts.update({ where: { id: r.id }, data: { status: 'PROCESSING', gateway_payout_id: out.payoutId } });
        sent++;
      } catch {
        await this.prisma.payouts.update({ where: { id: r.id }, data: { status: 'FAILED' } });
        failed++;
      }
      await this.prisma.audit_log.create({ data: { actor_user_id: admin.id, action: 'PAYOUT_APPROVED', entity_type: 'payout', entity_id: r.id, after: { netPaise: r.net_paise } as any, created_at: now } });
    }
    return { sent, failed };
  }

  // ---------- settlement webhook ----------
  async handleWebhook(raw: Buffer, signature: string | undefined) {
    const { timingSafeEqual } = await import('crypto');
    const good = Buffer.from(this.gateway.signWebhook(raw), 'hex'); const given = Buffer.from(signature ?? '', 'hex');
    if (given.length !== good.length || !timingSafeEqual(given, good)) throw new AppError('UNAUTHORIZED', 'Invalid webhook signature', 401);
    let b: any; try { b = JSON.parse(raw.toString('utf8')); } catch { throw new AppError('VALIDATION_FAILED', 'Malformed JSON', 400); }
    if (typeof b?.id !== 'string' || !['payout.processed', 'payout.failed'].includes(b?.event) || typeof b?.payload?.payoutId !== 'string') throw new AppError('VALIDATION_FAILED', 'Unsupported event', 400);
    if ((await this.redis.client.set(`wh:payout:${b.id}`, '1', 'EX', 7 * 86400, 'NX')) !== 'OK') return { ok: true, duplicate: true };
    try { await this.settle(b.payload.payoutId, b.event === 'payout.processed', b.payload.reason); } catch (e) { await this.redis.client.del(`wh:payout:${b.id}`); throw e; }
    return { ok: true };
  }

  private async settle(gatewayPayoutId: string, ok: boolean, reason?: string) {
    const p = await this.prisma.payouts.findFirst({ where: { gateway_payout_id: gatewayPayoutId } });
    if (!p || p.status === 'PAID') return;
    const now = this.clock.now();
    await this.prisma.payouts.update({ where: { id: p.id }, data: ok ? { status: 'PAID', paid_at: now } : { status: 'FAILED' } });
    const members = await this.prisma.coaches.findMany({ where: p.academy_id ? { academy_id: p.academy_id } : { id: p.coach_id! }, select: { user_id: true } });
    const academy = p.academy_id ? await this.prisma.academies.findUnique({ where: { id: p.academy_id } }) : null;
    const targets = new Set([...(academy ? [academy.admin_user_id] : []), ...(p.academy_id ? [] : members.map((m) => m.user_id))]);
    for (const userId of targets) {
      await this.notifications.notify(ok
        ? { userId, event: 'PAYOUT_SENT', title: 'Payout sent', body: `${rs(p.net_paise)} is on its way to your account.`, deepLink: 'khelveer://coach/earnings' }
        : { userId, event: 'PAYOUT_FAILED', title: 'Payout failed', body: `We could not send ${rs(p.net_paise)}${reason ? ` (${reason})` : ''}. We will retry after checking your payout account.`, deepLink: 'khelveer://coach/earnings' }).catch(() => undefined);
    }
  }

  /** Dev/mock only: settle a PROCESSING payout through the same signed webhook a gateway would send. */
  async devSettle(payoutId: string, ok: boolean) {
    const p = await this.prisma.payouts.findUnique({ where: { id: payoutId } });
    if (!p?.gateway_payout_id) throw new AppError('NOT_FOUND', 'Payout is not being processed', 404);
    const body = Buffer.from(JSON.stringify({ id: `evt_${newId()}`, event: ok ? 'payout.processed' : 'payout.failed', payload: { payoutId: p.gateway_payout_id, reason: ok ? undefined : 'Beneficiary bank declined (mock)' } }));
    return this.handleWebhook(body, this.gateway.signWebhook(body));
  }

  // ---------- statement PDF ----------
  async statementPdf(id: string, exp: string, sig: string): Promise<Buffer> {
    if (!statementLinkValid(id, exp, sig, this.clock.now().getTime())) throw new AppError('FORBIDDEN', 'Link expired or invalid', 403);
    const p = await this.prisma.payouts.findUnique({ where: { id } });
    if (!p) throw new AppError('NOT_FOUND', 'Payout not found', 404);
    const name = (await this.names([p]))(p);
    const items = await this.prisma.$queryRaw<{ kind: string; amount_paise: number; at: Date }[]>`
      SELECT CASE WHEN i.refund_id IS NULL THEN 'Payment' ELSE 'Refund' END AS kind, i.amount_paise, COALESCE(pay.captured_at, r.updated_at) AS at
      FROM payout_items i LEFT JOIN payments pay ON pay.id = i.payment_id LEFT JOIN refunds r ON r.id = i.refund_id
      WHERE i.payout_id = ${id}::uuid ORDER BY at LIMIT 28`;
    const d = (x: Date) => x.toISOString().slice(0, 10);
    return simplePdf([
      { text: 'Whistle-Up', size: 20, bold: true }, { text: 'Payout statement', size: 12, gap: 4 },
      { text: `Payee: ${name}`, gap: 16, bold: true }, { text: `Period: ${d(p.period_start)} to ${d(p.period_end)}   Scheduled: ${d(p.scheduled_for)}` },
      { text: `Gross collected: ${rs(p.gross_paise)}`, gap: 12 }, { text: `Platform commission: -${rs(p.commission_paise)}` },
      { text: `GST on commission: -${rs(p.gst_on_commission_paise)}` }, { text: `Refunds: -${rs(p.refunds_paise)}` },
      { text: `Net payout: ${rs(p.net_paise)}`, bold: true, size: 13, gap: 6 }, { text: `Status: ${p.status}`, gap: 4 },
      { text: 'Items', bold: true, gap: 14 }, ...items.map((i) => ({ text: `${d(i.at)}  ${i.kind}  ${rs(Math.abs(i.amount_paise))}`, size: 9 })),
    ]);
  }
}

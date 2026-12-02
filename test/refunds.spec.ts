import { batchBody, createTestApp, istInstant, login, makeAdmin, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { PAYMENT_GATEWAY } from '../src/adapters/payments/payment-gateway';
import { MockPaymentGateway } from '../src/adapters/payments/mock';
import { closureRefund } from '../src/domain/refund';
import { addDays, istToUtc } from '../src/domain/time';
import { RefundsService } from '../src/modules/payments/refunds.service';

describe('refunds: quote, request, coach/admin decisions, gateway, batch close (US-PAY-03, BR-38)', () => {
  let ctx: TestCtx; let n = 0; let gw: MockPaymentGateway; let svc: RefundsService;
  beforeAll(async () => { ctx = await createTestApp(); gw = ctx.app.get(PAYMENT_GATEWAY); svc = ctx.app.get(RefundsService); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `rf-key-${Date.now()}-${n++}`;
  const dateOf = (d: Date) => d.toISOString().slice(0, 10);
  const at = (date: string, t = '12:00') => ctx.clock.freeze(istToUtc(date, t));

  async function setup(batchExtra: any = {}) {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 18, maxAge: 40, ...batchExtra })).expect(201)).body;
    return { coach, batch };
  }
  async function adult() {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    return { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
  }
  async function paid(who: any, batchId: string) {
    const e = (await ctx.http().post('/v1/enrolments').set(who.auth).set('Idempotency-Key', key()).send({ batchId, playerId: who.playerId, plan: 'MONTHLY' }).expect(201)).body;
    const o = (await ctx.http().post('/v1/payments/orders').set(who.auth).set('Idempotency-Key', key()).send({ enrolmentId: e.id }).expect(201)).body;
    await ctx.http().post(`/v1/_dev/payments/${o.paymentId}/succeed`).expect(200);
    return { id: e.id as string, paymentId: o.paymentId as string };
  }
  const quote = (who: any, id: string) => ctx.http().get(`/v1/enrolments/${id}/refund-quote`).set(who.auth);
  const request = (who: any, id: string, reason = 'Schedule clash') => ctx.http().post('/v1/refunds').set(who.auth).set('Idempotency-Key', key()).send({ enrolmentId: id, reason });
  const enrolment = (id: string) => ctx.prisma.enrolments.findUniqueOrThrow({ where: { id } });

  it('before the cycle starts: full refund, auto-approved, processed through the gateway, seat freed', async () => {
    const { batch } = await setup();
    const a = await adult();
    const e = await paid(a, batch.id);
    const q = await quote(a, e.id).expect(200);
    expectContract(q, '/enrolments/{enrolmentId}/refund-quote', 'get');
    expect(q.body).toMatchObject({ eligible: true, amountPaise: 250000, rule: 'BEFORE_START_FULL' });
    const r = await request(a, e.id).expect(201);
    expectContract(r, '/refunds', 'post');
    expect(r.body).toMatchObject({ status: 'PROCESSED', computedPaise: 250000, approvedPaise: 250000, paymentId: e.paymentId, reason: 'Schedule clash' });
    const pay = await ctx.prisma.payments.findUniqueOrThrow({ where: { id: e.paymentId } });
    expect(pay.status).toBe('REFUNDED');
    expect(gw.refunded).toContainEqual({ gatewayPaymentId: pay.gateway_payment_id, amountPaise: 250000 });
    expect(await enrolment(e.id)).toMatchObject({ status: 'CANCELLED' });
    expect(await ctx.prisma.session_participants.count({ where: { enrolment_id: e.id } })).toBe(0);
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'REFUND_PROCESSED' } })).toBe(1);
    expectProblem(await request(a, e.id), 422, 'REFUND_NOT_ALLOWED');
    expectProblem(await request(await login(ctx), e.id), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().post('/v1/refunds').set(a.auth).send({ enrolmentId: e.id }), 400, 'VALIDATION_FAILED');
  });

  it('first 7 days: pro-rata for sessions still to come; day 10: needs approval, quote is 0', async () => {
    const { batch } = await setup();
    const a = await adult(); const b = await adult();
    const ea = await paid(a, batch.id); const eb = await paid(b, batch.id);
    const row = await enrolment(ea.id);
    const start = dateOf(row.cycle_start!);
    const parts = await ctx.prisma.session_participants.findMany({ where: { enrolment_id: ea.id }, include: { sessions: true } });
    try {
      at(addDays(start, 6), '23:00');
      const held = parts.filter((p) => p.sessions.ends_at <= ctx.clock.now()).length;
      expect(held).toBeGreaterThan(0);
      const expected = Math.round((250000 * (parts.length - held)) / parts.length);
      const q = (await quote(a, ea.id).expect(200)).body;
      expect(q).toMatchObject({ eligible: true, amountPaise: expected, rule: 'FIRST_7_DAYS_PRORATA' });
      const r = (await request(a, ea.id).expect(201)).body;
      expect(r).toMatchObject({ status: 'PROCESSED', approvedPaise: expected });
      expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: ea.paymentId } })).status).toBe('PARTIALLY_REFUNDED');
      at(addDays(start, 10));
      const late = (await quote(b, eb.id).expect(200)).body;
      expect(late).toMatchObject({ eligible: false, amountPaise: 0, rule: 'AFTER_7_DAYS_NEEDS_APPROVAL' });
      const req = (await request(b, eb.id).expect(201)).body;
      expect(req).toMatchObject({ status: 'PENDING_COACH', computedPaise: 0, approvedPaise: null });
      expect((await enrolment(eb.id)).status).toBe('ACTIVE'); // nothing happens until someone approves
    } finally { ctx.clock.unfreeze(); }
  });

  it('coach decides within 48 h (default amount = unused share), a coach "no" goes to admin, admin has the final word', async () => {
    const { coach, batch } = await setup();
    const a = await adult(); const b = await adult(); const c = await adult();
    const admin = await makeAdmin(ctx);
    const ids = [await paid(a, batch.id), await paid(b, batch.id), await paid(c, batch.id)];
    const start = dateOf((await enrolment(ids[0].id)).cycle_start!);
    at(addDays(start, 10));
    try {
      const [ra, rb, rc] = [(await request(a, ids[0].id).expect(201)).body, (await request(b, ids[1].id).expect(201)).body, (await request(c, ids[2].id).expect(201)).body];
      const list = await ctx.http().get('/v1/coach/refunds?status=PENDING_COACH').set(coach.auth).expect(200);
      expect(list.body.items.map((x: any) => x.id).sort()).toEqual([ra.id, rb.id, rc.id].sort());
      expect(list.body.items[0]).toMatchObject({ paymentAmountPaise: 250000, batchTitle: 'Evening Advanced', playerName: 'Sneha M' });
      expectProblem(await ctx.http().get('/v1/coach/refunds').set((await login(ctx)).auth), 403, 'FORBIDDEN');
      const other = await makeVenueCoach(ctx);
      expectProblem(await ctx.http().post(`/v1/coach/refunds/${ra.id}/decision`).set(other.auth).send({ approve: true }), 404, 'NOT_FOUND');
      // approve with default amount = pro-rata of sessions still to come
      const parts = await ctx.prisma.session_participants.findMany({ where: { enrolment_id: ids[0].id, sessions: { status: { not: 'CANCELLED' } } }, include: { sessions: true } });
      const held = parts.filter((p) => p.sessions.ends_at <= ctx.clock.now()).length;
      const ok = await ctx.http().post(`/v1/coach/refunds/${ra.id}/decision`).set(coach.auth).send({ approve: true, note: 'Fair enough' }).expect(200);
      expect(ok.body).toMatchObject({ status: 'PROCESSED', approvedPaise: Math.round((250000 * (parts.length - held)) / parts.length) });
      expect((await enrolment(ids[0].id)).status).toBe('CANCELLED');
      expectProblem(await ctx.http().post(`/v1/coach/refunds/${ra.id}/decision`).set(coach.auth).send({ approve: true }), 409, 'CONFLICT');
      // coach declines -> admin queue; admin approves a custom amount, bounded by the payment
      expect((await ctx.http().post(`/v1/coach/refunds/${rb.id}/decision`).set(coach.auth).send({ approve: false, note: 'Policy' }).expect(200)).body.status).toBe('PENDING_ADMIN');
      const q = await ctx.http().get('/v1/admin/refunds?status=PENDING_ADMIN&limit=50').set(admin.auth).expect(200);
      expectContract(q, '/admin/refunds', 'get');
      expect(q.body.items.map((x: any) => x.id)).toContain(rb.id);
      expectProblem(await ctx.http().get('/v1/admin/refunds').set((await login(ctx)).auth), 403, 'FORBIDDEN');
      expectProblem(await ctx.http().post(`/v1/admin/refunds/${rb.id}/decision`).set(admin.auth).send({ approve: true, approvedPaise: 250001 }), 422, 'VALIDATION_FAILED');
      const done = await ctx.http().post(`/v1/admin/refunds/${rb.id}/decision`).set(admin.auth).send({ approve: true, approvedPaise: 100000, note: 'Goodwill' }).expect(200);
      expectContract(done, '/admin/refunds/{refundId}/decision', 'post');
      expect(done.body).toMatchObject({ status: 'PROCESSED', approvedPaise: 100000 });
      // admin rejection is final and tells the student
      const no = await ctx.http().post(`/v1/admin/refunds/${rc.id}/decision`).set(admin.auth).send({ approve: false, note: 'Outside policy' }).expect(200);
      expect(no.body.status).toBe('REJECTED');
      expect(await ctx.prisma.notifications.count({ where: { user_id: c.userId, event: 'REFUND_DECISION' } })).toBe(1);
      expect((await enrolment(ids[2].id)).status).toBe('ACTIVE');
      expect(await ctx.prisma.audit_log.count({ where: { action: 'REFUND_APPROVED', entity_id: { in: [ra.id, rb.id] } } })).toBe(2);
    } finally { ctx.clock.unfreeze(); }
  });

  it('a coach request left for 48 h escalates to the admin queue', async () => {
    const { batch } = await setup();
    const a = await adult();
    const e = await paid(a, batch.id);
    const start = dateOf((await enrolment(e.id)).cycle_start!);
    at(addDays(start, 10));
    try {
      const r = (await request(a, e.id).expect(201)).body;
      ctx.clock.advance(47 * 3_600_000); await svc.runPending();
      expect((await ctx.prisma.refunds.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('PENDING_COACH');
      ctx.clock.advance(2 * 3_600_000); await svc.runPending();
      expect((await ctx.prisma.refunds.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('PENDING_ADMIN');
    } finally { ctx.clock.unfreeze(); }
  });

  it('gateway failure leaves the refund FAILED and the payment untouched; late-payment APPROVED rows are processed by the job', async () => {
    const { batch } = await setup();
    const a = await adult(); const b = await adult();
    const ea = await paid(a, batch.id); const eb = await paid(b, batch.id);
    await ctx.prisma.payments.update({ where: { id: ea.paymentId }, data: { gateway_payment_id: `pay_refundfail_${key()}` } });
    const r = await request(a, ea.id).expect(201);
    expect(r.body.status).toBe('FAILED');
    expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: ea.paymentId } })).status).toBe('CAPTURED');
    expect((await enrolment(ea.id)).status).toBe('ACTIVE');
    const queued = await ctx.prisma.refunds.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), payment_id: eb.paymentId, computed_paise: 250000, approved_paise: 250000, status: 'APPROVED', reason: 'AUTO: SEAT_UNAVAILABLE after payment' } });
    await svc.runPending();
    expect((await ctx.prisma.refunds.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe('PROCESSED');
    expect((await enrolment(eb.id)).status).toBe('ACTIVE'); // AUTO refunds do not end a live enrolment
  });

  it('BR-38 batch closed by the coach: unused portion refunded automatically, waitlist cancelled', async () => {
    const { coach, batch } = await setup({ capacity: 1 });
    const a = await adult(); const w = await adult();
    const e = await paid(a, batch.id);
    const waiting = (await ctx.http().post('/v1/enrolments').set(w.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: w.playerId, plan: 'MONTHLY' }).expect(201)).body;
    const endDate = addDays(batch.startDate, 10);
    await ctx.http().post(`/v1/batches/${batch.id}/status`).set(coach.auth).send({ status: 'CLOSED', endDate, reason: 'Coach moving away' }).expect(200);
    const total = await ctx.prisma.session_participants.count({ where: { enrolment_id: e.id, is_trial: false } });
    const cancelled = await ctx.prisma.session_participants.count({ where: { enrolment_id: e.id, is_trial: false, sessions: { status: 'CANCELLED' } } });
    expect(cancelled).toBeGreaterThan(0);
    const refund = await ctx.prisma.refunds.findFirstOrThrow({ where: { payment_id: e.paymentId } });
    expect(refund).toMatchObject({ reason: 'BATCH_CLOSED', status: 'PROCESSED', approved_paise: closureRefund(250000, total, cancelled) });
    expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: e.paymentId } })).status).toBe('PARTIALLY_REFUNDED');
    expect(await enrolment(e.id)).toMatchObject({ ends_at_cycle_end: true, status: 'ACTIVE' }); // classes continue until the end date
    expect((await enrolment(waiting.id)).status).toBe('CANCELLED');
    await svc.refundClosedBatch(batch.id); // idempotent
    expect(await ctx.prisma.refunds.count({ where: { payment_id: e.paymentId } })).toBe(1);
  });

  it('paid 1-on-1 booking cancelled >= 12 h before start refunds automatically; a late cancel does not', async () => {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    const slot = async (day: number, h: string) => (await ctx.http().post('/v1/slots').set(coach.auth).send({ sportCode: 'VOLLEYBALL', venueId: coach.venueId, startsAt: istInstant(h, day), durationMin: 60, pricePaise: 80000 }).expect(201)).body[0];
    const book = async (who: any, slotId: string) => {
      const bk = (await ctx.http().post('/v1/bookings').set(who.auth).set('Idempotency-Key', key()).send({ type: 'ONE_ON_ONE', playerId: who.playerId, slotId }).expect(201)).body;
      const o = (await ctx.http().post('/v1/payments/orders').set(who.auth).set('Idempotency-Key', key()).send({ bookingId: bk.id }).expect(201)).body;
      await ctx.http().post(`/v1/_dev/payments/${o.paymentId}/succeed`).expect(200);
      return { bk, paymentId: o.paymentId as string };
    };
    const a = await adult(); const b = await adult();
    const s1 = await slot(3, '07:00'); const s2 = await slot(3, '09:00');
    const x = await book(a, s1.id); const y = await book(b, s2.id);
    const res = await ctx.http().post(`/v1/bookings/${x.bk.id}/cancel`).set(a.auth).send({}).expect(200);
    expect(res.body.refundEligible).toBe(true);
    expect((await ctx.prisma.refunds.findFirstOrThrow({ where: { payment_id: x.paymentId } }))).toMatchObject({ status: 'PROCESSED', approved_paise: 80000, reason: 'BOOKING_CANCELLED' });
    expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: x.paymentId } })).status).toBe('REFUNDED');
    // coach cancels the other one: always refunded
    await ctx.http().post(`/v1/bookings/${y.bk.id}/cancel`).set(coach.auth).send({ reason: 'Injury' }).expect(200);
    expect((await ctx.prisma.refunds.findFirstOrThrow({ where: { payment_id: y.paymentId } })).status).toBe('PROCESSED');
    // short notice by the student: no automatic refund
    const c = await adult();
    const near = await ctx.prisma.slots.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), coach_id: coach.coachId, sport_code: 'VOLLEYBALL', venue_id: coach.venueId, starts_at: new Date(Date.now() + 5 * 3_600_000), duration_min: 60, price_paise: 80000 } });
    const z = await book(c, near.id);
    expect((await ctx.http().post(`/v1/bookings/${z.bk.id}/cancel`).set(c.auth).send({}).expect(200)).body.refundEligible).toBe(false);
    expect(await ctx.prisma.refunds.count({ where: { payment_id: z.paymentId } })).toBe(0);
  });
});

import request from 'supertest';
import { batchBody, createTestApp, login, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { EnrolmentsService } from '../src/modules/enrolments/enrolments.service';
import { MockPaymentGateway } from '../src/adapters/payments/mock';

describe('payments: orders, webhook truth, invoices, dev endpoints (US-PAY-01, BR-37)', () => {
  let ctx: TestCtx; let n = 0; let gw: MockPaymentGateway;
  beforeAll(async () => { ctx = await createTestApp(); gw = new MockPaymentGateway(); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `pay-key-${Date.now()}-${n++}`;

  async function setup(batchExtra: any = {}, firstVerifiedDaysAgo?: number) {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    if (firstVerifiedDaysAgo != null) await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { first_verified_at: new Date(Date.now() - firstVerifiedDaysAgo * 86_400_000) } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 18, maxAge: 40, ...batchExtra })).expect(201)).body;
    return { coach, batch };
  }
  async function adult() {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    return { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
  }
  const enrol = (who: any, batchId: string, plan = 'MONTHLY') => ctx.http().post('/v1/enrolments').set(who.auth).set('Idempotency-Key', key()).send({ batchId, playerId: who.playerId, plan });
  const order = (who: any, body: any, k = key()) => ctx.http().post('/v1/payments/orders').set(who.auth).set('Idempotency-Key', k).send(body);
  const hook = (body: any, sig?: string) => {
    const raw = JSON.stringify(body);
    return ctx.http().post('/v1/webhooks/payments').set('Content-Type', 'application/json').set('X-Signature', sig ?? gw.signWebhook(raw)).send(raw);
  };
  const dev = (id: string, r: 'succeed' | 'fail') => ctx.http().post(`/v1/_dev/payments/${id}/${r}`);

  it('enrolment payment: order -> webhook capture -> ACTIVE, commission, invoice PDF, payment list', async () => {
    const { coach, batch } = await setup({}, 120);
    const a = await adult();
    const e = (await enrol(a, batch.id).expect(201)).body;
    const k = key();
    const o = await order(a, { enrolmentId: e.id }, k).expect(201);
    expectContract(o, '/payments/orders', 'post');
    expect(o.body).toMatchObject({ gateway: 'razorpay', amountPaise: 250000, currency: 'INR', mandate: null, prefill: { name: 'Sneha Menon', contact: `+91${a.phone}` } });
    expect(o.body.gatewayOrderId).toMatch(/^order_mock_/);
    expect((await order(a, { enrolmentId: e.id }, k).expect(201)).body.paymentId).toBe(o.body.paymentId); // same key replays
    expect((await order(a, { enrolmentId: e.id }).expect(201)).body.paymentId).toBe(o.body.paymentId); // new key resumes the open order
    const before = await ctx.http().get(`/v1/payments/${o.body.paymentId}`).set(a.auth).expect(200);
    expectContract(before, '/payments/{paymentId}', 'get');
    expect(before.body).toMatchObject({ status: 'CREATED', purpose: 'ENROLMENT', invoiceId: null });
    expect(before.body.description).toMatch(/^Evening Advanced · [A-Z][a-z]{2} \d{4}$/);
    expect(await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: e.id } })).toMatchObject({ status: 'PENDING_PAYMENT' }); // the client result alone changes nothing

    await dev(o.body.paymentId, 'succeed').expect(200);
    const row = await ctx.prisma.payments.findUniqueOrThrow({ where: { id: o.body.paymentId } });
    expect(row).toMatchObject({ status: 'CAPTURED', method: 'upi', commission_paise: 25000 }); // 10% after the free window
    expect(await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: e.id } })).toMatchObject({ status: 'ACTIVE', hold_expires_at: null });
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'PAYMENT_SUCCESS' } })).toBe(1);
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'ENROLMENT_CONFIRMED' } })).toBe(1);

    const after = (await ctx.http().get(`/v1/payments/${o.body.paymentId}`).set(a.auth).expect(200)).body;
    expect(after).toMatchObject({ status: 'CAPTURED', method: 'upi' });
    const mine = await ctx.http().get('/v1/me/payments').set(a.auth).expect(200);
    expectContract(mine, '/me/payments', 'get');
    expect(mine.body.items.map((p: any) => p.id)).toEqual([o.body.paymentId]);

    // invoice: numbered per financial year, GST wording, signed redirect, PDF bytes
    const inv = await ctx.prisma.invoices.findUniqueOrThrow({ where: { payment_id: o.body.paymentId } });
    expect(inv.number).toMatch(/^KV\/\d{4}-\d{2}\/\d{6}$/);
    const red = await ctx.http().get(`/v1/invoices/${after.invoiceId}/pdf`).set(a.auth).expect(302);
    expectContract(red, '/invoices/{invoiceId}/pdf', 'get');
    const pdf = await request(ctx.app.getHttpServer()).get(red.headers.location).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.body.toString('latin1')).toContain(inv.number);
    expect(pdf.body.toString('latin1')).toContain('GST not applicable');
    expect((await ctx.http().get(`/v1/invoices/${after.invoiceId}/pdf`).set(coach.auth).expect(302)).headers.location).toContain('/v1/files/invoices/');
    expectProblem(await ctx.http().get(`/v1/invoices/${after.invoiceId}/pdf`).set((await login(ctx)).auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get(red.headers.location.replace(/sig=[0-9a-f]+/, 'sig=00')), 403, 'FORBIDDEN');
    ctx.clock.freeze(new Date(Date.now() + 10 * 60_000));
    try { expectProblem(await ctx.http().get(red.headers.location), 403, 'FORBIDDEN'); } finally { ctx.clock.unfreeze(); }
    expectProblem(await ctx.http().get(`/v1/payments/${o.body.paymentId}`).set((await login(ctx)).auth), 404, 'NOT_FOUND');
    expectProblem(await order(a, { enrolmentId: e.id }), 409, 'CONFLICT'); // already active
  });

  it('BR-37: no commission in the first 90 days after first verification', async () => {
    const { batch } = await setup({}, 10);
    const a = await adult();
    const e = (await enrol(a, batch.id).expect(201)).body;
    const o = (await order(a, { enrolmentId: e.id }).expect(201)).body;
    await dev(o.paymentId, 'succeed').expect(200);
    expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: o.paymentId } })).commission_paise).toBe(0);
  });

  it('failed payment keeps the hold; retry makes a new order; late success after failure still captures', async () => {
    const { batch } = await setup();
    const a = await adult();
    const e = (await enrol(a, batch.id).expect(201)).body;
    const o1 = (await order(a, { enrolmentId: e.id }).expect(201)).body;
    await dev(o1.paymentId, 'fail').expect(200);
    const failed = (await ctx.http().get(`/v1/payments/${o1.paymentId}`).set(a.auth)).body;
    expect(failed).toMatchObject({ status: 'FAILED', failureReason: 'Declined by bank (dev)' });
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'PAYMENT_FAILED' } })).toBe(1);
    expect((await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: e.id } })).status).toBe('PENDING_PAYMENT');
    const o2 = (await order(a, { enrolmentId: e.id }).expect(201)).body;
    expect(o2.paymentId).not.toBe(o1.paymentId);
    await dev(o2.paymentId, 'succeed').expect(200);
    expect((await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: e.id } })).status).toBe('ACTIVE');
    expect((await ctx.http().get('/v1/me/payments').set(a.auth)).body.items.map((p: any) => p.status).sort()).toEqual(['CAPTURED', 'FAILED']);
  });

  it('webhook: bad signature 401, duplicate event ignored, unknown order acknowledged, malformed 400', async () => {
    const { batch } = await setup();
    const a = await adult();
    const e = (await enrol(a, batch.id).expect(201)).body;
    const o = (await order(a, { enrolmentId: e.id }).expect(201)).body;
    const ev = { id: `evt_${key()}`, event: 'payment.captured', payload: { orderId: o.gatewayOrderId, paymentId: `pay_${key()}`, method: 'card' } };
    expectProblem(await hook(ev, 'deadbeef'), 401, 'UNAUTHORIZED');
    expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: o.paymentId } })).status).toBe('CREATED');
    const ok = await hook(ev).expect(200);
    expect(ok.body).toEqual({ received: true });
    expect((await hook(ev).expect(200)).body).toMatchObject({ duplicate: true });
    expect(await ctx.prisma.invoices.count({ where: { payment_id: o.paymentId } })).toBe(1);
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'PAYMENT_SUCCESS' } })).toBe(1);
    // a second event id for the same captured payment does not double-process
    await hook({ ...ev, id: `evt_${key()}` }).expect(200);
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'PAYMENT_SUCCESS' } })).toBe(1);
    await hook({ id: `evt_${key()}`, event: 'payment.captured', payload: { orderId: 'order_unknown' } }).expect(200);
    expectProblem(await hook({ id: 'x', event: 'refund.created', payload: { orderId: 'o' } }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/webhooks/payments').set('Content-Type', 'application/json').send('{}'), 401, 'UNAUTHORIZED');
  });

  it('trial booking with a fee: HELD -> pay -> CONFIRMED with roster entry; AutoPay rules', async () => {
    const { batch } = await setup({ trialFeePaise: 5000, quarterlyEnabled: true, quarterlyDiscountPct: 10 });
    const sessions = (await ctx.prisma.sessions.findMany({ where: { batch_id: batch.id }, orderBy: { starts_at: 'asc' } }));
    const a = await adult();
    const bk = (await ctx.http().post('/v1/bookings').set(a.auth).set('Idempotency-Key', key()).send({ type: 'TRIAL', playerId: a.playerId, sessionId: sessions[0].id }).expect(201)).body;
    expect(bk).toMatchObject({ status: 'HELD', pricePaise: 5000 });
    const o = await order(a, { bookingId: bk.id }).expect(201);
    expect(o.body.amountPaise).toBe(5000);
    await dev(o.body.paymentId, 'succeed').expect(200);
    expect((await ctx.http().get(`/v1/bookings/${bk.id}`).set(a.auth)).body.status).toBe('CONFIRMED');
    expect(await ctx.prisma.session_participants.count({ where: { booking_id: bk.id } })).toBe(1);
    expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: o.body.paymentId } })).purpose).toBe('TRIAL');
    const c = await adult();
    const bk2 = (await ctx.http().post('/v1/bookings').set(c.auth).set('Idempotency-Key', key()).send({ type: 'TRIAL', playerId: c.playerId, sessionId: sessions[0].id }).expect(201)).body;
    expectProblem(await order(c, { bookingId: bk2.id, enableAutopay: true }), 422, 'VALIDATION_FAILED');
    // autopay mandate terms on a monthly enrolment
    const b2 = await adult();
    const e2 = (await enrol(b2, batch.id).expect(201)).body;
    const o2 = await order(b2, { enrolmentId: e2.id, enableAutopay: true }).expect(201);
    expect(o2.body.mandate).toEqual({ maxAmountPaise: 300000, frequency: 'MONTHLY' });
    const b3 = await adult();
    const e3 = (await enrol(b3, batch.id, 'QUARTERLY').expect(201)).body;
    expectProblem(await order(b3, { enrolmentId: e3.id, enableAutopay: true }), 422, 'VALIDATION_FAILED');
  });

  it('order validation: exactly one target, ownership, free items, expired holds', async () => {
    const { batch } = await setup();
    const a = await adult();
    expectProblem(await order(a, {}), 400, 'VALIDATION_FAILED');
    expectProblem(await order(a, { enrolmentId: '0190a000-0000-7000-8000-000000000001', bookingId: '0190a000-0000-7000-8000-000000000002' }), 400, 'VALIDATION_FAILED');
    const e = (await enrol(a, batch.id).expect(201)).body;
    expectProblem(await order(await adult(), { enrolmentId: e.id }), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().post('/v1/payments/orders').set(a.auth).send({ enrolmentId: e.id }), 400, 'VALIDATION_FAILED'); // Idempotency-Key required
    expectProblem(await ctx.http().post('/v1/payments/orders').send({ enrolmentId: e.id }), 401, 'UNAUTHORIZED');
    const free = await setup({ feePaise: 0 });
    const f = (await enrol(a, free.batch.id).expect(201)).body;
    expectProblem(await order(a, { enrolmentId: f.id }), 409, 'CONFLICT');
    ctx.clock.freeze(new Date(Date.now() + 16 * 60_000));
    try { expectProblem(await order(a, { enrolmentId: e.id }), 409, 'HOLD_EXPIRED'); } finally { ctx.clock.unfreeze(); }
    expectProblem(await dev('0190a000-0000-7000-8000-000000000003', 'succeed'), 404, 'NOT_FOUND');
  });

  it('payment after the hold ran out and the seat was re-offered: captured, not fulfilled, full refund queued', async () => {
    const { batch } = await setup({ capacity: 1 });
    const a = await adult(); const b = await adult();
    const ea = (await enrol(a, batch.id).expect(201)).body;
    const eb = (await enrol(b, batch.id).expect(201)).body;
    expect(eb.status).toBe('WAITLISTED');
    const o = (await order(a, { enrolmentId: ea.id }).expect(201)).body;
    ctx.clock.freeze(new Date(Date.now() + 16 * 60_000));
    try {
      await ctx.app.get(EnrolmentsService).expireDue();
      expect((await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: eb.id } })).status).toBe('OFFERED');
      await dev(o.paymentId, 'succeed').expect(200);
    } finally { ctx.clock.unfreeze(); }
    expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: o.paymentId } })).status).toBe('CAPTURED');
    expect((await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: ea.id } })).status).toBe('EXPIRED');
    expect(await ctx.prisma.refunds.findFirstOrThrow({ where: { payment_id: o.paymentId } })).toMatchObject({ status: 'APPROVED', approved_paise: 250000, computed_paise: 250000 });
    expect(await ctx.prisma.audit_log.count({ where: { action: 'PAYMENT_UNFULFILLED', entity_id: o.paymentId } })).toBe(1);
  });
});

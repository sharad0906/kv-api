import { batchBody, createTestApp, login, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectProblem } from './support/contract';
import { PAYMENT_GATEWAY } from '../src/adapters/payments/payment-gateway';
import { MockPaymentGateway } from '../src/adapters/payments/mock';
import { addDays, istToUtc } from '../src/domain/time';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { RenewalsService } from '../src/modules/payments/renewals.service';

describe('UPI AutoPay mandates and renewals (US-PAY-02, BR-35)', () => {
  let ctx: TestCtx; let n = 0; let gw: MockPaymentGateway; let renewals: RenewalsService;
  beforeAll(async () => { ctx = await createTestApp(); gw = ctx.app.get(PAYMENT_GATEWAY); renewals = ctx.app.get(RenewalsService); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `rn-key-${Date.now()}-${n++}`;
  const at = (date: string) => ctx.clock.freeze(istToUtc(date, '12:00'));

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
  /** enrol + pay (optionally with AutoPay) -> ACTIVE enrolment */
  async function activeEnrolment(who: any, batchId: string, autopay: boolean) {
    const e = (await ctx.http().post('/v1/enrolments').set(who.auth).set('Idempotency-Key', key()).send({ batchId, playerId: who.playerId, plan: 'MONTHLY' }).expect(201)).body;
    const o = (await ctx.http().post('/v1/payments/orders').set(who.auth).set('Idempotency-Key', key()).send({ enrolmentId: e.id, enableAutopay: autopay }).expect(201)).body;
    await ctx.http().post(`/v1/_dev/payments/${o.paymentId}/succeed`).expect(200);
    return (await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: e.id } }));
  }
  const dateOf = (d: Date) => d.toISOString().slice(0, 10);
  const row = (id: string) => ctx.prisma.enrolments.findUniqueOrThrow({ where: { id } });
  const notes = (userId: string, event: string) => ctx.prisma.notifications.count({ where: { user_id: userId, event } });

  it('AutoPay opt-in creates a mandate on first capture; debit on the last cycle day renews the cycle', async () => {
    const { batch } = await setup();
    const a = await adult();
    const e = await activeEnrolment(a, batch.id, true);
    expect(e.autopay_mandate_id).toMatch(/^mandate_mock_/);
    expect(await notes(a.userId, 'AUTOPAY_ACTIVATED')).toBe(1);
    expect((await ctx.http().get(`/v1/enrolments/${e.id}`).set(a.auth)).body.autopayActive).toBe(true);
    const end = dateOf(e.cycle_end!);
    const spy = jest.spyOn(ctx.app.get(NotificationsService), 'notify');
    try {
      at(addDays(end, -3));
      expect(await renewals.run({ batchId: batch.id })).toMatchObject({ due: expect.any(Number) });
      expect((await row(e.id)).status).toBe('RENEWAL_DUE');
      expect(await notes(a.userId, 'RENEWAL_DUE')).toBe(0); // AutoPay users get the debit heads-up instead
      at(addDays(end, -2)); await renewals.run({ batchId: batch.id }); await renewals.run({ batchId: batch.id });
      expect(spy.mock.calls.filter((c) => c[0].event === 'AUTOPAY_UPCOMING' && c[0].userId === a.userId)).toHaveLength(1); // push/SMS only, no inbox row
      at(end);
      const r = await renewals.run({ batchId: batch.id });
      expect(r.charged).toBeGreaterThanOrEqual(1);
      await renewals.run({ batchId: batch.id }); // no double debit
      const after = await row(e.id);
      expect(after.status).toBe('ACTIVE');
      expect(dateOf(after.cycle_start!)).toBe(addDays(end, 1));
      expect(after.cycle_end!.getTime()).toBeGreaterThan(e.cycle_end!.getTime());
      const pays = await ctx.prisma.payments.findMany({ where: { enrolment_id: e.id }, orderBy: { created_at: 'asc' } });
      expect(pays.map((p) => [p.purpose, p.status])).toEqual([['ENROLMENT', 'CAPTURED'], ['RENEWAL', 'CAPTURED']]);
      expect(await ctx.prisma.invoices.count({ where: { payment_id: pays[1].id } })).toBe(1);
      expect(await ctx.prisma.session_participants.count({ where: { enrolment_id: e.id } })).toBeGreaterThan(0);
    } finally { ctx.clock.unfreeze(); spy.mockRestore(); }
  });

  it('failed debit keeps RENEWAL_DUE for manual payment; unpaid 3 days after cycle end lapses and offers the seat', async () => {
    const { batch } = await setup({ capacity: 1 });
    const a = await adult(); const w = await adult();
    const e = await activeEnrolment(a, batch.id, true);
    const waiting = (await ctx.http().post('/v1/enrolments').set(w.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: w.playerId, plan: 'MONTHLY' }).expect(201)).body;
    expect(waiting.status).toBe('WAITLISTED');
    gw.failingMandates.add(e.autopay_mandate_id!);
    const end = dateOf(e.cycle_end!);
    try {
      at(end);
      expect((await renewals.run({ batchId: batch.id })).chargeFailed).toBe(1);
      expect((await row(e.id)).status).toBe('RENEWAL_DUE');
      expect((await ctx.prisma.payments.findFirstOrThrow({ where: { enrolment_id: e.id, purpose: 'RENEWAL' } })).status).toBe('FAILED');
      expect(await notes(a.userId, 'PAYMENT_FAILED')).toBe(1);
      at(addDays(end, 3)); await renewals.run({ batchId: batch.id });
      expect((await row(e.id)).status).toBe('RENEWAL_DUE'); // still inside the grace period
      at(addDays(end, 4));
      expect((await renewals.run({ batchId: batch.id })).lapsed).toBe(1);
      expect(await row(e.id)).toMatchObject({ status: 'LAPSED', autopay_mandate_id: null });
      expect(await ctx.prisma.session_participants.count({ where: { enrolment_id: e.id, sessions: { starts_at: { gt: ctx.clock.now() } } } })).toBe(0);
      expect((await row(waiting.id)).status).toBe('OFFERED');
      expect(await notes(a.userId, 'ENROLMENT_LAPSED')).toBe(1);
    } finally { ctx.clock.unfreeze(); gw.failingMandates.clear(); }
  });

  it('without AutoPay: reminders at D-3, D-1, D0 (once each); manual renewal payment advances the cycle', async () => {
    const { batch } = await setup();
    const a = await adult();
    const e = await activeEnrolment(a, batch.id, false);
    expect(e.autopay_mandate_id).toBeNull();
    const end = dateOf(e.cycle_end!);
    try {
      for (const d of [-4, -3, -3, -2, -1, -1, 0, 0]) { at(addDays(end, d)); await renewals.run({ batchId: batch.id }); }
      expect(await notes(a.userId, 'RENEWAL_DUE')).toBe(3);
      expect((await row(e.id)).status).toBe('RENEWAL_DUE');
      const o = (await ctx.http().post('/v1/payments/orders').set(a.auth).set('Idempotency-Key', key()).send({ enrolmentId: e.id }).expect(201)).body;
      expect(o.amountPaise).toBe(250000);
      await ctx.http().post(`/v1/_dev/payments/${o.paymentId}/succeed`).expect(200);
      const after = await row(e.id);
      expect(after.status).toBe('ACTIVE');
      expect(dateOf(after.cycle_start!)).toBe(addDays(end, 1));
      expect((await ctx.prisma.payments.findUniqueOrThrow({ where: { id: o.paymentId } })).purpose).toBe('RENEWAL');
    } finally { ctx.clock.unfreeze(); }
  });

  it('stopped renewals are not chased; cancelling the mandate works once', async () => {
    const { batch } = await setup();
    const a = await adult();
    const e = await activeEnrolment(a, batch.id, true);
    await ctx.http().delete(`/v1/autopay/mandates/${e.id}`).set(a.auth).expect(204);
    expect(gw.cancelledMandates).toContain(e.autopay_mandate_id);
    expect((await row(e.id)).autopay_mandate_id).toBeNull();
    expect((await ctx.http().get(`/v1/enrolments/${e.id}`).set(a.auth)).body.autopayActive).toBe(false);
    expectProblem(await ctx.http().delete(`/v1/autopay/mandates/${e.id}`).set(a.auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().delete(`/v1/autopay/mandates/${e.id}`).set((await login(ctx)).auth), 404, 'NOT_FOUND');
    await ctx.http().post(`/v1/enrolments/${e.id}/cancel`).set(a.auth).expect(200); // stop renewal
    try {
      at(dateOf(e.cycle_end!)); await renewals.run({ batchId: batch.id });
      expect((await row(e.id)).status).toBe('ACTIVE'); // no RENEWAL_DUE for a stopped enrolment
      expect(await notes(a.userId, 'RENEWAL_DUE')).toBe(0);
    } finally { ctx.clock.unfreeze(); }
  });
});

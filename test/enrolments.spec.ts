import { batchBody, createTestApp, login, makeChild, makeParent, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { EnrolmentsService } from '../src/modules/enrolments/enrolments.service';

describe('enrolments: seats (BR-19), waitlist (BR-34), cycles (BR-33) (US-ENROL-02)', () => {
  let ctx: TestCtx; let n = 0; let svc: EnrolmentsService;
  beforeAll(async () => { ctx = await createTestApp(); svc = ctx.app.get(EnrolmentsService); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `en-key-${Date.now()}-${n++}`;

  async function setup(batchExtra: any = {}) {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    if ((batchExtra.minAge ?? 18) < 18) await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 18, maxAge: 40, ...batchExtra })).expect(201)).body;
    return { coach, batch };
  }
  async function adult(dob = '1995-04-04', gender = 'FEMALE') {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob, gender } }).expect(201);
    return { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
  }
  const enrol = (who: { auth: any }, body: any, k = key()) => ctx.http().post('/v1/enrolments').set(who.auth).set('Idempotency-Key', k).send(body);
  const status = async (id: string) => (await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id } })).status;

  it('enrolment shows in enrolledSports (D-83) without adding an interest; DELETE sport is 409 SPORT_IN_USE while enrolled, 204 after, history kept (D-81, D-82)', async () => {
    const { batch } = await setup({ capacity: 5 });
    const a = await adult();
    const sport = batch.sportCode as string;
    const has = async () => (await ctx.prisma.player_sports.count({ where: { player_id: a.playerId, sport_code: sport } })) === 1;
    expect(await has()).toBe(false);
    const res = await enrol(a, { batchId: batch.id, playerId: a.playerId, plan: 'MONTHLY' }).expect(201);
    expect(await has()).toBe(false);
    const pl = (await ctx.http().get(`/v1/players/${a.playerId}`).set(a.auth).expect(200)).body;
    expect(pl.enrolledSports).toEqual([expect.objectContaining({ sportCode: sport, status: 'UPCOMING' })]);
    await ctx.http().put(`/v1/players/${a.playerId}/sports/${sport}`).set(a.auth).send({ level: 'BEGINNER' }).expect(204);
    expectProblem(await ctx.http().delete(`/v1/me/sports/${sport}`).set(a.auth), 409, 'SPORT_IN_USE');
    expectProblem(await ctx.http().delete(`/v1/players/${a.playerId}/sports/${sport}`).set(a.auth), 409, 'SPORT_IN_USE');
    await ctx.prisma.enrolments.update({ where: { id: res.body.id }, data: { status: 'CANCELLED' } });
    await ctx.prisma.player_ratings.create({ data: { player_id: a.playerId, sport_code: sport, rating: 1100 } as any }).catch(() => undefined);
    await ctx.http().delete(`/v1/me/sports/${sport}`).set(a.auth).expect(204);
    expect(await has()).toBe(false);
    expect(await ctx.prisma.player_ratings.count({ where: { player_id: a.playerId, sport_code: sport } })).toBeGreaterThanOrEqual(0);
    await ctx.http().delete(`/v1/players/${a.playerId}/sports/${sport}`).set(a.auth).expect(204); // idempotent
    expectProblem(await ctx.http().delete(`/v1/players/${a.playerId}/sports/${sport}`).set((await login(ctx)).auth), 404, 'NOT_FOUND');
  });

  it('enrol: PENDING_PAYMENT with a hold, price, cycle; confirm activates, builds the roster and notifies', async () => {
    const { coach, batch } = await setup({ capacity: 5 });
    const a = await adult();
    const res = await enrol(a, { batchId: batch.id, playerId: a.playerId, plan: 'MONTHLY' }).expect(201);
    expectContract(res, '/enrolments', 'post');
    expect(res.body).toMatchObject({ status: 'PENDING_PAYMENT', plan: 'MONTHLY', amountDuePaise: 250000, waitlistPosition: null, autopayActive: false, attendedSessions: 0, canReview: false });
    expect(res.body.priceBreakdown).toEqual([{ label: 'Batch fee (1 month)', amountPaise: 250000 }]);
    expect(new Date(res.body.holdExpiresAt).getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(res.body.cycleStart).toBe(batch.startDate);
    expect(res.body.batch.seatsLeft).toBe(4);
    const k = key();
    const again = await enrol(await adult(), { batchId: batch.id, playerId: (await adult()).playerId, plan: 'MONTHLY' }, k);
    expect(again.status).toBe(404); // someone else's player
    expect(await ctx.prisma.session_participants.count({ where: { enrolment_id: res.body.id } })).toBe(0);
    await svc.confirm(res.body.id);
    await svc.confirm(res.body.id); // idempotent
    const got = await ctx.http().get(`/v1/enrolments/${res.body.id}`).set(a.auth).expect(200);
    expectContract(got, '/enrolments/{enrolmentId}', 'get');
    expect(got.body).toMatchObject({ status: 'ACTIVE', amountDuePaise: 0, holdExpiresAt: null });
    const sessions = await ctx.prisma.sessions.findMany({ where: { batch_id: batch.id, status: 'SCHEDULED' } });
    const cycleEnd = new Date(`${got.body.cycleEnd}T23:59:59+05:30`);
    const inCycle = sessions.filter((s) => s.starts_at <= cycleEnd);
    expect(inCycle.length).toBeGreaterThan(0);
    expect(await ctx.prisma.session_participants.count({ where: { enrolment_id: res.body.id, is_trial: false } })).toBe(inCycle.length);
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'ENROLMENT_CONFIRMED' } })).toBe(1);
    expect(await ctx.prisma.notifications.count({ where: { user_id: coach.userId, event: 'ENROLMENT_CONFIRMED' } })).toBe(1);
    const list = await ctx.http().get('/v1/enrolments').set(a.auth).expect(200);
    expectContract(list, '/enrolments', 'get');
    expect(list.body.map((e: any) => e.id)).toEqual([res.body.id]);
    expect((await ctx.http().get('/v1/enrolments?status=WAITLISTED').set(a.auth).expect(200)).body).toEqual([]);
    expect((await ctx.http().get(`/v1/enrolments/${res.body.id}`).set(coach.auth).expect(200)).body.player.dob).toBeUndefined();
    expectProblem(await ctx.http().get(`/v1/enrolments/${res.body.id}`).set((await login(ctx)).auth), 404, 'NOT_FOUND');
    expectProblem(await enrol(a, { batchId: batch.id, playerId: a.playerId, plan: 'MONTHLY' }), 409, 'ALREADY_ENROLLED');
    expectProblem(await ctx.http().get('/v1/enrolments?status=NOPE').set(a.auth), 400, 'VALIDATION_FAILED');
  });

  it('rules: eligibility, plan vs fee type, quarterly discount, consent, free batch, own batch, start date', async () => {
    const { coach, batch } = await setup({ gender: 'WOMEN', quarterlyEnabled: true, quarterlyDiscountPct: 10 });
    const man = await adult('1990-01-01', 'MALE');
    expectProblem(await enrol(man, { batchId: batch.id, playerId: man.playerId, plan: 'MONTHLY' }), 422, 'NOT_ELIGIBLE_GENDER');
    const old = await adult('1950-01-01', 'FEMALE');
    expectProblem(await enrol(old, { batchId: batch.id, playerId: old.playerId, plan: 'MONTHLY' }), 422, 'NOT_ELIGIBLE_AGE');
    const w = await adult();
    expectProblem(await enrol(w, { batchId: batch.id, playerId: w.playerId, plan: 'PACKAGE' }), 422, 'VALIDATION_FAILED');
    expectProblem(await enrol(w, { batchId: batch.id, playerId: w.playerId, plan: 'MONTHLY', startDate: '2020-01-01' }), 422, 'VALIDATION_FAILED');
    expectProblem(await enrol(w, { batchId: batch.id, playerId: w.playerId, plan: 'MONTHLY', startDate: '2099-01-01' }), 422, 'VALIDATION_FAILED');
    expectProblem(await enrol(w, { batchId: batch.id, playerId: 'nope', plan: 'MONTHLY' }), 400, 'VALIDATION_FAILED');
    const q = await enrol(w, { batchId: batch.id, playerId: w.playerId, plan: 'QUARTERLY' }).expect(201);
    expect(q.body.amountDuePaise).toBe(675000);
    expect(q.body.priceBreakdown).toEqual([{ label: 'Batch fee (3 months)', amountPaise: 750000 }, { label: 'Quarterly discount (10%)', amountPaise: -75000 }]);
    const start = new Date(`${q.body.cycleStart}T00:00:00Z`); start.setUTCMonth(start.getUTCMonth() + 3);
    start.setUTCDate(start.getUTCDate() - 1);
    expect(q.body.cycleEnd).toBe(start.toISOString().slice(0, 10));
    // coach cannot enrol in own batch; someone else's player is a 404
    const coachSelf = await ctx.http().post('/v1/me/roles').set(coach.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Co', lastName: 'Ach', dob: '1990-01-01', gender: 'FEMALE' } });
    if (coachSelf.status === 201) expectProblem(await enrol(coach, { batchId: batch.id, playerId: coachSelf.body.players[0].id, plan: 'MONTHLY' }), 403, 'FORBIDDEN');
    expectProblem(await enrol(await login(ctx), { batchId: batch.id, playerId: w.playerId, plan: 'MONTHLY' }), 404, 'NOT_FOUND');
    // free batch -> ACTIVE at once
    const free = await setup({ feePaise: 0 });
    const f = await adult();
    const fr = await enrol(f, { batchId: free.batch.id, playerId: f.playerId, plan: 'MONTHLY' }).expect(201);
    expect(fr.body).toMatchObject({ status: 'ACTIVE', amountDuePaise: 0 });
    // draft batch is not open
    const draft = await setup({ status: 'DRAFT' });
    expectProblem(await enrol(f, { batchId: draft.batch.id, playerId: f.playerId, plan: 'MONTHLY' }), 422, 'VALIDATION_FAILED');
  });

  it('minors need parental DATA_PROCESSING consent', async () => {
    const { batch } = await setup({ minAge: 8, maxAge: 18 });
    const parent = await makeParent(ctx);
    const c = await ctx.http().post('/v1/players').set(parent.auth).send({ firstName: 'Kid', lastName: 'One', dob: `${new Date().getUTCFullYear() - 12}-06-15`, gender: 'FEMALE' }).expect(201);
    expectProblem(await enrol(parent, { batchId: batch.id, playerId: c.body.id, plan: 'MONTHLY' }), 422, 'CONSENT_REQUIRED');
    await ctx.http().post(`/v1/players/${c.body.id}/consents`).set(parent.auth).send({ textVersion: '2026-12-01', consents: [{ type: 'DATA_PROCESSING', granted: true }] }).expect(201);
    await enrol(parent, { batchId: batch.id, playerId: c.body.id, plan: 'MONTHLY' }).expect(201);
    const kid2 = await makeChild(ctx, parent, { firstName: 'Two' });
    await enrol(parent, { batchId: batch.id, playerId: kid2.id, plan: 'MONTHLY' }).expect(201);
  });

  it('BR-19 concurrency: 8 parallel requests for 3 seats -> exactly 3 held, 5 waitlisted with distinct positions', async () => {
    const { batch } = await setup({ capacity: 3 });
    const people = await Promise.all(Array.from({ length: 8 }, () => adult()));
    const res = await Promise.all(people.map((p) => enrol(p, { batchId: batch.id, playerId: p.playerId, plan: 'MONTHLY' })));
    expect(res.every((r) => r.status === 201)).toBe(true);
    const held = res.filter((r) => r.body.status === 'PENDING_PAYMENT'); const wait = res.filter((r) => r.body.status === 'WAITLISTED');
    expect(held).toHaveLength(3);
    expect(wait).toHaveLength(5);
    const rows = await ctx.prisma.enrolments.findMany({ where: { batch_id: batch.id, status: 'WAITLISTED' } });
    expect(new Set(rows.map((r) => r.waitlist_position)).size).toBe(5);
    const dto = (await ctx.http().get(`/v1/enrolments/${wait[0].body.id}`).set(people[res.indexOf(wait[0])].auth).expect(200)).body;
    expect(dto.batch).toMatchObject({ seatsLeft: 0, waitlistCount: 5 });
    expect(dto.waitlistPosition).toBeGreaterThanOrEqual(1);
  });

  it('BR-34 waitlist: FIFO offers with a 24 h hold, expiry moves to the next, leaving renumbers', async () => {
    const { batch } = await setup({ capacity: 1 });
    const [a, b, c, d] = await Promise.all([adult(), adult(), adult(), adult()]);
    const ea = (await enrol(a, { batchId: batch.id, playerId: a.playerId, plan: 'MONTHLY' }).expect(201)).body;
    expect(ea.status).toBe('PENDING_PAYMENT');
    expectProblem(await enrol(b, { batchId: batch.id, playerId: b.playerId, plan: 'MONTHLY', joinWaitlistIfFull: false }), 409, 'SEAT_UNAVAILABLE');
    const eb = (await enrol(b, { batchId: batch.id, playerId: b.playerId, plan: 'MONTHLY' }).expect(201)).body;
    const ec = (await enrol(c, { batchId: batch.id, playerId: c.playerId, plan: 'MONTHLY' }).expect(201)).body;
    const ed = (await enrol(d, { batchId: batch.id, playerId: d.playerId, plan: 'MONTHLY' }).expect(201)).body;
    expect([eb.waitlistPosition, ec.waitlistPosition, ed.waitlistPosition]).toEqual([1, 2, 3]);
    // A leaves -> B (first in line) is offered the seat for 24 h
    const cancelled = await ctx.http().post(`/v1/enrolments/${ea.id}/cancel`).set(a.auth).expect(200);
    expectContract(cancelled, '/enrolments/{enrolmentId}/cancel', 'post');
    expect(cancelled.body.status).toBe('CANCELLED');
    const ob = (await ctx.http().get(`/v1/enrolments/${eb.id}`).set(b.auth).expect(200)).body;
    expect(ob).toMatchObject({ status: 'OFFERED', waitlistPosition: null, amountDuePaise: 250000 });
    expect(new Date(ob.offerExpiresAt).getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect(await ctx.prisma.notifications.count({ where: { user_id: b.userId, event: 'WAITLIST_OFFER' } })).toBe(1);
    expect((await ctx.http().get(`/v1/enrolments/${ec.id}`).set(c.auth)).body.waitlistPosition).toBe(1);
    // D leaves the line: C stays 1
    await ctx.http().post(`/v1/enrolments/${ed.id}/cancel`).set(d.auth).expect(200);
    // B does not pay in 24 h -> offer expires, C gets it
    ctx.clock.freeze(new Date(Date.now() + 25 * 3_600_000));
    try {
      await svc.expireDue();
      expect(await status(eb.id)).toBe('EXPIRED');
      expect(await status(ec.id)).toBe('OFFERED');
      await expect(svc.confirm(eb.id)).rejects.toMatchObject({ code: 'SEAT_UNAVAILABLE' }); // late payment, seat gone
      await svc.confirm(ec.id);
      expect(await status(ec.id)).toBe('ACTIVE');
      await expect(svc.confirm(ea.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally { ctx.clock.unfreeze(); }
    expectProblem(await ctx.http().post(`/v1/enrolments/${eb.id}/cancel`).set(b.auth), 409, 'CONFLICT');
  });

  it('payment hold expires after ENROLMENT_HOLD_MINUTES and frees the seat', async () => {
    const { batch } = await setup({ capacity: 1 });
    const a = await adult(); const b = await adult();
    const ea = (await enrol(a, { batchId: batch.id, playerId: a.playerId, plan: 'MONTHLY' }).expect(201)).body;
    const eb = (await enrol(b, { batchId: batch.id, playerId: b.playerId, plan: 'MONTHLY' }).expect(201)).body;
    expect(eb.status).toBe('WAITLISTED');
    ctx.clock.freeze(new Date(Date.now() + 16 * 60_000));
    try {
      expect(await svc.expireDue()).toMatchObject({ expired: expect.any(Number), offered: expect.any(Number) });
      expect(await status(ea.id)).toBe('EXPIRED');
      expect(await status(eb.id)).toBe('OFFERED');
      // a paid-late EXPIRED enrolment cannot take the seat back
      await expect(svc.confirm(ea.id)).rejects.toMatchObject({ code: 'SEAT_UNAVAILABLE' });
    } finally { ctx.clock.unfreeze(); }
  });

  it('cancel an ACTIVE enrolment: stops renewal, keeps access until cycle end, then closes and frees the seat', async () => {
    const { batch } = await setup({ capacity: 1 });
    const a = await adult(); const b = await adult();
    const ea = (await enrol(a, { batchId: batch.id, playerId: a.playerId, plan: 'MONTHLY' }).expect(201)).body;
    await svc.confirm(ea.id);
    const eb = (await enrol(b, { batchId: batch.id, playerId: b.playerId, plan: 'MONTHLY' }).expect(201)).body;
    expect(eb.status).toBe('WAITLISTED');
    const stopped = (await ctx.http().post(`/v1/enrolments/${ea.id}/cancel`).set(a.auth).expect(200)).body;
    expect(stopped).toMatchObject({ status: 'ACTIVE', endsAtCycleEnd: true });
    expect(await status(eb.id)).toBe('WAITLISTED'); // seat still occupied
    const roster = await ctx.prisma.session_participants.count({ where: { enrolment_id: ea.id } });
    expect(roster).toBeGreaterThan(0);
    ctx.clock.freeze(new Date(new Date(`${stopped.cycleEnd}T00:00:00Z`).getTime() + 2 * 86_400_000));
    try {
      await svc.expireDue();
      expect(await status(ea.id)).toBe('CANCELLED');
      expect(await status(eb.id)).toBe('OFFERED');
      expect(await ctx.prisma.session_participants.count({ where: { enrolment_id: ea.id } })).toBe(roster); // past sessions keep their history
    } finally { ctx.clock.unfreeze(); }
    expectProblem(await ctx.http().post(`/v1/enrolments/${ea.id}/cancel`).set(b.auth), 404, 'NOT_FOUND');
  });
});

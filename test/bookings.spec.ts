import { batchBody, childBody, createTestApp, istInstant, login, makeChild, makeParent, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { BookingsService } from '../src/modules/bookings/bookings.service';

describe('bookings: trial (BR-32) and 1-on-1, holds, cancel (US-ENROL-01)', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `bk-key-${Date.now()}-${n++}`;

  async function setup(batchExtra: any = {}, verified = true) {
    const coach = await makeVenueCoach(ctx);
    if (verified) await verifyCoach(ctx, coach.coachId);
    if ((batchExtra.minAge ?? 18) < 18) await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 18, maxAge: 40, ...batchExtra }))).body;
    const sessions = (await ctx.http().get(`/v1/batches/${batch.id}/sessions`).set(coach.auth)).body;
    return { coach, batch, session: sessions[0] };
  }
  async function adult() {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    return { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
  }
  const book = (who: { auth: any }, body: any, k = key()) => ctx.http().post('/v1/bookings').set(who.auth).set('Idempotency-Key', k).send(body);

  it('free trial on a batch session: CONFIRMED, roster entry, notifications, contract', async () => {
    const { coach, session } = await setup();
    const a = await adult();
    const res = await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: session.id }).expect(201);
    expectContract(res, '/bookings', 'post');
    expect(res.body).toMatchObject({ type: 'TRIAL', status: 'CONFIRMED', pricePaise: 0, holdExpiresAt: null, sportCode: 'VOLLEYBALL' });
    expect(res.body.session.id).toBe(session.id);
    expect(res.body.player.displayName).toBe('Sneha M');
    expect(res.body.coach.id).toBe(coach.coachId);
    const part = await ctx.prisma.session_participants.findFirstOrThrow({ where: { session_id: session.id, player_id: a.playerId } });
    expect(part).toMatchObject({ is_trial: true, booking_id: res.body.id });
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'TRIAL_BOOKED' } })).toBe(1);
    expect(await ctx.prisma.notifications.count({ where: { user_id: coach.userId, event: 'TRIAL_BOOKED_COACH' } })).toBe(1);
    const got = await ctx.http().get(`/v1/bookings/${res.body.id}`).set(a.auth).expect(200);
    expectContract(got, '/bookings/{bookingId}', 'get');
    const asCoach = await ctx.http().get(`/v1/bookings/${res.body.id}`).set(coach.auth).expect(200);
    expect(asCoach.body.player.dob).toBeUndefined(); // coach never sees dob
    const stranger = await login(ctx);
    expectProblem(await ctx.http().get(`/v1/bookings/${res.body.id}`).set(stranger.auth), 404, 'NOT_FOUND');
  });

  it('BR-32: one trial per player per coach per sport; a child is a separate player', async () => {
    const { session } = await setup({ minAge: 8, maxAge: 40 });
    const parent = await makeParent(ctx);
    const kid = await makeChild(ctx, parent);
    const kid2 = await makeChild(ctx, parent, { firstName: 'Tara' });
    await book(parent, { type: 'TRIAL', playerId: kid.id, sessionId: session.id }).expect(201);
    expectProblem(await book(parent, { type: 'TRIAL', playerId: kid.id, sessionId: session.id }), 409, 'TRIAL_ALREADY_USED');
    await book(parent, { type: 'TRIAL', playerId: kid2.id, sessionId: session.id }).expect(201);
  });

  it('idempotent: same key replays the same booking, different body 409', async () => {
    const { session } = await setup();
    const a = await adult();
    const k = key();
    const r1 = await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: session.id }, k).expect(201);
    const r2 = await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: session.id }, k).expect(201);
    expect(r2.body.id).toBe(r1.body.id);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expectProblem(await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: '0190a000-0000-7000-8000-000000000000' }, k), 409, 'CONFLICT');
    expectProblem(await ctx.http().post('/v1/bookings').set(a.auth).send({ type: 'TRIAL', playerId: a.playerId, sessionId: session.id }), 400, 'VALIDATION_FAILED'); // key required
  });

  it('validation: exactly one target, 1-on-1 needs a slot, window of 14 days, ownership, unverified coach', async () => {
    const { session, batch } = await setup();
    const a = await adult(); const other = await adult();
    const post = (b: any, who: any = a) => book(who, b);
    expectProblem(await post({ type: 'TRIAL', playerId: a.playerId }), 400, 'VALIDATION_FAILED');
    expectProblem(await post({ type: 'TRIAL', playerId: a.playerId, sessionId: session.id, slotId: session.id }), 400, 'VALIDATION_FAILED');
    expectProblem(await post({ type: 'ONE_ON_ONE', playerId: a.playerId, sessionId: session.id }), 400, 'VALIDATION_FAILED');
    expectProblem(await post({ type: 'TRIAL', playerId: other.playerId, sessionId: session.id }), 404, 'NOT_FOUND'); // not your player
    expectProblem(await post({ type: 'TRIAL', playerId: a.playerId, sessionId: '0190a000-0000-7000-8000-000000000000' }), 404, 'NOT_FOUND');
    const far = await ctx.prisma.sessions.findFirstOrThrow({ where: { batch_id: batch.id }, orderBy: { starts_at: 'desc' } });
    expectProblem(await post({ type: 'TRIAL', playerId: a.playerId, sessionId: far.id }), 422, 'VALIDATION_FAILED');
    const unv = await setup({}, false);
    expectProblem(await post({ type: 'TRIAL', playerId: a.playerId, sessionId: unv.session.id }), 422, 'COACH_NOT_VERIFIED');
    const noTrial = await setup({ trialAllowed: false });
    expectProblem(await post({ type: 'TRIAL', playerId: a.playerId, sessionId: noTrial.session.id }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/bookings').set('Idempotency-Key', 'abcdefgh1').send({}), 401, 'UNAUTHORIZED');
  });

  it('eligibility: age, gender and child consent are enforced', async () => {
    const girls = await setup({ gender: 'GIRLS', minAge: 18, maxAge: 40 });
    const a = await adult();
    const boysAdult = await login(ctx);
    const m = await ctx.http().post('/v1/me/roles').set(boysAdult.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Arjun', lastName: 'Joseph', dob: '1993-01-01', gender: 'MALE' } });
    expectProblem(await book(boysAdult, { type: 'TRIAL', playerId: m.body.players[0].id, sessionId: girls.session.id }), 422, 'NOT_ELIGIBLE_GENDER');
    await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: girls.session.id }).expect(201);
    const old = await login(ctx);
    const o = await ctx.http().post('/v1/me/roles').set(old.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Old', lastName: 'Timer', dob: '1950-01-01', gender: 'FEMALE' } });
    expectProblem(await book(old, { type: 'TRIAL', playerId: o.body.players[0].id, sessionId: girls.session.id }), 422, 'NOT_ELIGIBLE_AGE');
    // child without consent
    const kids = await setup({ minAge: 8, maxAge: 14 });
    const parent = await makeParent(ctx);
    const kid = (await ctx.http().post('/v1/players').set(parent.auth).send(childBody()).expect(201)).body;
    expectProblem(await book(parent, { type: 'TRIAL', playerId: kid.id, sessionId: kids.session.id }), 422, 'CONSENT_REQUIRED');
  });

  it('paid trial: HELD with a 10 min hold, seat counted, confirm() materialises, expiry releases', async () => {
    const { session, batch } = await setup({ trialFeePaise: 20000, capacity: 1 });
    const a = await adult(); const b = await adult();
    const held = await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: session.id }).expect(201);
    expect(held.body).toMatchObject({ status: 'HELD', pricePaise: 20000 });
    const ms = new Date(held.body.holdExpiresAt).getTime() - Date.now();
    expect(ms).toBeGreaterThan(9 * 60_000); expect(ms).toBeLessThanOrEqual(10 * 60_000);
    expect(await ctx.prisma.session_participants.count({ where: { booking_id: held.body.id } })).toBe(0);
    expectProblem(await book(b, { type: 'TRIAL', playerId: b.playerId, sessionId: session.id }), 409, 'SEAT_UNAVAILABLE'); // capacity 1, held
    const svc = ctx.app.get(BookingsService);
    await svc.confirm(held.body.id);
    await svc.confirm(held.body.id); // idempotent
    const conf = await ctx.http().get(`/v1/bookings/${held.body.id}`).set(a.auth).expect(200);
    expect(conf.body.status).toBe('CONFIRMED');
    expect(await ctx.prisma.session_participants.count({ where: { booking_id: held.body.id } })).toBe(1);
    // second batch/session: let a hold expire and the seat frees up
    const s2 = await setup({ trialFeePaise: 20000, capacity: 1 });
    const h2 = await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: s2.session.id }).expect(201);
    ctx.clock.freeze(new Date(Date.now() + 11 * 60_000));
    try {
      expect(await svc.expireHolds()).toBeGreaterThanOrEqual(1);
      expect((await ctx.http().get(`/v1/bookings/${h2.body.id}`).set(a.auth)).body.status).toBe('EXPIRED');
      await expect(svc.confirm(h2.body.id)).rejects.toMatchObject({ code: 'HOLD_EXPIRED' });
      await book(b, { type: 'TRIAL', playerId: b.playerId, sessionId: s2.session.id }).expect(201);
      // the expired trial no longer blocks a retry by the same player (expired is excluded from BR-32)
      await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: s2.session.id }).expect(409); // but the seat is now taken
    } finally { ctx.clock.unfreeze(); }
    void batch;
  });

  it('seats: 10 parallel trial bookings for a 3-seat session -> exactly 3 confirmed', async () => {
    const { session } = await setup({ capacity: 3 });
    const people = await Promise.all(Array.from({ length: 10 }, () => adult()));
    const rs = await Promise.all(people.map((p) => book(p, { type: 'TRIAL', playerId: p.playerId, sessionId: session.id })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(3);
    expect(rs.filter((r) => r.status === 409 && r.body.code === 'SEAT_UNAVAILABLE')).toHaveLength(7);
  });

  it('1-on-1 slot: price, HELD then BOOKED, one booker wins, ONE_ON_ONE session created on confirm', async () => {
    const coach = await makeVenueCoach(ctx); await verifyCoach(ctx, coach.coachId);
    const slot = (await ctx.http().post('/v1/slots').set(coach.auth).send({ sportCode: 'VOLLEYBALL', venueId: coach.venueId, startsAt: istInstant('07:00', 3), durationMin: 60, pricePaise: 80000 }).expect(201)).body[0];
    const a = await adult(); const b = await adult();
    const rs = await Promise.all([a, b].map((p) => book(p, { type: 'ONE_ON_ONE', playerId: p.playerId, slotId: slot.id })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = rs.find((r) => r.status === 409)!;
    expectProblem(loser, 409, 'SLOT_UNAVAILABLE');
    const win = rs.find((r) => r.status === 201)!;
    expect(win.body).toMatchObject({ type: 'ONE_ON_ONE', status: 'HELD', pricePaise: 80000 });
    expect(win.body.slot).toMatchObject({ id: slot.id, status: 'HELD' });
    expect(win.body.session).toBeUndefined();
    await ctx.app.get(BookingsService).confirm(win.body.id);
    const owner = rs[0].status === 201 ? a : b;
    const done = await ctx.http().get(`/v1/bookings/${win.body.id}`).set(owner.auth).expect(200);
    expectContract(done, '/bookings/{bookingId}', 'get');
    expect(done.body.status).toBe('CONFIRMED');
    expect(done.body.slot.status).toBe('BOOKED');
    expect(done.body.session).toMatchObject({ kind: 'ONE_ON_ONE', batchId: null, title: '1-on-1 session', status: 'SCHEDULED' });
    // the slot is blocked for others and visible on the coach schedule as 1-on-1
    const day = istInstant('07:00', 3);
    const sched = await ctx.http().get(`/v1/coach/schedule?from=${day.slice(0, 10)}&to=${new Date(new Date(day).getTime() + 86_400_000).toISOString().slice(0, 10)}`).set(coach.auth).expect(200);
    expect(sched.body.some((i: any) => i.type === 'ONE_ON_ONE')).toBe(true);
  });

  it('trial on a 1-on-1 slot is free; coach is not selectable by themselves', async () => {
    const coach = await makeVenueCoach(ctx); await verifyCoach(ctx, coach.coachId);
    const slot = (await ctx.http().post('/v1/slots').set(coach.auth).send({ sportCode: 'VOLLEYBALL', venueId: coach.venueId, startsAt: istInstant('08:00', 3), durationMin: 45, pricePaise: 90000 })).body[0];
    const a = await adult();
    const r = await book(a, { type: 'TRIAL', playerId: a.playerId, slotId: slot.id }).expect(201);
    expect(r.body).toMatchObject({ status: 'CONFIRMED', pricePaise: 0, session: { kind: 'ONE_ON_ONE' } });
    const slot2 = (await ctx.http().post('/v1/slots').set(coach.auth).send({ sportCode: 'VOLLEYBALL', venueId: coach.venueId, startsAt: istInstant('09:00', 3), durationMin: 45, pricePaise: 90000 })).body[0];
    expectProblem(await book(a, { type: 'TRIAL', playerId: a.playerId, slotId: slot2.id }), 409, 'TRIAL_ALREADY_USED');
    // coach as a student of their own slot
    const me = await ctx.http().post('/v1/me/roles').set(coach.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Ravi', lastName: 'K', dob: '1995-01-01', gender: 'MALE' } }).expect(201);
    expectProblem(await book(coach, { type: 'ONE_ON_ONE', playerId: me.body.players[0].id, slotId: slot2.id }), 403, 'FORBIDDEN');
    expectProblem(await book(a, { type: 'ONE_ON_ONE', playerId: a.playerId, slotId: '0190a000-0000-7000-8000-000000000000' }), 404, 'NOT_FOUND');
  });

  it('cancel: student (refund eligibility by 12 h rule), coach with notice, state rules, side effects', async () => {
    const coach = await makeVenueCoach(ctx); await verifyCoach(ctx, coach.coachId);
    const mk = async (hhmm: string, days: number) => (await ctx.http().post('/v1/slots').set(coach.auth).send({ sportCode: 'VOLLEYBALL', venueId: coach.venueId, startsAt: istInstant(hhmm, days), durationMin: 60, pricePaise: 50000 })).body[0];
    const far = await mk('10:00', 4); const near = await mk('10:00', 5);
    const a = await adult(); const b = await adult(); const c = await adult();
    const fb = (await book(a, { type: 'ONE_ON_ONE', playerId: a.playerId, slotId: far.id })).body;
    await ctx.app.get(BookingsService).confirm(fb.id);
    const stranger = await login(ctx);
    expectProblem(await ctx.http().post(`/v1/bookings/${fb.id}/cancel`).set(stranger.auth).send({}), 404, 'NOT_FOUND');
    const cancelled = await ctx.http().post(`/v1/bookings/${fb.id}/cancel`).set(a.auth).send({ reason: 'Plans changed' }).expect(200);
    expectContract(cancelled, '/bookings/{bookingId}/cancel', 'post');
    expect(cancelled.body).toMatchObject({ status: 'CANCELLED_BY_STUDENT', refundEligible: true });
    expect((await ctx.prisma.slots.findUniqueOrThrow({ where: { id: far.id } })).status).toBe('OPEN'); // student cancel frees the slot
    expect((await ctx.prisma.sessions.findUniqueOrThrow({ where: { id: fb.session?.id ?? (await ctx.prisma.bookings.findUniqueOrThrow({ where: { id: fb.id } })).session_id! } })).status).toBe('CANCELLED');
    expect(await ctx.prisma.notifications.count({ where: { user_id: coach.userId, event: 'BOOKING_CANCELLED' } })).toBe(1);
    expectProblem(await ctx.http().post(`/v1/bookings/${fb.id}/cancel`).set(a.auth).send({}), 409, 'CONFLICT');
    await book(b, { type: 'ONE_ON_ONE', playerId: b.playerId, slotId: far.id }).expect(201); // freed slot can be rebooked

    // < 12 h before start: allowed but not refund eligible (move the slot start close, frozen clock)
    const nb = (await book(c, { type: 'ONE_ON_ONE', playerId: c.playerId, slotId: near.id })).body;
    await ctx.app.get(BookingsService).confirm(nb.id);
    ctx.clock.freeze(new Date(new Date(near.startsAt).getTime() - 6 * 3600_000));
    try {
      const late = await ctx.http().post(`/v1/bookings/${nb.id}/cancel`).set(c.auth).send({}).expect(200);
      expect(late.body).toMatchObject({ status: 'CANCELLED_BY_STUDENT', refundEligible: false });
    } finally { ctx.clock.unfreeze(); }

    // coach cancels: booker notified, slot withdrawn, refund eligible any time
    const slot3 = await mk('12:00', 6);
    const d = await adult();
    const cb = (await book(d, { type: 'ONE_ON_ONE', playerId: d.playerId, slotId: slot3.id })).body;
    await ctx.app.get(BookingsService).confirm(cb.id);
    const byCoach = await ctx.http().post(`/v1/bookings/${cb.id}/cancel`).set(coach.auth).send({ reason: 'Injury' }).expect(200);
    expect(byCoach.body).toMatchObject({ status: 'CANCELLED_BY_COACH', refundEligible: true });
    expect((await ctx.prisma.slots.findUniqueOrThrow({ where: { id: slot3.id } })).status).toBe('CANCELLED');
    expect(await ctx.prisma.notifications.count({ where: { user_id: d.userId, event: 'BOOKING_CANCELLED_BY_COACH' } })).toBe(1);
  });

  it('cancelling a batch trial removes the roster entry; CANCELLED is outside BR-32 so a retry is allowed', async () => {
    const { session } = await setup();
    const a = await adult();
    const t = (await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: session.id })).body;
    await ctx.http().post(`/v1/bookings/${t.id}/cancel`).set(a.auth).send({}).expect(200);
    expect(await ctx.prisma.session_participants.count({ where: { booking_id: t.id } })).toBe(0);
    // CANCELLED is outside the BR-32 index, so the player may book a trial again
    await book(a, { type: 'TRIAL', playerId: a.playerId, sessionId: session.id }).expect(201);
  });
});

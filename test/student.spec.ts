import { batchBody, createTestApp, istInstant, login, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { newId } from '../src/common/ids';
import { EnrolmentsService } from '../src/modules/enrolments/enrolments.service';

describe('student side: my sessions, home, favourites and seat alerts (US-SESS-01, US-DISC-02, S27)', () => {
  let ctx: TestCtx; let n = 0; let enr: EnrolmentsService;
  beforeAll(async () => { ctx = await createTestApp(); enr = ctx.app.get(EnrolmentsService); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `st-key-${Date.now()}-${n++}`;
  const spot = () => ({ lat: 26 + Math.random() * 2, lng: 86 + Math.random() * 2 }); // own region: search.spec uses 21-23 N, 79-81 E

  async function setup(batchExtra: any = {}, geo = spot()) {
    const coach = await makeVenueCoach(ctx, 'Ravi Kumar', { ...geo, area: 'Kadavanthra' });
    await verifyCoach(ctx, coach.coachId);
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 18, maxAge: 40, ...batchExtra })).expect(201)).body;
    return { coach, batch, geo };
  }
  async function adult() {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    return { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
  }
  async function enrolActive(who: any, batchId: string) {
    const e = (await ctx.http().post('/v1/enrolments').set(who.auth).set('Idempotency-Key', key()).send({ batchId, playerId: who.playerId, plan: 'MONTHLY' }).expect(201)).body;
    await enr.confirm(e.id);
    return e.id as string;
  }

  it('/me/sessions: upcoming lists roster sessions with check-in/cancel flags, past tab, pagination, player filter', async () => {
    const { coach, batch } = await setup({ feePaise: 0 });
    const a = await adult();
    await enrolActive(a, batch.id);
    // a paid 1-on-1 booking (cancelable) for the same student
    await ctx.http().post('/v1/slots').set(coach.auth).send({ sportCode: 'VOLLEYBALL', venueId: coach.venueId, startsAt: istInstant('07:00', 3), durationMin: 60, pricePaise: 0 }).expect(201);
    const slot = (await ctx.http().get(`/v1/coaches/${coach.coachId}/slots?sportCode=VOLLEYBALL`).set(a.auth)).body[0];
    const bk = (await ctx.http().post('/v1/bookings').set(a.auth).set('Idempotency-Key', key()).send({ type: 'ONE_ON_ONE', playerId: a.playerId, slotId: slot.id }).expect(201)).body;
    const up = await ctx.http().get('/v1/me/sessions?tab=UPCOMING&limit=50').set(a.auth).expect(200);
    expectContract(up, '/me/sessions', 'get');
    expect(up.body.items.length).toBeGreaterThan(2);
    const times = up.body.items.map((i: any) => i.session.startsAt);
    expect([...times].sort()).toEqual(times); // soonest first
    const one = up.body.items.find((i: any) => i.session.kind === 'ONE_ON_ONE');
    expect(one).toMatchObject({ bookingId: bk.id, canCancel: true, canCheckIn: false, attendance: null, player: { id: a.playerId, displayName: 'Sneha M' } });
    expect(up.body.items.find((i: any) => i.session.kind === 'BATCH')).toMatchObject({ bookingId: null, canCancel: false });
    expect(up.body.items[0].coach.id).toBe(coach.coachId);
    const p1 = await ctx.http().get('/v1/me/sessions?tab=UPCOMING&limit=2').set(a.auth).expect(200);
    expect(p1.body.items).toHaveLength(2); expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await ctx.http().get(`/v1/me/sessions?tab=UPCOMING&limit=2&cursor=${p1.body.nextCursor}`).set(a.auth).expect(200);
    expect([...p1.body.items, ...p2.body.items].map((i: any) => i.session.id)).toEqual(up.body.items.slice(0, 4).map((i: any) => i.session.id));
    expect((await ctx.http().get('/v1/me/sessions?tab=PAST').set(a.auth).expect(200)).body.items).toEqual([]);
    // check-in window opens 15 min before start; past tab after the session ended
    const first = up.body.items[0].session;
    ctx.clock.freeze(new Date(new Date(first.startsAt).getTime() - 10 * 60_000));
    try {
      const w = (await ctx.http().get('/v1/me/sessions?tab=UPCOMING').set(a.auth)).body.items[0];
      expect(w.canCheckIn).toBe(true);
    } finally { ctx.clock.unfreeze(); }
    ctx.clock.freeze(new Date(new Date(first.endsAt).getTime() + 60_000));
    try {
      const past = await ctx.http().get('/v1/me/sessions?tab=PAST').set(a.auth).expect(200);
      expect(past.body.items[0].session.id).toBe(first.id);
      expect((await ctx.http().get('/v1/me/sessions?tab=UPCOMING').set(a.auth)).body.items.map((i: any) => i.session.id)).not.toContain(first.id);
    } finally { ctx.clock.unfreeze(); }
    expect((await ctx.http().get(`/v1/me/sessions?tab=UPCOMING&playerId=${a.playerId}`).set(a.auth).expect(200)).body.items.length).toBe(up.body.items.length);
    expectProblem(await ctx.http().get(`/v1/me/sessions?tab=UPCOMING&playerId=${(await adult()).playerId}`).set(a.auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get('/v1/me/sessions').set(a.auth), 400, 'VALIDATION_FAILED');
    expect((await ctx.http().get('/v1/me/sessions?tab=UPCOMING').set((await adult()).auth).expect(200)).body.items).toEqual([]);
    expectProblem(await ctx.http().get('/v1/me/sessions?tab=UPCOMING'), 401, 'UNAUTHORIZED');
  });

  it('/me/home: next session, sports, recommended coaches, renewals; empty state', async () => {
    // a private inactive city keeps this test away from the shared launch cities (no BR-01 hiding for inactive cities)
    const geo = { lat: 40 + Math.random() * 3, lng: 90 + Math.random() * 3 };
    const city = await ctx.prisma.cities.create({ data: { id: newId(), name: `Testville ${Date.now()}`, state: 'Test', lat: geo.lat, lng: geo.lng, is_active: false } });
    const { coach, batch } = await setup({ feePaise: 0 }, geo);
    const fresh = await adult();
    const empty = await ctx.http().get('/v1/me/home').set(fresh.auth).expect(200);
    expectContract(empty, '/me/home', 'get');
    expect(empty.body).toMatchObject({ nextSession: null, sports: [], latestAssessment: null, recommended: [], renewalsDue: [] });
    const a = await adult();
    await ctx.prisma.users.update({ where: { id: a.userId }, data: { city_id: city.id } });
    const eid = await enrolActive(a, batch.id);
    await ctx.http().put('/v1/me/sports').set(a.auth).send({ playerId: a.playerId, sportCode: 'VOLLEYBALL', level: 'INTERMEDIATE' }).catch(() => undefined);
    const home = await ctx.http().get('/v1/me/home').set(a.auth).expect(200);
    expectContract(home, '/me/home', 'get');
    expect(home.body.nextSession.coach.id).toBe(coach.coachId);
    expect(home.body.sports).toEqual(['VOLLEYBALL']);
    expect(home.body.recommended.map((c: any) => c.coachId)).toEqual([coach.coachId]); // top 5 near the user's city
    expect(home.body.recommended.every((c: any) => c.sportCode === 'VOLLEYBALL')).toBe(true);
    expect(home.body.renewalsDue).toEqual([]);
    await ctx.prisma.enrolments.update({ where: { id: eid }, data: { status: 'RENEWAL_DUE' } });
    const due = await ctx.http().get('/v1/me/home').set(a.auth).expect(200);
    expect(due.body.renewalsDue.map((e: any) => e.id)).toEqual([eid]);
    expectContract(due, '/me/home', 'get');
  });

  it('favourites: save, list as cards (even with nothing bookable), remove, seat alert fires once when a seat opens', async () => {
    const { coach, batch } = await setup({ capacity: 1 });
    const idle = await makeVenueCoach(ctx, 'Idle Ian', { ...spot(), area: 'Somewhere' });
    await verifyCoach(ctx, idle.coachId);
    const a = await adult(); const b = await adult();
    expectProblem(await ctx.http().put(`/v1/me/favourites/${coach.coachId}`).send({}), 401, 'UNAUTHORIZED');
    expectProblem(await ctx.http().put('/v1/me/favourites/0190a000-0000-7000-8000-000000000009').set(a.auth).send({}), 404, 'NOT_FOUND');
    await ctx.http().put(`/v1/me/favourites/${coach.coachId}`).set(a.auth).send({}).expect(204);
    await ctx.http().put(`/v1/me/favourites/${coach.coachId}`).set(a.auth).send({}).expect(204); // idempotent
    await ctx.http().put(`/v1/me/favourites/${idle.coachId}`).set(a.auth).send({}).expect(204);
    const list = await ctx.http().get('/v1/me/favourites').set(a.auth).expect(200);
    expectContract(list, '/me/favourites', 'get');
    expect(list.body.map((c: any) => c.coachId).sort()).toEqual([coach.coachId, idle.coachId].sort());
    expect(list.body.find((c: any) => c.coachId === idle.coachId)).toMatchObject({ displayName: 'Idle Ian', verified: true, availabilityLine: 'No openings right now' });
    expect((await ctx.http().get(`/v1/coaches/${coach.coachId}`).set(a.auth)).body.isFavourite).toBe(true);

    // seat alert only for full batches of that coach
    expectProblem(await ctx.http().put(`/v1/me/favourites/${coach.coachId}`).set(a.auth).send({ seatAlertBatchId: batch.id }), 422, 'VALIDATION_FAILED'); // still has a seat
    const eb = await enrolActive(b, batch.id);
    expectProblem(await ctx.http().put(`/v1/me/favourites/${idle.coachId}`).set(a.auth).send({ seatAlertBatchId: batch.id }), 422, 'VALIDATION_FAILED'); // not that coach's batch
    await ctx.http().put(`/v1/me/favourites/${coach.coachId}`).set(a.auth).send({ seatAlertBatchId: batch.id }).expect(204);
    expect((await ctx.prisma.favourites.findFirstOrThrow({ where: { user_id: a.userId, coach_id: coach.coachId } })).seat_alert_batch_id).toBe(batch.id);
    await ctx.http().put(`/v1/me/favourites/${coach.coachId}`).set(a.auth).send({}).expect(204); // omitted keeps the alert
    expect((await ctx.prisma.favourites.findFirstOrThrow({ where: { user_id: a.userId, coach_id: coach.coachId } })).seat_alert_batch_id).toBe(batch.id);
    // B leaves at cycle end -> seat opens -> A is told once, alert cleared
    await ctx.http().post(`/v1/enrolments/${eb}/cancel`).set(b.auth).expect(200);
    const cycleEnd = (await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: eb } })).cycle_end!;
    ctx.clock.freeze(new Date(cycleEnd.getTime() + 2 * 86_400_000));
    try { await enr.expireDue(); await enr.expireDue(); } finally { ctx.clock.unfreeze(); }
    expect(await ctx.prisma.notifications.count({ where: { user_id: a.userId, event: 'SEAT_OPENED' } })).toBe(1);
    expect((await ctx.prisma.favourites.findFirstOrThrow({ where: { user_id: a.userId, coach_id: coach.coachId } })).seat_alert_batch_id).toBeNull();

    await ctx.http().delete(`/v1/me/favourites/${coach.coachId}`).set(a.auth).expect(204);
    await ctx.http().delete(`/v1/me/favourites/${coach.coachId}`).set(a.auth).expect(204); // idempotent
    expect((await ctx.http().get('/v1/me/favourites').set(a.auth)).body.map((c: any) => c.coachId)).toEqual([idle.coachId]);
  });
});

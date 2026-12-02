import { batchBody, createTestApp, login, makeVenueCoach, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

// Next Monday at the given IST wall time, at least 3 days ahead, as an ISO instant
function nextMonday(hhmm: string, weeksAhead = 1): { iso: string; date: string } {
  const d = new Date(Date.now() + 3 * 86_400_000);
  const ist = new Date(d.getTime() + 330 * 60_000);
  while (ist.getUTCDay() !== 1) ist.setUTCDate(ist.getUTCDate() + 1);
  ist.setUTCDate(ist.getUTCDate() + 7 * (weeksAhead - 1));
  const date = ist.toISOString().slice(0, 10);
  return { iso: new Date(new Date(`${date}T${hhmm}:00Z`).getTime() - 330 * 60_000).toISOString(), date };
}
const addWeeks = (date: string, n: number) => new Date(new Date(`${date}T00:00:00Z`).getTime() + n * 7 * 86_400_000).toISOString().slice(0, 10);

describe('slots, time off and schedule (US-SLOT-01, US-SCHED-01, BR-17/18)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  const slotBody = (venueId: string, startsAt: string, extra: any = {}) => ({ sportCode: 'VOLLEYBALL', venueId, startsAt, durationMin: 45, pricePaise: 80000, ...extra });

  it('creates a single slot and a weekly series; contract matches', async () => {
    const c = await makeVenueCoach(ctx);
    const m = nextMonday('06:00');
    const one = await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, m.iso)).expect(201);
    expectContract(one, '/slots', 'post');
    expect(one.body).toHaveLength(1);
    expect(one.body[0]).toMatchObject({ status: 'OPEN', durationMin: 45, pricePaise: 80000, repeatGroupId: null });
    const series = await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('08:00').iso, { repeatWeeklyUntil: addWeeks(m.date, 3), bufferMin: 15 })).expect(201);
    expect(series.body).toHaveLength(4);
    expect(new Set(series.body.map((s: any) => s.repeatGroupId)).size).toBe(1);
    expect(series.body.every((s: any) => s.startsAt.slice(11, 16) === '02:30')).toBe(true); // 08:00 IST every week
  });

  it('validates duration, buffer, price, past start, venue/sport ownership, repeat bounds', async () => {
    const c = await makeVenueCoach(ctx); const other = await makeVenueCoach(ctx);
    const m = nextMonday('06:00');
    const post = (b: any, who = c) => ctx.http().post('/v1/slots').set(who.auth).send(b);
    expectProblem(await post(slotBody(c.venueId, m.iso, { durationMin: 50 })), 400, 'VALIDATION_FAILED');
    expectProblem(await post(slotBody(c.venueId, m.iso, { bufferMin: 31 })), 400, 'VALIDATION_FAILED');
    expectProblem(await post(slotBody(c.venueId, m.iso, { pricePaise: -1 })), 400, 'VALIDATION_FAILED');
    expectProblem(await post(slotBody(c.venueId, '2020-01-01T00:00:00Z')), 422, 'VALIDATION_FAILED');
    expectProblem(await post(slotBody(c.venueId, m.iso, { repeatWeeklyUntil: '2020-01-01' })), 422, 'VALIDATION_FAILED');
    expectProblem(await post(slotBody(c.venueId, m.iso, { repeatWeeklyUntil: addWeeks(m.date, 80) })), 422, 'VALIDATION_FAILED');
    expectProblem(await post(slotBody(c.venueId, m.iso, { sportCode: 'CRICKET' })), 422, 'VALIDATION_FAILED');
    expectProblem(await post(slotBody(other.venueId, m.iso)), 422, 'VALIDATION_FAILED');
    const student = await login(ctx);
    expectProblem(await ctx.http().post('/v1/slots').set(student.auth).send(slotBody(c.venueId, m.iso)), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().post('/v1/slots').send(slotBody(c.venueId, m.iso)), 401, 'UNAUTHORIZED');
  });

  it('BR-18: 409 SLOT_OVERLAP for other slots (incl. buffer), batch sessions, and batch patterns beyond the generated window', async () => {
    const c = await makeVenueCoach(ctx);
    const m = nextMonday('06:00');
    await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, m.iso, { bufferMin: 15 })).expect(201); // 06:00-06:45 (+15)
    const clash = await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('06:50').iso));
    expectProblem(clash, 409, 'SLOT_OVERLAP');
    await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('07:00').iso)).expect(201); // starts after the buffer

    await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId)).expect(201); // Mon+Wed 18:00-19:30
    expectProblem(await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('19:00').iso)), 409, 'SLOT_OVERLAP');
    await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('19:30').iso)).expect(201); // touching, not overlapping
    // 20 weeks out is beyond the 8-week session window but still hits the weekly pattern
    const far = nextMonday('18:30', 20);
    expectProblem(await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, far.iso)), 409, 'SLOT_OVERLAP');
    // a series is all-or-nothing: one clashing week rejects the whole request and creates nothing
    const before = await ctx.prisma.slots.count({ where: { coach_id: c.coachId } });
    const r = await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('17:00').iso, { durationMin: 90, repeatWeeklyUntil: addWeeks(m.date, 2) }));
    expectProblem(r, 409, 'SLOT_OVERLAP'); // 17:00-18:30 hits the 18:00 batch
    expect(r.body.errors.length).toBe(3);
    expect(await ctx.prisma.slots.count({ where: { coach_id: c.coachId } })).toBe(before);
  });

  it('concurrent creates for the same time: exactly one wins', async () => {
    const c = await makeVenueCoach(ctx);
    const m = nextMonday('10:00');
    const rs = await Promise.all(Array.from({ length: 6 }, () => ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, m.iso))));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(5);
  });

  it('DELETE slot: soft-cancel OPEN, 409 when booked, allInSeries cancels the rest of the series', async () => {
    const c = await makeVenueCoach(ctx); const other = await makeVenueCoach(ctx);
    const m = nextMonday('06:00');
    const series = (await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, m.iso, { repeatWeeklyUntil: addWeeks(m.date, 3) }))).body;
    expectProblem(await ctx.http().delete(`/v1/slots/${series[0].id}`).set(other.auth), 404, 'NOT_FOUND');
    await ctx.prisma.slots.update({ where: { id: series[1].id }, data: { status: 'BOOKED' } });
    expectProblem(await ctx.http().delete(`/v1/slots/${series[1].id}`).set(c.auth), 409, 'CONFLICT');
    await ctx.http().delete(`/v1/slots/${series[0].id}`).set(c.auth).expect(204);
    await ctx.http().delete(`/v1/slots/${series[2].id}?allInSeries=true`).set(c.auth).expect(204);
    const rows = await ctx.prisma.slots.findMany({ where: { repeat_group_id: series[0].repeatGroupId }, orderBy: { starts_at: 'asc' } });
    expect(rows.map((r) => r.status)).toEqual(['CANCELLED', 'BOOKED', 'CANCELLED', 'CANCELLED']);
    await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, m.iso)).expect(201); // cancelled slot frees the time
  });

  it('time off: cancels sessions + notifies parents, blocks slots, cancels bookings, idempotent (BR-17)', async () => {
    const c = await makeVenueCoach(ctx);
    const parent = await login(ctx);
    const parentUser = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${parent.phone}` } });
    const player = await ctx.prisma.players.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), owner_user_id: parentUser.id, is_self: false, first_name: 'Ananya', last_name: 'S', dob: new Date('2014-01-01'), gender: 'FEMALE' } });
    const b = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId))).body;
    const sessions = await ctx.prisma.sessions.findMany({ where: { batch_id: b.id }, orderBy: { starts_at: 'asc' } });
    await ctx.prisma.session_participants.createMany({ data: sessions.slice(0, 4).map((s) => ({ session_id: s.id, player_id: player.id })) });
    const m = nextMonday('06:00', 2);
    const slots = (await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, m.iso, { repeatWeeklyUntil: addWeeks(m.date, 1) }))).body;
    await ctx.prisma.slots.update({ where: { id: slots[0].id }, data: { status: 'BOOKED' } });
    const booking = await ctx.prisma.bookings.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-11) + '1', type: 'ONE_ON_ONE', player_id: player.id, booked_by_user_id: parentUser.id, coach_id: c.coachId, sport_code: 'VOLLEYBALL', slot_id: slots[0].id, status: 'CONFIRMED' } });

    const from = sessions[0].starts_at; const to = new Date(sessions[1].ends_at.getTime() + 60_000); // first two sessions
    const send = (key: string, body: any = { from: new Date(from.getTime() - 3600_000).toISOString(), to: to.toISOString(), reason: 'Family emergency' }) =>
      ctx.http().post('/v1/coach/time-off').set(c.auth).set('Idempotency-Key', key).send(body);
    expectProblem(await ctx.http().post('/v1/coach/time-off').set(c.auth).send({ from: from.toISOString(), to: to.toISOString(), reason: 'x y' }), 400, 'VALIDATION_FAILED'); // no key
    expectProblem(await send('toff-bad-0001', { from: to.toISOString(), to: from.toISOString(), reason: 'Backwards' }), 422, 'VALIDATION_FAILED');
    const res = await send('toff-key-0001').expect(201);
    expectContract(res, '/coach/time-off', 'post');
    expect(res.body.cancelledSessionIds.sort()).toEqual([sessions[0].id, sessions[1].id].sort());
    expect(res.body.blockedSlotIds).toEqual([]);
    const replay = await send('toff-key-0001').expect(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(res.body);
    const cancelled = await ctx.prisma.sessions.findMany({ where: { id: { in: res.body.cancelledSessionIds } } });
    expect(cancelled.every((s) => s.status === 'CANCELLED' && s.cancel_reason === 'Family emergency')).toBe(true);
    const notes = await ctx.prisma.notifications.findMany({ where: { user_id: parentUser.id, event: 'SESSION_CANCELLED' } });
    expect(notes).toHaveLength(2);

    // second block covers the slots (booked + open)
    const res2 = await send('toff-key-0002', { from: new Date(new Date(m.iso).getTime() - 3600_000).toISOString(), to: new Date(new Date(m.iso).getTime() + 3600_000).toISOString(), reason: 'Tournament' }).expect(201);
    expect(res2.body.blockedSlotIds).toEqual([slots[0].id]);
    expect((await ctx.prisma.slots.findUniqueOrThrow({ where: { id: slots[0].id } })).status).toBe('BLOCKED');
    expect((await ctx.prisma.slots.findUniqueOrThrow({ where: { id: slots[1].id } })).status).toBe('OPEN');
    expect((await ctx.prisma.bookings.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('CANCELLED_BY_COACH');
    expect(await ctx.prisma.notifications.count({ where: { user_id: parentUser.id, event: 'BOOKING_CANCELLED_BY_COACH' } })).toBe(1);

    // generation skips blocked time; new slots cannot be created inside it
    expectProblem(await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, m.iso)), 409, 'SLOT_UNAVAILABLE');
    const gen = await ctx.app.get((await import('../src/modules/batches/sessions.service')).SessionsService).generateForBatch(b.id);
    expect(gen.created).toBe(0);
    const student = await login(ctx);
    expectProblem(await ctx.http().post('/v1/coach/time-off').set(student.auth).set('Idempotency-Key', 'toff-key-0003').send({ from: from.toISOString(), to: to.toISOString(), reason: 'Nope' }), 403, 'FORBIDDEN');
  });

  it('venue-scoped time off only touches that venue', async () => {
    const c = await makeVenueCoach(ctx);
    const city = c.cityId;
    const v2 = (await ctx.http().post('/v1/venues').set(c.auth).send({ name: 'Court Two', address: '99 Beach Road', cityId: city, lat: 9.9, lng: 76.2, sports: [{ sportCode: 'VOLLEYBALL', venueType: 'SAND' }] })).body;
    const m = nextMonday('06:00');
    const s1 = (await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, m.iso))).body[0];
    const s2 = (await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(v2.id, nextMonday('09:00').iso))).body[0];
    const win = { from: new Date(new Date(m.iso).getTime() - 3600_000).toISOString(), to: new Date(new Date(m.iso).getTime() + 5 * 3600_000).toISOString(), reason: 'Court maintenance', venueId: c.venueId };
    const r = await ctx.http().post('/v1/coach/time-off').set(c.auth).set('Idempotency-Key', 'toff-venue-01').send(win).expect(201);
    expect(r.body.blockedSlotIds).toEqual([s1.id]);
    expect((await ctx.prisma.slots.findUniqueOrThrow({ where: { id: s2.id } })).status).toBe('OPEN');
    expectProblem(await ctx.http().post('/v1/coach/time-off').set(c.auth).set('Idempotency-Key', 'toff-venue-02').send({ ...win, venueId: '0190a000-0000-7000-8000-000000000000' }), 422, 'VALIDATION_FAILED');
  });

  it('GET /coach/schedule: sessions, grouped open slots, booked 1-on-1, blocked; venue filter; validation (US-SCHED-01)', async () => {
    const c = await makeVenueCoach(ctx);
    const b = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, { capacity: 10 }))).body;
    const m = nextMonday('06:00');
    await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('06:00').iso)).expect(201);
    await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('06:45').iso)).expect(201);
    const booked = (await ctx.http().post('/v1/slots').set(c.auth).send(slotBody(c.venueId, nextMonday('07:30').iso, { pricePaise: 90000 }))).body[0];
    await ctx.prisma.slots.update({ where: { id: booked.id }, data: { status: 'BOOKED' } });
    await ctx.http().post('/v1/coach/time-off').set(c.auth).set('Idempotency-Key', 'toff-sched-01').send({ from: new Date(new Date(m.iso).getTime() + 7 * 3600_000).toISOString(), to: new Date(new Date(m.iso).getTime() + 8 * 3600_000).toISOString(), reason: 'Dentist' }).expect(201);

    const res = await ctx.http().get(`/v1/coach/schedule?from=${m.date}&to=${m.date}`).set(c.auth).expect(200);
    expectContract(res, '/coach/schedule', 'get');
    const types = res.body.map((i: any) => i.type);
    expect(types).toEqual(['SLOTS_OPEN', 'ONE_ON_ONE', 'BLOCKED', 'BATCH_SESSION']);
    const open = res.body[0];
    expect(open.slotIds).toHaveLength(2);
    expect(open.subtitle).toBe('6:00 · 6:45 AM · ₹800 each');
    expect(open.tone).toBe('accent');
    const session = res.body[3];
    expect(session).toMatchObject({ title: 'Evening Advanced', capacity: 10, enrolled: 0, waitlist: 0, isTrial: false, tone: 'primary' });
    expect(session.subtitle).toBe('6:00–7:30 PM · Court One');
    expect(res.body.map((i: any) => i.startsAt)).toEqual([...res.body.map((i: any) => i.startsAt)].sort());
    // venue filter
    const v2 = (await ctx.http().post('/v1/venues').set(c.auth).send({ name: 'Court Two', address: '99 Beach Road', cityId: c.cityId, lat: 9.9, lng: 76.2, sports: [{ sportCode: 'VOLLEYBALL', venueType: 'SAND' }] })).body;
    const f = await ctx.http().get(`/v1/coach/schedule?from=${m.date}&to=${m.date}&venueId=${v2.id}`).set(c.auth).expect(200);
    expect(f.body.map((i: any) => i.type)).toEqual(['BLOCKED']); // time off applies to every venue
    // validation + authz
    expectProblem(await ctx.http().get('/v1/coach/schedule?from=2026-05-02&to=2026-05-01').set(c.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get('/v1/coach/schedule?from=2026-01-01&to=2026-06-01').set(c.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get('/v1/coach/schedule').set(c.auth), 400, 'VALIDATION_FAILED');
    const other = await makeVenueCoach(ctx);
    expect((await ctx.http().get(`/v1/coach/schedule?from=${m.date}&to=${m.date}`).set(other.auth).expect(200)).body).toEqual([]);
    expectProblem(await ctx.http().get(`/v1/coach/schedule?from=${m.date}&to=${m.date}`).set((await login(ctx)).auth), 403, 'FORBIDDEN');
    // cancelled sessions show as muted
    await ctx.prisma.sessions.updateMany({ where: { batch_id: b.id }, data: { status: 'CANCELLED', cancel_reason: 'Rain' } });
    const cancelled = await ctx.http().get(`/v1/coach/schedule?from=${m.date}&to=${m.date}`).set(c.auth).expect(200);
    expect(cancelled.body.find((i: any) => i.type === 'BATCH_SESSION')).toMatchObject({ tone: 'muted', subtitle: 'Cancelled · Rain' });
  });
});

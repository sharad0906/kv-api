import { batchBody, createTestApp, login, makeVenueCoach, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { SessionsService } from '../src/modules/batches/sessions.service';

describe('batches and session generation (US-BATCH-01/02, BR-15/16/41)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('creates an ACTIVE batch, generates 8 weeks of sessions, matches the contract', async () => {
    const c = await makeVenueCoach(ctx);
    const res = await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId)).expect(201);
    expectContract(res, '/batches', 'post');
    expect(res.body).toMatchObject({ status: 'ACTIVE', capacity: 12, seatsLeft: 12, enrolledCount: 0, waitlistCount: 0, scheduleLabel: 'Mon · Wed  6–7:30 PM' });
    expect(res.body.coach.id).toBe(c.coachId);
    expect(res.body.venue.id).toBe(c.venueId);
    const n = await ctx.prisma.sessions.count({ where: { batch_id: res.body.id } });
    expect(n).toBeGreaterThanOrEqual(15);
    expect(n).toBeLessThanOrEqual(17);
    const list = await ctx.http().get(`/v1/batches/${res.body.id}/sessions`).set(c.auth).expect(200);
    expectContract(list, '/batches/{batchId}/sessions', 'get');
    expect(list.body).toHaveLength(n);
    expect(list.body[0]).toMatchObject({ kind: 'BATCH', status: 'SCHEDULED', seatsLeftForTrial: 12, title: 'Evening Advanced' });
    // every session starts at 18:00 IST = 12:30 UTC
    expect(list.body.every((s: any) => s.startsAt.slice(11, 16) === '12:30')).toBe(true);
  });

  it('DRAFT creates no sessions until published; publishing generates them', async () => {
    const c = await makeVenueCoach(ctx);
    const b = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, { status: 'DRAFT' })).expect(201)).body;
    expect(b.status).toBe('DRAFT');
    expect(await ctx.prisma.sessions.count({ where: { batch_id: b.id } })).toBe(0);
    const other = await makeVenueCoach(ctx);
    expectProblem(await ctx.http().get(`/v1/batches/${b.id}`).set(other.auth), 404, 'NOT_FOUND'); // drafts are private
    const pub = await ctx.http().post(`/v1/batches/${b.id}/status`).set(c.auth).send({ status: 'ACTIVE' }).expect(200);
    expectContract(pub, '/batches/{batchId}/status', 'post');
    expect(await ctx.prisma.sessions.count({ where: { batch_id: b.id } })).toBeGreaterThan(10);
    await ctx.http().get(`/v1/batches/${b.id}`).set(other.auth).expect(200); // public once active
  });

  it('validates BR-15 fields inline (422 with field errors)', async () => {
    const c = await makeVenueCoach(ctx);
    const post = (extra: any) => ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, extra));
    const fields = async (extra: any, status = 422) => { const r = await post(extra); expectProblem(r, status, 'VALIDATION_FAILED'); return r.body.errors.map((e: any) => e.field); };
    expect(await fields({ minAge: 30, maxAge: 20 })).toContain('maxAge');
    expect(await fields({ endDate: '2000-01-01' })).toContain('endDate');
    expect(await fields({ schedule: [{ weekday: 1, startTime: '18:00', durationMin: 90 }, { weekday: 1, startTime: '19:00', durationMin: 60 }] })).toContain('schedule');
    expect(await fields({ feeType: 'PACKAGE' })).toContain('packageSessions');
    expect(await fields({ feeType: 'PER_SESSION', quarterlyEnabled: true })).toContain('quarterlyEnabled');
    expect(await fields({ title: 'x'.repeat(41) }, 400)).toContain('title');
    expect(await fields({ capacity: 61 }, 400)).toContain('capacity');
    expect(await fields({ feePaise: 5_000_001 }, 400)).toContain('feePaise');
    expect(await fields({ schedule: [] }, 400)).toContain('schedule');
    expect(await fields({ schedule: [{ weekday: 1, startTime: '18:00', durationMin: 20 }] }, 400)).toContain('schedule.0.durationMin');
    expect(await fields({ customSkills: [1, 2, 3, 4].map((i) => ({ label: `S${i}` })) }, 400)).toContain('customSkills');
    expect(await fields({ customSkills: [{ label: 'x'.repeat(25) }] }, 400)).toContain('customSkills.0.label');
    expect(await fields({ sportCode: 'CRICKET' })).toContain('sportCode'); // coach does not teach it
    expect(await fields({ status: 'PAUSED' }, 400)).toContain('status');
    const r = await post({ venueId: '0190a000-0000-7000-8000-000000000000' });
    expectProblem(r, 422, 'VALIDATION_FAILED');
    const ok = await post({ feeType: 'PACKAGE', packageSessions: 10, packageValidDays: 60, customSkills: [{ label: 'Jump serve' }] }).expect(201);
    expect(ok.body).toMatchObject({ packageSessions: 10, packageValidDays: 60, customSkills: [{ code: 'CUSTOM_JUMP_SERVE', label: 'Jump serve' }] });
  });

  it('BR-41: under-18 batches need a police-verified coach to publish (drafts allowed)', async () => {
    const c = await makeVenueCoach(ctx);
    expectProblem(await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, { minAge: 10, maxAge: 16 })), 422, 'POLICE_VERIFICATION_REQUIRED');
    const draft = await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, { minAge: 10, maxAge: 16, status: 'DRAFT' })).expect(201);
    expectProblem(await ctx.http().post(`/v1/batches/${draft.body.id}/status`).set(c.auth).send({ status: 'ACTIVE' }), 422, 'POLICE_VERIFICATION_REQUIRED');
    await ctx.prisma.coaches.update({ where: { id: c.coachId }, data: { police_verified: true } });
    await ctx.http().post(`/v1/batches/${draft.body.id}/status`).set(c.auth).send({ status: 'ACTIVE' }).expect(200);
    await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, { minAge: 8, maxAge: 12 })).expect(201);
  });

  it('authz: only coaches create; only the owner edits; unauthenticated rejected', async () => {
    const c = await makeVenueCoach(ctx); const other = await makeVenueCoach(ctx); const student = await login(ctx);
    expectProblem(await ctx.http().post('/v1/batches').set(student.auth).send(batchBody(c.venueId)), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().post('/v1/batches').send(batchBody(c.venueId)), 401, 'UNAUTHORIZED');
    expectProblem(await ctx.http().post('/v1/batches').set(other.auth).send(batchBody(c.venueId)), 422, 'VALIDATION_FAILED'); // not their venue
    const b = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId))).body;
    expectProblem(await ctx.http().patch(`/v1/batches/${b.id}`).set(other.auth).send({ title: 'x' }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().post(`/v1/batches/${b.id}/status`).set(other.auth).send({ status: 'PAUSED' }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().patch(`/v1/batches/${b.id}`).set(student.auth).send({ title: 'x' }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().get('/v1/batches/0190a000-0000-7000-8000-000000000000').set(c.auth), 404, 'NOT_FOUND');
  });

  it('PATCH: edits fee/title; schedule change regenerates future sessions without touching past or marked ones (BR-16)', async () => {
    const c = await makeVenueCoach(ctx);
    const b = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId))).body;
    const before = await ctx.prisma.sessions.findMany({ where: { batch_id: b.id }, orderBy: { starts_at: 'asc' } });
    const fee = await ctx.http().patch(`/v1/batches/${b.id}`).set(c.auth).send({ feePaise: 300000, title: 'Evening Pro' }).expect(200);
    expectContract(fee, '/batches/{batchId}', 'patch');
    expect(fee.body).toMatchObject({ feePaise: 300000, title: 'Evening Pro' });
    expect(await ctx.prisma.sessions.count({ where: { batch_id: b.id } })).toBe(before.length);
    // protect the first Monday session with a participant (cancelled, not deleted) and mark another with attendance (kept)
    const player = await ctx.prisma.players.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), owner_user_id: c.userId, is_self: true, first_name: 'A', last_name: 'B', dob: new Date('1990-01-01'), gender: 'MALE' } });
    const monday = before.find((s) => new Date(s.starts_at.getTime() + 330 * 60_000).getUTCDay() === 1)!;
    const wed = before.find((s) => new Date(s.starts_at.getTime() + 330 * 60_000).getUTCDay() === 3)!;
    await ctx.prisma.session_participants.create({ data: { session_id: monday.id, player_id: player.id } });
    await ctx.prisma.attendance.create({ data: { session_id: wed.id, player_id: player.id, status: 'PRESENT', source: 'COACH', marked_by_user_id: c.userId } });
    const upd = await ctx.http().patch(`/v1/batches/${b.id}`).set(c.auth).send({ schedule: [{ weekday: 5, startTime: '07:00', durationMin: 60 }] }).expect(200);
    expect(upd.body.scheduleLabel).toBe('Fri  7–8 AM');
    const after = await ctx.prisma.sessions.findMany({ where: { batch_id: b.id, status: 'SCHEDULED' } });
    const days = new Set(after.map((s) => new Date(s.starts_at.getTime() + 330 * 60_000).getUTCDay()));
    expect(days.has(5)).toBe(true);
    expect(after.some((s) => s.id === wed.id)).toBe(true); // attendance kept it
    const mon = await ctx.prisma.sessions.findUniqueOrThrow({ where: { id: monday.id } });
    expect(mon.status).toBe('CANCELLED'); // had a participant
    expect(mon.cancel_reason).toBe('Schedule changed');
    expect((await ctx.prisma.notifications.findMany({ where: { user_id: c.userId, event: 'SESSION_CANCELLED' } })).length).toBe(1);
    expect(after.filter((s) => s.id !== wed.id && new Date(s.starts_at.getTime() + 330 * 60_000).getUTCDay() !== 5)).toHaveLength(0);
  });

  it('pause / resume / close: transitions, end date required, future sessions after end date cancelled', async () => {
    const c = await makeVenueCoach(ctx);
    const b = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId))).body;
    const st = (body: any) => ctx.http().post(`/v1/batches/${b.id}/status`).set(c.auth).send(body);
    expect((await st({ status: 'PAUSED' }).expect(200)).body.status).toBe('PAUSED');
    expectProblem(await st({ status: 'PAUSED' }), 409, 'CONFLICT');
    expect((await st({ status: 'ACTIVE' }).expect(200)).body.status).toBe('ACTIVE');
    expectProblem(await st({ status: 'CLOSED' }), 422, 'VALIDATION_FAILED');
    expectProblem(await st({ status: 'CLOSED', endDate: '2000-01-01' }), 422, 'VALIDATION_FAILED');
    expectProblem(await st({ status: 'DRAFT' }), 400, 'VALIDATION_FAILED');
    const end = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const closed = await st({ status: 'CLOSED', endDate: end, reason: 'Season over' }).expect(200);
    expect(closed.body).toMatchObject({ status: 'CLOSED', endDate: end });
    const sessions = await ctx.prisma.sessions.findMany({ where: { batch_id: b.id } });
    const afterEnd = sessions.filter((s) => new Date(s.starts_at.getTime() + 330 * 60_000).toISOString().slice(0, 10) > end);
    expect(afterEnd.length).toBeGreaterThan(0);
    expect(afterEnd.every((s) => s.status === 'CANCELLED')).toBe(true);
    expect(sessions.filter((s) => !afterEnd.includes(s)).every((s) => s.status === 'SCHEDULED')).toBe(true);
    expectProblem(await st({ status: 'ACTIVE' }), 409, 'CONFLICT');
    expectProblem(await ctx.http().patch(`/v1/batches/${b.id}`).set(c.auth).send({ title: 'x' }), 409, 'CONFLICT');
    const audit = await ctx.prisma.audit_log.findMany({ where: { entity_type: 'batch', entity_id: b.id } });
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['BATCH_PAUSED', 'BATCH_ACTIVE', 'BATCH_CLOSED']));
  });

  it('GET /coach/batches lists own batches, filter by status; sessions window validated', async () => {
    const c = await makeVenueCoach(ctx);
    await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId)).expect(201);
    const d = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, { status: 'DRAFT', title: 'Draft one' }))).body;
    const all = await ctx.http().get('/v1/coach/batches').set(c.auth).expect(200);
    expectContract(all, '/coach/batches', 'get');
    expect(all.body).toHaveLength(2);
    const drafts = await ctx.http().get('/v1/coach/batches?status=DRAFT').set(c.auth).expect(200);
    expect(drafts.body.map((x: any) => x.id)).toEqual([d.id]);
    expectProblem(await ctx.http().get('/v1/coach/batches?status=NOPE').set(c.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get(`/v1/batches/${d.id}/sessions?from=2026-05-02&to=2026-05-01`).set(c.auth), 422, 'VALIDATION_FAILED');
    expect((await ctx.http().get(`/v1/batches/${d.id}/sessions`).set(c.auth).expect(200)).body).toEqual([]);
  });

  it('nightly job is idempotent and extends the window as time passes (frozen clock)', async () => {
    const c = await makeVenueCoach(ctx);
    const b = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId))).body;
    const svc = ctx.app.get(SessionsService);
    const n0 = await ctx.prisma.sessions.count({ where: { batch_id: b.id } });
    expect((await svc.generateForBatch(b.id)).created).toBe(0); // idempotent
    ctx.clock.freeze(new Date(Date.now() + 14 * 86_400_000));
    try {
      const r = await svc.generateForBatch(b.id);
      expect(r.created).toBeGreaterThanOrEqual(3);
      expect(r.created).toBeLessThanOrEqual(5);
      expect(await ctx.prisma.sessions.count({ where: { batch_id: b.id } })).toBe(n0 + r.created);
      expect((await svc.generateForBatch(b.id)).created).toBe(0);
      const all = await svc.generateAll();
      expect(all.batches).toBeGreaterThan(0);
    } finally { ctx.clock.unfreeze(); }
  });
});

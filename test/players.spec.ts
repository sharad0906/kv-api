import { batchBody, childBody, createTestApp, login, makeChild, makeParent, makeVenueCoach, TestCtx, upload } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('players, children and consents (US-CHILD-01/02, BR-03/11/40)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('parent adds a child: needs PARENT role and KYC PASSED; contract matches; shows in /players and /me', async () => {
    const s = await login(ctx);
    expectProblem(await ctx.http().post('/v1/players').set(s.auth).send(childBody()), 403, 'FORBIDDEN'); // no PARENT role
    await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'PARENT' }).expect(201);
    expectProblem(await ctx.http().post('/v1/players').set(s.auth).send(childBody()), 403, 'KYC_REQUIRED');
    const u = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${s.phone}` } });
    await ctx.prisma.users.update({ where: { id: u.id }, data: { kyc_status: 'PASSED' } });
    const res = await ctx.http().post('/v1/players').set(s.auth).send(childBody({ sports: [{ sportCode: 'VOLLEYBALL', level: 'BEGINNER', attributes: { POSITION: 'Setter' } }] })).expect(201);
    expectContract(res, '/players', 'post');
    expect(res.body).toMatchObject({ isSelf: false, isMinor: true, displayName: 'Ananya S', consentsComplete: false });
    expect(res.body.sports[0]).toMatchObject({ sportCode: 'VOLLEYBALL', level: 'BEGINNER', attributes: { POSITION: 'Setter' }, rating: null });
    const list = await ctx.http().get('/v1/players').set(s.auth).expect(200);
    expectContract(list, '/players', 'get');
    expect(list.body).toHaveLength(1);
    expect((await ctx.http().get('/v1/me').set(s.auth)).body.players[0].id).toBe(res.body.id);
  });

  it('validates child details: under 18, future dob, sport attributes, city, max 6 children', async () => {
    const p = await makeParent(ctx);
    const post = (b: any) => ctx.http().post('/v1/players').set(p.auth).send(b);
    expectProblem(await post(childBody({ dob: '1990-01-01' })), 422, 'VALIDATION_FAILED');
    expectProblem(await post(childBody({ dob: '2090-01-01' })), 422, 'VALIDATION_FAILED');
    expectProblem(await post(childBody({ dob: 'nope' })), 400, 'VALIDATION_FAILED');
    expectProblem(await post(childBody({ gender: 'X' })), 400, 'VALIDATION_FAILED');
    expectProblem(await post(childBody({ sports: [{ sportCode: 'NOPE' }] })), 422, 'VALIDATION_FAILED');
    expectProblem(await post(childBody({ sports: [{ sportCode: 'VOLLEYBALL', attributes: { POSITION: 'Goalie' } }] })), 422, 'VALIDATION_FAILED');
    expectProblem(await post(childBody({ cityId: '0190a000-0000-7000-8000-000000000000' })), 422, 'VALIDATION_FAILED');
    for (let i = 0; i < 6; i++) await post(childBody({ firstName: `Kid${i}` })).expect(201);
    expectProblem(await post(childBody()), 422, 'MAX_CHILDREN_REACHED');
  });

  it('consents: DATA_PROCESSING required, withdrawal recorded, state per type, parent only', async () => {
    const p = await makeParent(ctx);
    const child = (await ctx.http().post('/v1/players').set(p.auth).send(childBody()).expect(201)).body;
    const empty = await ctx.http().get(`/v1/players/${child.id}/consents`).set(p.auth).expect(200);
    expectContract(empty, '/players/{playerId}/consents', 'get');
    expect(empty.body.map((c: any) => [c.type, c.granted])).toEqual([['DATA_PROCESSING', false], ['LEADERBOARD_PUBLIC', false], ['MEDIA_PUBLIC', false]]);
    const post = (consents: any[]) => ctx.http().post(`/v1/players/${child.id}/consents`).set(p.auth).set('X-Device-Id', 'dev-1').send({ textVersion: '2026-12-01', consents });
    expectProblem(await post([{ type: 'LEADERBOARD_PUBLIC', granted: true }]), 422, 'CONSENT_REQUIRED');
    expectProblem(await post([{ type: 'DATA_PROCESSING', granted: false }]), 422, 'CONSENT_REQUIRED');
    const ok = await post([{ type: 'DATA_PROCESSING', granted: true }, { type: 'LEADERBOARD_PUBLIC', granted: true }]).expect(201);
    expectContract(ok, '/players/{playerId}/consents', 'post');
    expect(ok.body.find((c: any) => c.type === 'LEADERBOARD_PUBLIC')).toMatchObject({ granted: true, textVersion: '2026-12-01' });
    const rec = await ctx.prisma.consents.findFirstOrThrow({ where: { player_id: child.id, type: 'DATA_PROCESSING' } });
    expect(rec).toMatchObject({ parent_user_id: p.userId, method: 'IN_APP_CHECKBOX_AFTER_KYC', device_id: 'dev-1', text_version: '2026-12-01' });
    expect((await ctx.http().get(`/v1/players/${child.id}`).set(p.auth)).body.consentsComplete).toBe(true);
    await post([{ type: 'LEADERBOARD_PUBLIC', granted: false }]).expect(201);
    await post([{ type: 'DATA_PROCESSING', granted: false }]).expect(201); // withdrawal
    expect((await ctx.http().get(`/v1/players/${child.id}`).set(p.auth)).body.consentsComplete).toBe(false);
    expect(await ctx.prisma.audit_log.count({ where: { action: 'CONSENT_DATA_PROCESSING_WITHDRAWN', entity_id: child.id } })).toBe(1);
    const other = await makeParent(ctx);
    expectProblem(await ctx.http().post(`/v1/players/${child.id}/consents`).set(other.auth).send({ textVersion: 'v', consents: [{ type: 'DATA_PROCESSING', granted: true }] }), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get(`/v1/players/${child.id}/consents`).set(other.auth), 404, 'NOT_FOUND');
  });

  it('adults have no consents endpoint', async () => {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-01-01', gender: 'FEMALE' } }).expect(201);
    expectProblem(await ctx.http().post(`/v1/players/${me.body.players[0].id}/consents`).set(s.auth).send({ textVersion: 'v', consents: [{ type: 'DATA_PROCESSING', granted: true }] }), 422, 'VALIDATION_FAILED');
  });

  it('PATCH profile and PUT sports are owner-only; summary matches the contract', async () => {
    const p = await makeParent(ctx);
    const child = await makeChild(ctx, p);
    const avatar = await upload(ctx, p.auth, 'PLAYER_AVATAR');
    const res = await ctx.http().patch(`/v1/players/${child.id}`).set(p.auth).send({ firstName: 'Anu', heightCm: 150, weightKg: 40, avatarKey: avatar }).expect(200);
    expectContract(res, '/players/{playerId}', 'patch');
    expect(res.body).toMatchObject({ firstName: 'Anu', displayName: 'Anu S' });
    expect(res.body.avatarUrl).toContain(avatar);
    expectProblem(await ctx.http().patch(`/v1/players/${child.id}`).set(p.auth).send({ dob: '2000-01-01' }), 400, 'VALIDATION_FAILED'); // dob immutable
    expectProblem(await ctx.http().patch(`/v1/players/${child.id}`).set(p.auth).send({ avatarKey: 'player_avatar/x.png' }), 422, 'VALIDATION_FAILED');
    await ctx.http().put(`/v1/players/${child.id}/sports/VOLLEYBALL`).set(p.auth).send({ level: 'INTERMEDIATE', attributes: { POSITION: 'Libero' } }).expect(204);
    await ctx.http().put(`/v1/players/${child.id}/sports/VOLLEYBALL`).set(p.auth).send({ level: 'ADVANCED' }).expect(204);
    expectProblem(await ctx.http().put(`/v1/players/${child.id}/sports/VOLLEYBALL`).set(p.auth).send({ attributes: { POSITION: 'Goalie' } }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put(`/v1/players/${child.id}/sports/NOPE`).set(p.auth).send({}), 422, 'VALIDATION_FAILED');
    const sum = await ctx.http().get(`/v1/players/${child.id}/sports/VOLLEYBALL`).set(p.auth).expect(200);
    expectContract(sum, '/players/{playerId}/sports/{sportCode}', 'get');
    expect(sum.body).toMatchObject({ progressScore: null, rating: null, ratingProvisional: true, ratingEligibility: { attendedSessions: 0, hasAssessment: false }, attendanceThisMonth: { attended: 0, held: 0 }, badges: [] });
    const other = await makeParent(ctx);
    expectProblem(await ctx.http().patch(`/v1/players/${child.id}`).set(other.auth).send({ firstName: 'X' }), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().put(`/v1/players/${child.id}/sports/VOLLEYBALL`).set(other.auth).send({}), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get('/v1/players/not-a-uuid').set(p.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get('/v1/players'), 401, 'UNAUTHORIZED');
  });

  it('BR-03: a coach sees a player only with a relationship (trial/enrolment) and never the dob', async () => {
    const coach = await makeVenueCoach(ctx);
    const p = await makeParent(ctx);
    const child = await makeChild(ctx, p);
    expectProblem(await ctx.http().get(`/v1/players/${child.id}`).set(coach.auth), 404, 'NOT_FOUND');
    const b = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId))).body;
    const enrol = await ctx.prisma.enrolments.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), batch_id: b.id, player_id: child.id, enrolled_by_user_id: p.userId, status: 'ACTIVE', plan: 'MONTHLY' } });
    const res = await ctx.http().get(`/v1/players/${child.id}`).set(coach.auth).expect(200);
    expectContract(res, '/players/{playerId}', 'get');
    expect(res.body.dob).toBeUndefined();
    expect(res.body.firstName).toBeUndefined();
    expect(res.body.displayName).toBe('Ananya S');
    expectProblem(await ctx.http().patch(`/v1/players/${child.id}`).set(coach.auth).send({ firstName: 'X' }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().get(`/v1/players/${child.id}/consents`).set(coach.auth), 403, 'FORBIDDEN');
    // ended 200 days ago -> relationship lapsed
    await ctx.prisma.enrolments.update({ where: { id: enrol.id }, data: { status: 'CANCELLED', updated_at: new Date(Date.now() - 200 * 86_400_000) } });
    expectProblem(await ctx.http().get(`/v1/players/${child.id}`).set(coach.auth), 404, 'NOT_FOUND');
    await ctx.prisma.enrolments.update({ where: { id: enrol.id }, data: { updated_at: new Date(Date.now() - 100 * 86_400_000) } });
    await ctx.http().get(`/v1/players/${child.id}`).set(coach.auth).expect(200); // within 180 days
    const other = await makeVenueCoach(ctx);
    expectProblem(await ctx.http().get(`/v1/players/${child.id}`).set(other.auth), 404, 'NOT_FOUND');
  });
});

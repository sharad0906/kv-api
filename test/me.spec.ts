import { createTestApp, login, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

const adult = { firstName: 'Ravi', lastName: 'Kumar', dob: '1990-05-10', gender: 'MALE' };

describe('me (US-AUTH-02, US-SPORT-01)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('GET /me for a brand new account matches the contract, phone masked', async () => {
    const s = await login(ctx);
    const res = await ctx.http().get('/v1/me').set(s.auth).expect(200);
    expectContract(res, '/me', 'get');
    expect(res.body.roles).toEqual([]);
    expect(res.body.phoneMasked).toMatch(/^\+91 \d{2}•••••\d{3}$/);
    expect(JSON.stringify(res.body)).not.toContain(s.phone);
    expect(res.body.coachId).toBeNull();
  });

  it('PATCH /me updates profile fields; rejects unknown city and foreign role', async () => {
    const s = await login(ctx);
    const city = (await ctx.http().get('/v1/cities').expect(200)).body[0];
    const res = await ctx.http().patch('/v1/me').set(s.auth)
      .send({ name: 'Sneha Menon', email: 'sneha@example.com', language: 'hi', cityId: city.id, whatsappOptIn: true }).expect(200);
    expectContract(res, '/me', 'patch');
    expect(res.body).toMatchObject({ name: 'Sneha Menon', language: 'hi', whatsappOptIn: true, city: { id: city.id } });
    expectProblem(await ctx.http().patch('/v1/me').set(s.auth).send({ cityId: '0190a000-0000-7000-8000-000000000000' }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().patch('/v1/me').set(s.auth).send({ lastActiveRole: 'COACH' }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().patch('/v1/me').set(s.auth).send({ language: 'fr' }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().patch('/v1/me').set(s.auth).send({ avatarKey: 'avatar/not/mine.jpg' }), 422, 'VALIDATION_FAILED');
  });

  it('avatarKey must come from an upload the user owns', async () => {
    const s = await login(ctx);
    const up = await ctx.http().post('/v1/uploads').set(s.auth).send({ purpose: 'AVATAR', contentType: 'image/png', sizeBytes: 1000 }).expect(201);
    const res = await ctx.http().patch('/v1/me').set(s.auth).send({ avatarKey: up.body.key }).expect(200);
    expectContract(res, '/me', 'patch');
    expect(res.body.avatarUrl).toContain(up.body.key);
    const other = await login(ctx);
    expectProblem(await ctx.http().patch('/v1/me').set(other.auth).send({ avatarKey: up.body.key }), 422, 'VALIDATION_FAILED');
  });

  it('STUDENT role requires an adult selfPlayer and creates the self player', async () => {
    const s = await login(ctx);
    expectProblem(await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT' }), 422, 'VALIDATION_FAILED');
    const res = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: adult }).expect(201);
    expectContract(res, '/me/roles', 'post');
    expect(res.body.roles).toEqual(['STUDENT']);
    expect(res.body.lastActiveRole).toBe('STUDENT');
    expect(res.body.players).toHaveLength(1);
    expect(res.body.players[0]).toMatchObject({ isSelf: true, isMinor: false, displayName: 'Ravi K', initials: 'RK', age: expect.any(Number) });
    // idempotent: adding again keeps one self player
    const again = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: adult }).expect(201);
    expect(again.body.players).toHaveLength(1);
  });

  it('under-18 player is refused with AGE_UNDER_18 (BR-11/40)', async () => {
    const s = await login(ctx);
    const dob = new Date(Date.now() - 16 * 365.25 * 86400_000).toISOString().slice(0, 10);
    expectProblem(await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { ...adult, dob } }), 422, 'AGE_CHECK_REQUIRED'); // 13-17: teen flow (U18)
    const kid = new Date(Date.now() - 11 * 365.25 * 86400_000).toISOString().slice(0, 10);
    expectProblem(await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { ...adult, dob: kid } }), 422, 'AGE_UNDER_18');
    const me = await ctx.http().get('/v1/me').set(s.auth).expect(200);
    expect(me.body.roles).toEqual([]);
  });

  it('PARENT and COACH roles can coexist; COACH creates a coach record; PLATFORM_ADMIN is forbidden', async () => {
    const s = await login(ctx);
    await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'PARENT' }).expect(201);
    const res = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'COACH' }).expect(201);
    expectContract(res, '/me/roles', 'post');
    expect(res.body.roles.sort()).toEqual(['COACH', 'PARENT']);
    expect(res.body.coachId).toMatch(/^[0-9a-f-]{36}$/);
    expectProblem(await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'PLATFORM_ADMIN' }), 403, 'FORBIDDEN');
    const patched = await ctx.http().patch('/v1/me').set(s.auth).send({ lastActiveRole: 'COACH' }).expect(200);
    expect(patched.body.lastActiveRole).toBe('COACH');
    // role switcher header works for held roles
    await ctx.http().get('/v1/me').set(s.auth).set('X-Active-Role', 'COACH').expect(200);
  });

  it('PUT /me/sports adds to the selection (CC-12), validates codes', async () => {
    const s = await login(ctx);
    await ctx.http().put('/v1/me/sports').set(s.auth).send({ sportCodes: ['VOLLEYBALL', 'CRICKET'] }).expect(204);
    let me = await ctx.http().get('/v1/me').set(s.auth).expect(200);
    expect(me.body.sportCodes.sort()).toEqual(['CRICKET', 'VOLLEYBALL']);
    await ctx.http().put('/v1/me/sports').set(s.auth).send({ sportCodes: ['TENNIS'] }).expect(204);
    me = await ctx.http().get('/v1/me').set(s.auth).expect(200);
    expect(me.body.sportCodes.sort()).toEqual(['CRICKET', 'TENNIS', 'VOLLEYBALL']);
    expectProblem(await ctx.http().put('/v1/me/sports').set(s.auth).send({ sportCodes: ['QUIDDITCH'] }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put('/v1/me/sports').set(s.auth).send({ sportCodes: [] }), 400, 'VALIDATION_FAILED');
  });

  it('POST /me/devices upserts a push token', async () => {
    const s = await login(ctx);
    const pushToken = `fcm-${Date.now()}-${Math.random()}`;
    const body = { platform: 'android', pushToken, appVersion: '1.0.0' };
    await ctx.http().post('/v1/me/devices').set(s.auth).send(body).expect(204);
    await ctx.http().post('/v1/me/devices').set(s.auth).send({ ...body, appVersion: '1.0.1' }).expect(204);
    const rows = await ctx.prisma.devices.findMany({ where: { push_token: pushToken } });
    expect(rows).toHaveLength(1);
    expect(rows[0].app_version).toBe('1.0.1');
    expectProblem(await ctx.http().post('/v1/me/devices').set(s.auth).send({ platform: 'palm', pushToken: 'x' }), 400, 'VALIDATION_FAILED');
  });

  it('DELETE /me schedules deletion (202), revokes sessions and blocks the account', async () => {
    const s = await login(ctx);
    await ctx.http().delete('/v1/me').set(s.auth).expect(202);
    expectProblem(await ctx.http().get('/v1/me').set(s.auth), 401, 'UNAUTHORIZED');
    expectProblem(await ctx.http().post('/v1/auth/refresh').send({ refreshToken: s.refreshToken }), 401, 'UNAUTHORIZED');
    const audit = await ctx.prisma.audit_log.findFirst({ where: { action: 'ACCOUNT_DELETION_REQUESTED' }, orderBy: { id: 'desc' } });
    expect(audit).not.toBeNull();
  });
});

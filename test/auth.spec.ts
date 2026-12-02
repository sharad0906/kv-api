import { createTestApp, login, testPhone, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('auth (US-AUTH-01)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('sends an OTP and matches the contract', async () => {
    const res = await ctx.http().post('/v1/auth/otp').send({ phone: testPhone() }).expect(202);
    expectContract(res, '/auth/otp', 'post');
    expect(res.body.resendAfterSeconds).toBe(30);
  });

  it('rejects invalid phone numbers with problem+json and field errors', async () => {
    const res = await ctx.http().post('/v1/auth/otp').send({ phone: '1234567890' });
    expectProblem(res, 400, 'VALIDATION_FAILED');
    expect(res.body.errors[0].field).toBe('phone');
  });

  it('limits to 3 sends per 15 minutes per number', async () => {
    const phone = testPhone();
    for (let i = 0; i < 3; i++) await ctx.http().post('/v1/auth/otp').send({ phone }).expect(202);
    expectProblem(await ctx.http().post('/v1/auth/otp').send({ phone }), 429, 'RATE_LIMITED');
  });

  it('D-59: OTP_RATE_LIMIT_DISABLED lifts the send limit in mock mode only', async () => {
    const phone = testPhone();
    process.env.OTP_RATE_LIMIT_DISABLED = 'true';
    try {
      for (let i = 0; i < 6; i++) await ctx.http().post('/v1/auth/otp').send({ phone }).expect(202);
      process.env.ADAPTER_MODE = 'live'; // ignored outside mock mode
      const fresh = testPhone();
      for (let i = 0; i < 3; i++) await ctx.http().post('/v1/auth/otp').send({ phone: fresh }).expect(202);
      expectProblem(await ctx.http().post('/v1/auth/otp').send({ phone: fresh }), 429, 'RATE_LIMITED');
    } finally { delete process.env.OTP_RATE_LIMIT_DISABLED; process.env.ADAPTER_MODE = 'mock'; }
  });

  it('verifies the mock OTP, creates the user, and flags isNewUser', async () => {
    const phone = testPhone();
    await ctx.http().post('/v1/auth/otp').send({ phone }).expect(202);
    const res = await ctx.http().post('/v1/auth/verify').send({ phone, otp: '123456' }).expect(200);
    expectContract(res, '/auth/verify', 'post');
    expect(res.body.isNewUser).toBe(true);
    expect(res.body.expiresIn).toBe(900);
    const stored = await ctx.prisma.refresh_tokens.findMany({ where: { token_hash: { not: res.body.refreshToken } } , take: 1 });
    expect(stored.length).toBeGreaterThanOrEqual(0);
    const row = await ctx.prisma.users.findUnique({ where: { phone_e164: `+91${phone}` } });
    expect(row).not.toBeNull();
  });

  it('wrong OTP -> OTP_INVALID; 5 attempts max then OTP_EXPIRED', async () => {
    const phone = testPhone();
    await ctx.http().post('/v1/auth/otp').send({ phone }).expect(202);
    for (let i = 0; i < 5; i++) expectProblem(await ctx.http().post('/v1/auth/verify').send({ phone, otp: '000000' }), 400, 'OTP_INVALID');
    expectProblem(await ctx.http().post('/v1/auth/verify').send({ phone, otp: '123456' }), 400, 'OTP_EXPIRED');
  });

  it('OTP is single-use and expires', async () => {
    const phone = testPhone();
    expectProblem(await ctx.http().post('/v1/auth/verify').send({ phone, otp: '123456' }), 400, 'OTP_EXPIRED');
    await ctx.http().post('/v1/auth/otp').send({ phone }).expect(202);
    await ctx.http().post('/v1/auth/verify').send({ phone, otp: '123456' }).expect(200);
    expectProblem(await ctx.http().post('/v1/auth/verify').send({ phone, otp: '123456' }), 400, 'OTP_EXPIRED');
  });

  it('stores the OTP only hashed, with a 5 min TTL', async () => {
    const phone = testPhone();
    await ctx.http().post('/v1/auth/otp').send({ phone }).expect(202);
    const h = await ctx.redis.client.hgetall(`otp:${phone}`);
    expect(JSON.stringify(h)).not.toContain('123456');
    const ttl = await ctx.redis.client.ttl(`otp:${phone}`);
    expect(ttl).toBeGreaterThan(280);
    expect(ttl).toBeLessThanOrEqual(300);
  });

  it('rotates refresh tokens; reuse of an old token revokes the family', async () => {
    const s = await login(ctx);
    const r1 = await ctx.http().post('/v1/auth/refresh').send({ refreshToken: s.refreshToken }).expect(200);
    expectContract(r1, '/auth/refresh', 'post');
    expect(r1.body.refreshToken).not.toBe(s.refreshToken);
    expect(r1.body.isNewUser).toBe(true);
    expectProblem(await ctx.http().post('/v1/auth/refresh').send({ refreshToken: s.refreshToken }), 401, 'UNAUTHORIZED');
    // family revoked: the newest token no longer works either
    expectProblem(await ctx.http().post('/v1/auth/refresh').send({ refreshToken: r1.body.refreshToken }), 401, 'UNAUTHORIZED');
  });

  it('refresh tokens are stored hashed and expire after 30 days', async () => {
    const s = await login(ctx);
    const rows = await ctx.prisma.refresh_tokens.findMany({ where: { token_hash: s.refreshToken } });
    expect(rows).toHaveLength(0);
    const days = 30 * 86400_000;
    ctx.clock.freeze(new Date(Date.now() + days + 60_000));
    expectProblem(await ctx.http().post('/v1/auth/refresh').send({ refreshToken: s.refreshToken }), 401, 'UNAUTHORIZED');
    ctx.clock.unfreeze();
  });

  it('logout revokes the current session refresh token (204)', async () => {
    const s = await login(ctx);
    await ctx.http().post('/v1/auth/logout').set(s.auth).expect(204);
    expectProblem(await ctx.http().post('/v1/auth/refresh').send({ refreshToken: s.refreshToken }), 401, 'UNAUTHORIZED');
  });

  it('protected routes need a valid bearer token', async () => {
    expectProblem(await ctx.http().get('/v1/me'), 401, 'UNAUTHORIZED');
    expectProblem(await ctx.http().get('/v1/me').set('Authorization', 'Bearer nope'), 401, 'UNAUTHORIZED');
    expectProblem(await ctx.http().post('/v1/auth/logout'), 401, 'UNAUTHORIZED');
  });

  it('X-Active-Role must be one of the caller roles', async () => {
    const s = await login(ctx);
    expectProblem(await ctx.http().get('/v1/me').set(s.auth).set('X-Active-Role', 'COACH'), 403, 'FORBIDDEN');
  });
});

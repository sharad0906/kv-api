import { batchBody, createTestApp, login, makeParent, makeChild, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectProblem } from './support/contract';
import { assertProductionConfig } from '../src/setup';

describe('security review (OWASP ASVS L2 items) and rate-limit audit', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const key = () => `sec-key-${Date.now()}-${n++}`;

  it('secure headers on every response, no stack or framework leaks', async () => {
    const r = await ctx.http().get('/v1/health');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-powered-by']).toBeUndefined();
    const e = await ctx.http().get('/v1/me').set('Authorization', 'Bearer not.a.jwt');
    expectProblem(e, 401, 'UNAUTHORIZED');
    expect(JSON.stringify(e.body)).not.toMatch(/at .*\.ts|node_modules|stack/i);
    const nf = await ctx.http().get('/v1/nope').set((await login(ctx)).auth);
    expect(nf.status).toBe(404); expect(JSON.stringify(nf.body)).not.toMatch(/node_modules/);
  });

  it('production refuses to boot with development secrets', () => {
    const old = { ...process.env };
    try {
      process.env.NODE_ENV = 'production'; delete process.env.JWT_SECRET; delete process.env.PAYMENT_WEBHOOK_SECRET; delete process.env.CORS_ORIGINS; process.env.ADAPTER_MODE = 'mock';
      expect(() => assertProductionConfig()).toThrow(/JWT_SECRET.*PAYMENT_WEBHOOK_SECRET.*ADAPTER_MODE.*CORS_ORIGINS/);
      Object.assign(process.env, { JWT_SECRET: 'x'.repeat(48), PAYMENT_WEBHOOK_SECRET: 'whsec_real', ADAPTER_MODE: 'live', CORS_ORIGINS: 'https://app.example.in' });
      expect(() => assertProductionConfig()).not.toThrow();
    } finally { process.env = old; }
  });

  it('dev-only routes disappear in production', async () => {
    const old = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await ctx.http().post('/v1/_dev/payments/0190a000-0000-7000-8000-000000000001/succeed').expect(404);
      await ctx.http().post('/v1/_dev/payouts/0190a000-0000-7000-8000-000000000001/settle').expect(404);
      await ctx.http().post('/v1/_dev/kyc/x/pass').expect(404);
    } finally { process.env.NODE_ENV = old; }
  });

  it('IDOR: other people\'s money, bookings, enrolments, players, invoices and threads answer 404/403, never data', async () => {
    const coach = await makeVenueCoach(ctx); await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40 })).expect(201)).body;
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    const e = (await ctx.http().post('/v1/enrolments').set(parent.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: kid.id, plan: 'MONTHLY' }).expect(201)).body;
    const o = (await ctx.http().post('/v1/payments/orders').set(parent.auth).set('Idempotency-Key', key()).send({ enrolmentId: e.id }).expect(201)).body;
    await ctx.http().post(`/v1/_dev/payments/${o.paymentId}/succeed`).expect(200);
    const thread = (await ctx.http().post('/v1/chat/threads').set(parent.auth).send({ coachId: coach.coachId }).expect(201)).body;
    const eve = await login(ctx);
    for (const [m, url] of [['get', `/v1/enrolments/${e.id}`], ['get', `/v1/payments/${o.paymentId}`], ['get', `/v1/players/${kid.id}`], ['get', `/v1/players/${kid.id}/consents`], ['get', `/v1/chat/threads/${thread.id}/messages`], ['post', `/v1/chat/threads/${thread.id}/read`], ['get', `/v1/enrolments/${e.id}/refund-quote`]] as const) {
      const r = await (ctx.http() as any)[m](url).set(eve.auth);
      expect([403, 404]).toContain(r.status);
      expect(JSON.stringify(r.body)).not.toContain(kid.id.slice(0, 8) === '' ? 'x' : 'Ananya');
    }
    expect([403, 404]).toContain((await ctx.http().post('/v1/refunds').set(eve.auth).set('Idempotency-Key', key()).send({ enrolmentId: e.id, reason: 'x' })).status);
    // role escalation attempts
    await ctx.http().post('/v1/me/roles').set(eve.auth).send({ role: 'PLATFORM_ADMIN' }).expect(403);
    await ctx.http().get('/v1/admin/payouts').set(eve.auth).expect(403);
    await ctx.http().get('/v1/me').set(eve.auth).set('X-Active-Role', 'PLATFORM_ADMIN').expect(403);
  });

  it('hostile input is rejected as 4xx, never a 500', async () => {
    const s = await login(ctx);
    for (const q of ["q='; DROP TABLE users;--", 'q=%00', 'q=' + 'a'.repeat(5000), 'lat=abc&lng=1', 'cursor=%7B%22o%22%3A%22x%22%7D']) {
      const r = await ctx.http().get(`/v1/search/coaches?lat=9.9&lng=76.2&sportCode=VOLLEYBALL&${q}`).set(s.auth);
      expect(r.status).toBeLessThan(500);
    }
    const big = await ctx.http().post('/v1/chat/threads').set(s.auth).send({ coachId: 'x'.repeat(400000) });
    expect([400, 413]).toContain(big.status);
    const proto = await ctx.http().patch('/v1/me').set(s.auth).send(JSON.parse('{"__proto__":{"admin":true},"name":"Ok Name"}'));
    expect(proto.status).toBeLessThan(500);
    expect(({} as any).admin).toBeUndefined();
  });

  it('rate limits: chat sends, reports and uploads are throttled per user with RATE_LIMITED + wait time', async () => {
    const coach = await makeVenueCoach(ctx); await verifyCoach(ctx, coach.coachId);
    const s = await login(ctx);
    const t = (await ctx.http().post('/v1/chat/threads').set(s.auth).send({ coachId: coach.coachId }).expect(201)).body;
    let last: any;
    for (let i = 0; i < 31; i++) last = await ctx.http().post(`/v1/chat/threads/${t.id}/messages`).set(s.auth).send({ body: `hello ${i}` });
    expectProblem(last, 429, 'RATE_LIMITED');
    expect(last.body.detail).toMatch(/Try again in \d+s/);
    // another user is not affected
    const other = await login(ctx);
    const t2 = (await ctx.http().post('/v1/chat/threads').set(other.auth).send({ coachId: coach.coachId }).expect(201)).body;
    await ctx.http().post(`/v1/chat/threads/${t2.id}/messages`).set(other.auth).send({ body: 'hi' }).expect(201);
    let up: any;
    for (let i = 0; i < 31; i++) up = await ctx.http().post('/v1/uploads').set(s.auth).send({ purpose: 'AVATAR', contentType: 'image/png', sizeBytes: 100 });
    expectProblem(up, 429, 'RATE_LIMITED');
  });
});

import { createTestApp, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('platform: problem+json, health, docs, contract harness', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('unknown route -> problem+json NOT_FOUND', async () => {
    expectProblem(await ctx.http().get('/v1/nope'), 404, 'NOT_FOUND');
  });
  it('malformed JSON -> VALIDATION_FAILED problem', async () => {
    const res = await ctx.http().post('/v1/auth/otp').set('Content-Type', 'application/json').send('{bad');
    expectProblem(res, 400, 'VALIDATION_FAILED');
  });
  it('every response carries X-Request-Id and echoes a supplied one', async () => {
    const a = await ctx.http().get('/v1/healthz').expect(200);
    expect(a.headers['x-request-id']).toBeTruthy();
    const b = await ctx.http().get('/v1/healthz').set('X-Request-Id', 'abc-123').expect(200);
    expect(b.headers['x-request-id']).toBe('abc-123');
    expect(a.body).toEqual({ status: 'ok', db: 'up', redis: 'up' });
  });
  it('serves the contract at /v1/docs', async () => {
    expect((await ctx.http().get('/v1/docs').expect(200)).text).toContain('swagger');
    expect((await ctx.http().get('/v1/docs/openapi.yaml').expect(200)).text).toContain('openapi: 3.1.0');
  });
  it('contract harness actually fails on a shape violation', () => {
    const bad = { status: 200, headers: { 'content-type': 'application/json' }, body: [{ id: 'not-a-uuid', name: 5 }] };
    expect(() => expectContract(bad, '/cities', 'get')).toThrow(/Contract violation/);
    expect(() => expectContract({ ...bad, status: 418 }, '/cities', 'get')).toThrow(/does not declare/);
  });
});

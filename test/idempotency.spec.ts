import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { Idempotent } from '../src/common/idempotency';
import { PrismaService } from '../src/common/prisma.service';
import { RedisService } from '../src/common/redis.service';
import { configureApp } from '../src/setup';
import { login } from './support/app';
import { expectProblem } from './support/contract';

let calls = 0;
@Controller('_test')
class IdemTestController {
  @Post('thing') @Idempotent() @HttpCode(201)
  create(@Body() b: any) { calls += 1; if (b.fail) throw new Error('boom'); return { n: calls, echo: b.v ?? null }; }
}

describe('idempotency interceptor (PRD §13)', () => {
  let app: any; let http: () => any; let ctx: any;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule], controllers: [IdemTestController] }).compile();
    app = mod.createNestApplication(); configureApp(app); await app.init();
    http = () => request(app.getHttpServer());
    ctx = { http, prisma: app.get(PrismaService), redis: app.get(RedisService) };
  });
  afterAll(async () => { await app.close(); });

  it('requires the header', async () => {
    const s = await login(ctx);
    expectProblem(await http().post('/v1/_test/thing').set(s.auth).send({}), 400, 'VALIDATION_FAILED');
    expectProblem(await http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'short').send({}), 400, 'VALIDATION_FAILED');
  });

  it('replays the stored response for the same key + same body (handler runs once)', async () => {
    const s = await login(ctx);
    const before = calls;
    const a = await http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'key-replay-001').send({ v: 1, w: 2 }).expect(201);
    const b = await http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'key-replay-001').send({ w: 2, v: 1 }).expect(201);
    expect(b.body).toEqual(a.body);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(calls).toBe(before + 1);
  });

  it('409 CONFLICT for same key + different body', async () => {
    const s = await login(ctx);
    await http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'key-conflict-01').send({ v: 1 }).expect(201);
    expectProblem(await http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'key-conflict-01').send({ v: 2 }), 409, 'CONFLICT');
  });

  it('keys are scoped per user', async () => {
    const s1 = await login(ctx); const s2 = await login(ctx);
    const a = await http().post('/v1/_test/thing').set(s1.auth).set('Idempotency-Key', 'key-shared-001').send({ v: 1 }).expect(201);
    const b = await http().post('/v1/_test/thing').set(s2.auth).set('Idempotency-Key', 'key-shared-001').send({ v: 1 }).expect(201);
    expect(b.body.n).toBeGreaterThan(a.body.n);
  });

  it('a failed handler releases the key so the client can retry', async () => {
    const s = await login(ctx);
    expectProblem(await http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'key-fail-0001').send({ fail: true }), 500, 'INTERNAL');
    expectProblem(await http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'key-fail-0001').send({ fail: true }), 500, 'INTERNAL');
    await http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'key-fail-0001').send({ fail: false }).expect(201);
  });

  it('parallel duplicates execute once', async () => {
    const s = await login(ctx);
    const before = calls;
    const rs = await Promise.all(Array.from({ length: 5 }, () =>
      http().post('/v1/_test/thing').set(s.auth).set('Idempotency-Key', 'key-parallel-1').send({ v: 9 })));
    const ok = rs.filter((r: any) => r.status === 201);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(calls).toBe(before + 1);
    expect(rs.every((r: any) => r.status === 201 || r.status === 409)).toBe(true);
  });
});

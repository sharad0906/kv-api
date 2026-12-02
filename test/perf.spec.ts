import { batchBody, createTestApp, login, makeVenueCoach, TestCtx, verifyCoach } from './support/app';

/**
 * Local load test (PRD s11: reads p95 < 300 ms, search p95 < 800 ms). Runs the real Nest app in-process against the
 * test Postgres/Redis and fires concurrent requests with supertest. Enabled with PERF=1:  PERF=1 npx jest --runInBand test/perf.spec.ts
 */
const run = process.env.PERF === '1' ? describe : describe.skip;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

async function load(total: number, concurrency: number, fn: (i: number) => Promise<number>) {
  const lat: number[] = []; let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => { while (next < total) { const i = next++; lat.push(await fn(i)); } }));
  return { n: lat.length, p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: Math.max(...lat) };
}
const timed = async (f: () => Promise<{ status: number }>, ok: number[]) => { const t = performance.now(); const r = await f(); const d = performance.now() - t; if (!ok.includes(r.status)) throw new Error(`status ${r.status}`); return d; };

run('performance (p95 targets) and concurrent enrolment', () => {
  let ctx: TestCtx;
  beforeAll(async () => { process.env.RATE_LIMIT_DISABLED = 'true'; ctx = await createTestApp(); }, 60000);
  afterAll(async () => { await ctx.app.close(); });

  it('search < 800 ms p95, reads < 300 ms p95, 100 concurrent enrolments never oversell', async () => {
    const coach = await makeVenueCoach(ctx, 'Load Coach', { lat: 23.2599, lng: 77.4126 });
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, feePaise: 0, capacity: 30 })).expect(201)).body;
    const users = await Promise.all(Array.from({ length: 100 }, async () => {
      const s = await login(ctx);
      const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Load', lastName: 'Tester', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
      return { ...s, playerId: me.body.players[0].id as string };
    }));
    const report: Record<string, any> = {};
    report.search = await load(300, 25, (i) => timed(() => ctx.http().get('/v1/search/coaches?lat=23.2599&lng=77.4126&sportCode=VOLLEYBALL').set(users[i % 100].auth), [200]));
    report.coachProfile = await load(300, 25, (i) => timed(() => ctx.http().get(`/v1/coaches/${coach.coachId}`).set(users[i % 100].auth), [200]));
    report.batchSessions = await load(300, 25, (i) => timed(() => ctx.http().get(`/v1/batches/${batch.id}/sessions`).set(users[i % 100].auth), [200]));
    report.me = await load(300, 25, (i) => timed(() => ctx.http().get('/v1/me').set(users[i % 100].auth), [200]));
    report.home = await load(300, 25, (i) => timed(() => ctx.http().get('/v1/me/home').set(users[i % 100].auth), [200]));
    report.enrol = await load(100, 50, (i) => timed(() => ctx.http().post('/v1/enrolments').set(users[i].auth).set('Idempotency-Key', `perf-${Date.now()}-${i}`).send({ batchId: batch.id, playerId: users[i].playerId, plan: 'MONTHLY' }), [201]));
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(Object.fromEntries(Object.entries(report).map(([k, v]: any) => [k, `n=${v.n} p50=${v.p50.toFixed(0)}ms p95=${v.p95.toFixed(0)}ms p99=${v.p99.toFixed(0)}ms`])), null, 1));
    expect(report.search.p95).toBeLessThan(800);
    for (const k of ['coachProfile', 'batchSessions', 'me', 'home']) expect(report[k].p95).toBeLessThan(300);
    const rows = await ctx.prisma.enrolments.groupBy({ by: ['status'], where: { batch_id: batch.id }, _count: true });
    const active = rows.filter((r) => ['ACTIVE', 'PENDING_PAYMENT', 'OFFERED'].includes(r.status)).reduce((a, r) => a + r._count, 0);
    expect(active).toBeLessThanOrEqual(30); // capacity holds under 100 concurrent requests
    expect(rows.find((r) => r.status === 'WAITLISTED')?._count ?? 0).toBeGreaterThanOrEqual(70);
  }, 240000);
});

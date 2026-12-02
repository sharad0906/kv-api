import { createTestApp, login, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('reference data & uploads (US-SPORT-01/02)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('GET /cities is public and includes the launch cities', async () => {
    const res = await ctx.http().get('/v1/cities').expect(200);
    expectContract(res, '/cities', 'get');
    expect(res.body.map((c: any) => c.name)).toEqual(expect.arrayContaining(['Kochi', 'Bengaluru', 'Pune']));
  });

  it('GET /sports returns the 10 seeded sports with skills', async () => {
    const res = await ctx.http().get('/v1/sports').expect(200);
    expectContract(res, '/sports', 'get');
    expect(res.body).toHaveLength(10);
    const vb = res.body.find((s: any) => s.code === 'VOLLEYBALL');
    expect(vb.skills.length).toBeGreaterThan(3);
    expect(vb.cityCoachCount).toBeUndefined();
  });

  it('GET /sports?cityId adds coach counts and BR-01 availability (threshold or force-enable)', async () => {
    const cities = (await ctx.http().get('/v1/cities')).body;
    const kochi = cities.find((c: any) => c.name === 'Kochi');
    let res = await ctx.http().get(`/v1/sports?cityId=${kochi.id}`).expect(200);
    expectContract(res, '/sports', 'get');
    expect(res.body.every((s: any) => typeof s.cityCoachCount === 'number' && typeof s.availableInCity === 'boolean')).toBe(true);
    expect(res.body.find((s: any) => s.code === 'VOLLEYBALL').availableInCity).toBe(false);
    await ctx.prisma.sport_city_overrides.upsert({
      where: { sport_code_city_id: { sport_code: 'VOLLEYBALL', city_id: kochi.id } }, update: { force_enabled: true },
      create: { sport_code: 'VOLLEYBALL', city_id: kochi.id, force_enabled: true },
    });
    res = await ctx.http().get(`/v1/sports?cityId=${kochi.id}`).expect(200);
    expect(res.body.find((s: any) => s.code === 'VOLLEYBALL').availableInCity).toBe(true);
    await ctx.prisma.sport_city_overrides.deleteMany({ where: { sport_code: 'VOLLEYBALL', city_id: kochi.id } });
    expectProblem(await ctx.http().get('/v1/sports?cityId=abc'), 400, 'VALIDATION_FAILED');
  });

  it('POST /sport-requests records a request (free text or code), de-duplicates', async () => {
    const s = await login(ctx);
    const city = (await ctx.http().get('/v1/cities')).body[0];
    const r = await ctx.http().post('/v1/sport-requests').set(s.auth).send({ sportName: 'Kabaddi', cityId: city.id }).expect(201);
    expectContract(r, '/sport-requests', 'post');
    const r2 = await ctx.http().post('/v1/sport-requests').set(s.auth).send({ sportName: 'Kabaddi', cityId: city.id }).expect(201);
    expect(r2.body.id).toBe(r.body.id);
    await ctx.http().post('/v1/sport-requests').set(s.auth).send({ sportCode: 'TENNIS', cityId: city.id }).expect(201);
    expectProblem(await ctx.http().post('/v1/sport-requests').set(s.auth).send({}), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/sport-requests').set(s.auth).send({ sportCode: 'NOPE' }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/sport-requests'), 401, 'UNAUTHORIZED');
  });

  it('POST /uploads returns a 10 minute presigned URL and records the key', async () => {
    const s = await login(ctx);
    const res = await ctx.http().post('/v1/uploads').set(s.auth).send({ purpose: 'CREDENTIAL', contentType: 'application/pdf', sizeBytes: 500_000 }).expect(201);
    expectContract(res, '/uploads', 'post');
    expect(res.body.key).toMatch(/^credential\/.+\.pdf$/);
    expect(res.body.headers['Content-Type']).toBe('application/pdf');
    const ms = new Date(res.body.expiresAt).getTime() - Date.now();
    expect(ms).toBeGreaterThan(9 * 60_000);
    expect(ms).toBeLessThanOrEqual(10 * 60_000);
    expect(await ctx.prisma.uploads.findUnique({ where: { key: res.body.key } })).toMatchObject({ purpose: 'CREDENTIAL', size_bytes: 500_000 });
  });

  it('POST /uploads validates size, type and purpose', async () => {
    const s = await login(ctx);
    const post = (b: any) => ctx.http().post('/v1/uploads').set(s.auth).send(b);
    expectProblem(await post({ purpose: 'AVATAR', contentType: 'image/png', sizeBytes: 10 * 1024 * 1024 + 1 }), 400, 'VALIDATION_FAILED');
    expectProblem(await post({ purpose: 'AVATAR', contentType: 'image/gif', sizeBytes: 100 }), 400, 'VALIDATION_FAILED');
    expectProblem(await post({ purpose: 'AVATAR', contentType: 'application/pdf', sizeBytes: 100 }), 422, 'VALIDATION_FAILED');
    expectProblem(await post({ purpose: 'WALLPAPER', contentType: 'image/png', sizeBytes: 100 }), 400, 'VALIDATION_FAILED');
  });
});

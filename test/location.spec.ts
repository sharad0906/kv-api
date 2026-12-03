import { createTestApp, login, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('onboarding location: GET /geo/resolve and PATCH /me lat/lng (CC-09)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('resolves a position to the nearest city and flags unsupported areas', async () => {
    const pune = await ctx.http().get('/v1/geo/resolve?lat=18.53&lng=73.86').expect(200);
    expectContract(pune, '/geo/resolve', 'get');
    expect(pune.body).toMatchObject({ cityName: 'Pune', supported: true });
    expect((await ctx.http().get('/v1/geo/resolve?lat=9.98&lng=76.28').expect(200)).body).toMatchObject({ cityName: 'Kochi', supported: true });
    const far = await ctx.http().get('/v1/geo/resolve?lat=28.61&lng=77.21').expect(200); // Delhi
    expectContract(far, '/geo/resolve', 'get');
    expect(far.body.supported).toBe(false); expect(far.body.cityId).toBeTruthy();
    expectProblem(await ctx.http().get('/v1/geo/resolve?lat=95&lng=10'), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get('/v1/geo/resolve?lat=10'), 400, 'VALIDATION_FAILED');
  });

  it('PATCH /me stores a coarse position, sets the city from it, and validates', async () => {
    const u = await login(ctx);
    const r = await ctx.http().patch('/v1/me').set(u.auth).send({ lat: 18.52043, lng: 73.85674 }).expect(200);
    expectContract(r, '/me', 'patch');
    expect(r.body).toMatchObject({ lat: 18.52, lng: 73.86, city: { name: 'Pune' } });
    const kochi = (await ctx.http().get('/v1/cities')).body.find((c: any) => c.name === 'Kochi');
    const r2 = await ctx.http().patch('/v1/me').set(u.auth).send({ cityId: kochi.id, lat: 9.9312, lng: 76.2673 }).expect(200);
    expect(r2.body).toMatchObject({ lat: 9.93, lng: 76.27, city: { name: 'Kochi' } });
    // unsupported area: position saved, city untouched
    const r3 = await ctx.http().patch('/v1/me').set(u.auth).send({ lat: 28.6139, lng: 77.209 }).expect(200);
    expect(r3.body).toMatchObject({ lat: 28.61, lng: 77.21, city: { name: 'Kochi' } });
    expectProblem(await ctx.http().patch('/v1/me').set(u.auth).send({ lat: 10 }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().patch('/v1/me').set(u.auth).send({ lat: 100, lng: 10 }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().patch('/v1/me').set(u.auth).send({ cityId: '00000000-0000-4000-8000-000000000000' }), 422, 'VALIDATION_FAILED');
  });
});

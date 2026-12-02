import { createTestApp, firstCity, login, makeCoach, TestCtx, upload } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('venues (US-VENUE-01)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  const body = (cityId: string, extra: any = {}) => ({
    name: 'Court One', address: '12 Marine Drive, Kochi', area: 'Marine Drive', cityId, pincode: '682031', lat: 9.97, lng: 76.28,
    sports: [{ sportCode: 'VOLLEYBALL', venueType: 'INDOOR' }], facilities: ['PARKING', 'FLOODLIGHTS'], ...extra,
  });

  it('coach creates, reads and edits a venue; contract matches', async () => {
    const c = await makeCoach(ctx);
    const city = await firstCity(ctx);
    const photo = await upload(ctx, c.auth, 'VENUE_PHOTO', 'image/jpeg');
    const res = await ctx.http().post('/v1/venues').set(c.auth).send(body(city.id, { photoKeys: [photo] })).expect(201);
    expectContract(res, '/venues', 'post');
    expect(res.body).toMatchObject({ name: 'Court One', lat: 9.97, sports: [{ sportCode: 'VOLLEYBALL', venueType: 'INDOOR' }] });
    expect(res.body.photoUrls[0]).toContain(photo);
    const id = res.body.id;
    const got = await ctx.http().get(`/v1/venues/${id}`).set((await login(ctx)).auth).expect(200); // any signed-in user
    expectContract(got, '/venues/{venueId}', 'get');
    const patched = await ctx.http().patch(`/v1/venues/${id}`).set(c.auth).send({ name: 'Court Two', sports: [{ sportCode: 'VOLLEYBALL', venueType: 'SAND' }], facilities: [] }).expect(200);
    expectContract(patched, '/venues/{venueId}', 'patch');
    expect(patched.body).toMatchObject({ name: 'Court Two', sports: [{ sportCode: 'VOLLEYBALL', venueType: 'SAND' }], facilities: [] });
    const mine = await ctx.http().get('/v1/coach/venues').set(c.auth).expect(200);
    expectContract(mine, '/coach/venues', 'get');
    expect(mine.body.map((v: any) => v.id)).toEqual([id]);
  });

  it('validates venue types from the sport config, city, pincode, facilities, photos (max 6)', async () => {
    const c = await makeCoach(ctx);
    const city = await firstCity(ctx);
    const post = (b: any) => ctx.http().post('/v1/venues').set(c.auth).send(b);
    const e1 = await post(body(city.id, { sports: [{ sportCode: 'VOLLEYBALL', venueType: 'TURF' }] }));
    expectProblem(e1, 422, 'VALIDATION_FAILED');
    expect(e1.body.errors[0].field).toBe('sports.0.venueType');
    expectProblem(await post(body(city.id, { sports: [{ sportCode: 'NOPE', venueType: 'TURF' }] })), 422, 'VALIDATION_FAILED');
    expectProblem(await post(body('0190a000-0000-7000-8000-000000000000')), 422, 'VALIDATION_FAILED');
    expectProblem(await post(body(city.id, { pincode: '012345' })), 400, 'VALIDATION_FAILED');
    expectProblem(await post(body(city.id, { facilities: ['POOL'] })), 400, 'VALIDATION_FAILED');
    expectProblem(await post(body(city.id, { photoKeys: Array(7).fill('a') })), 400, 'VALIDATION_FAILED');
    expectProblem(await post(body(city.id, { photoKeys: ['venue_photo/not/mine.png'] })), 422, 'VALIDATION_FAILED');
    expectProblem(await post({ name: 'x' }), 400, 'VALIDATION_FAILED');
    const { lat: _lat, ...noPin } = body(city.id);
    expectProblem(await post(noPin), 400, 'VALIDATION_FAILED'); // map pin required
  });

  it('authz: only coaches/academy admins create; only the owner edits; unauthenticated rejected', async () => {
    const city = await firstCity(ctx);
    const student = await login(ctx);
    expectProblem(await ctx.http().post('/v1/venues').set(student.auth).send(body(city.id)), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().post('/v1/venues').send(body(city.id)), 401, 'UNAUTHORIZED');
    const a = await makeCoach(ctx); const b = await makeCoach(ctx);
    const v = (await ctx.http().post('/v1/venues').set(a.auth).send(body(city.id)).expect(201)).body;
    expectProblem(await ctx.http().patch(`/v1/venues/${v.id}`).set(b.auth).send({ name: 'Hijack' }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().patch(`/v1/venues/${v.id}`).set(student.auth).send({ name: 'Hijack' }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().get('/v1/venues/0190a000-0000-7000-8000-000000000000').set(a.auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get('/v1/venues/not-a-uuid').set(a.auth), 400, 'VALIDATION_FAILED');
    expect((await ctx.http().get('/v1/coach/venues').set(b.auth)).body).toEqual([]);
  });

  it('academy venues are shared with the academy coaches', async () => {
    const city = await firstCity(ctx);
    const adminUser = await makeCoach(ctx, 'Academy Owner');
    await ctx.http().post('/v1/me/roles').set(adminUser.auth).send({ role: 'ACADEMY_ADMIN' }).expect(201);
    const academy = await ctx.prisma.academies.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), name: 'Kochi Volley', admin_user_id: adminUser.userId, city_id: city.id } });
    await ctx.prisma.coaches.update({ where: { id: adminUser.coachId }, data: { academy_id: academy.id } });
    const member = await makeCoach(ctx);
    const outsider = await makeCoach(ctx);
    await ctx.prisma.coaches.update({ where: { id: member.coachId }, data: { academy_id: academy.id } });
    expectProblem(await ctx.http().post('/v1/venues').set(outsider.auth).send(body(city.id, { academyId: academy.id })), 403, 'FORBIDDEN');
    const v = (await ctx.http().post('/v1/venues').set(adminUser.auth).send(body(city.id, { academyId: academy.id })).expect(201)).body;
    expect((await ctx.http().get('/v1/coach/venues').set(member.auth)).body.map((x: any) => x.id)).toContain(v.id);
    expect((await ctx.http().get('/v1/coach/venues').set(outsider.auth)).body).toEqual([]);
    await ctx.http().patch(`/v1/venues/${v.id}`).set(member.auth).send({ area: 'Edapally' }).expect(200);
  });
});

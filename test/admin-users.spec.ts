import { createTestApp, login, makeAdmin, makeCoach, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { newId } from '../src/common/ids';

describe('admin users and sport demand (A02, A05)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('search by name/phone, contract shape, admin only', async () => {
    const admin = await makeAdmin(ctx);
    const nm = `Zorblax${Date.now()}`;
    const c = await makeCoach(ctx, nm);
    await ctx.prisma.users.update({ where: { id: c.userId }, data: { name: nm } });
    const r = await ctx.http().get(`/v1/admin/users?q=${nm}`).set(admin.auth).expect(200);
    expectContract(r, '/admin/users', 'get');
    expect(r.body).toEqual([expect.objectContaining({ id: c.userId, name: nm, coachId: c.coachId, isSuspended: false, roles: expect.arrayContaining(['COACH']) })]);
    expect((await ctx.http().get(`/v1/admin/users?q=${c.phone.slice(0, 8)}`).set(admin.auth).expect(200)).body.some((u: any) => u.id === c.userId)).toBe(true);
    expectProblem(await ctx.http().get('/v1/admin/users').set(admin.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get(`/v1/admin/users?q=${nm}`).set(c.auth), 403, 'FORBIDDEN');
  });

  it('suspend signs the user out and blocks them; unsuspend restores; audited', async () => {
    const admin = await makeAdmin(ctx);
    const u = await login(ctx);
    const id = (await ctx.http().get('/v1/me').set(u.auth).expect(200)).body.id;
    const body = { suspended: true, reason: 'Abusive messages' };
    const r = await ctx.http().post(`/v1/admin/users/${id}/suspend`).set(admin.auth).send(body).expect(204);
    expectContract(r, '/admin/users/{userId}/suspend', 'post');
    await ctx.http().get('/v1/me').set(u.auth).expect(401);
    expect((await ctx.http().get(`/v1/admin/users?q=${u.phone}`).set(admin.auth)).body[0].isSuspended).toBe(true);
    await ctx.http().post(`/v1/admin/users/${id}/suspend`).set(admin.auth).send({ suspended: false, reason: 'Appeal accepted' }).expect(204);
    await ctx.http().get('/v1/me').set(u.auth).expect(200);
    expect(await ctx.prisma.audit_log.count({ where: { entity_id: id, action: { in: ['USER_SUSPENDED', 'USER_UNSUSPENDED'] } } })).toBe(2);
    expectProblem(await ctx.http().post(`/v1/admin/users/${id}/suspend`).set(admin.auth).send({ suspended: true }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`/v1/admin/users/${newId()}/suspend`).set(admin.auth).send(body), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().post(`/v1/admin/users/${admin.userId}/suspend`).set(admin.auth).send(body), 409, 'CONFLICT');
    expectProblem(await ctx.http().post(`/v1/admin/users/${id}/suspend`).set(u.auth).send(body), 403, 'FORBIDDEN');
  });

  it('sport requests are grouped by sport and city', async () => {
    const admin = await makeAdmin(ctx);
    const city = (await ctx.prisma.cities.findFirstOrThrow()).id; const name = `Padel${Date.now()}`;
    const u = await login(ctx); const uid = (await ctx.http().get('/v1/me').set(u.auth)).body.id;
    for (let i = 0; i < 3; i++) await ctx.prisma.sport_requests.create({ data: { id: newId(), user_id: uid, sport_name: name, city_id: city } });
    const r = await ctx.http().get('/v1/admin/sport-requests').set(admin.auth).expect(200);
    expectContract(r, '/admin/sport-requests', 'get');
    expect(r.body).toContainEqual({ sport: name, cityId: city, count: 3 });
    expectProblem(await ctx.http().get('/v1/admin/sport-requests').set(u.auth), 403, 'FORBIDDEN');
  });
});

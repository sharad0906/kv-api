import { createTestApp, login, makeAdmin, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('admin sports and config (US-ADMIN-04, BE-16b)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  it('config: list, update with audit, shape check, unknown key, authz', async () => {
    const admin = await makeAdmin(ctx); const user = await login(ctx);
    const list = await ctx.http().get('/v1/admin/config').set(admin.auth).expect(200);
    expectContract(list, '/admin/config', 'get');
    const hold = list.body.find((c: any) => c.key === 'ENROLMENT_HOLD_MINUTES');
    expect(hold.value).toBe(hold.defaultValue);
    await ctx.http().put('/v1/admin/config/ENROLMENT_HOLD_MINUTES').set(admin.auth).send({ value: 12 }).expect(204);
    try {
      const again = (await ctx.http().get('/v1/admin/config').set(admin.auth).expect(200)).body.find((c: any) => c.key === 'ENROLMENT_HOLD_MINUTES');
      expect(again).toMatchObject({ value: 12, updatedBy: admin.userId });
      const audit = await ctx.prisma.audit_log.findFirst({ where: { action: 'CONFIG_UPDATED', entity_id: 'ENROLMENT_HOLD_MINUTES' }, orderBy: { id: 'desc' } });
      expect(audit?.after).toBe(12);
      expect(audit?.actor_user_id).toBe(admin.userId);
    } finally {
      await ctx.http().put('/v1/admin/config/ENROLMENT_HOLD_MINUTES').set(admin.auth).send({ value: hold.defaultValue }).expect(204);
    }
    expectProblem(await ctx.http().put('/v1/admin/config/ENROLMENT_HOLD_MINUTES').set(admin.auth).send({ value: 'soon' }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put('/v1/admin/config/ENROLMENT_HOLD_MINUTES').set(admin.auth).send({}), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put('/v1/admin/config/NOPE').set(admin.auth).send({ value: 1 }), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().put('/v1/admin/config/ENROLMENT_HOLD_MINUTES').set(user.auth).send({ value: 5 }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().get('/v1/admin/config').set(user.auth), 403, 'FORBIDDEN');
  });

  it('sport create/update with skills; removed skills deactivated; validation', async () => {
    const admin = await makeAdmin(ctx);
    const code = `TEST${Date.now().toString(36).toUpperCase()}`.slice(0, 20);
    const body = { code, name: 'Test Sport', abbr: 'TS', color: '#112233', skills: [{ code: 'SERVE', label: 'Serve' }, { code: 'RECEIVE', label: 'Receive', optional: true }], venueTypes: [{ code: 'INDOOR', label: 'Indoor' }] };
    const r = await ctx.http().put(`/v1/admin/sports/${code}`).set(admin.auth).send(body).expect(200);
    expectContract(r, '/admin/sports/{sportCode}', 'put');
    expect(r.body.skills.map((s: any) => s.code)).toEqual(['SERVE', 'RECEIVE']);
    const r2 = await ctx.http().put(`/v1/admin/sports/${code}`).set(admin.auth).send({ ...body, name: 'Renamed', enabled: false, skills: [{ code: 'SERVE', label: 'Serve!' }] }).expect(200);
    expect(r2.body).toMatchObject({ name: 'Renamed', enabled: false });
    expect(r2.body.skills).toHaveLength(1);
    expect(await ctx.prisma.sport_skills.count({ where: { sport_code: code, active: false } })).toBe(1);
    expect((await ctx.http().get('/v1/sports').set(admin.auth)).body.some((s: any) => s.code === code)).toBe(false); // disabled sports are hidden
    expectProblem(await ctx.http().put(`/v1/admin/sports/${code}`).set(admin.auth).send({ ...body, code: 'OTHER' }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put(`/v1/admin/sports/${code}`).set(admin.auth).send({ ...body, color: 'red' }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put(`/v1/admin/sports/${code}`).set(admin.auth).send({ ...body, skills: [body.skills[0], body.skills[0]] }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put('/v1/admin/sports/bad-code').set(admin.auth).send({ ...body, code: 'bad-code' }), 400, 'VALIDATION_FAILED');
    const user = await login(ctx);
    expectProblem(await ctx.http().put(`/v1/admin/sports/${code}`).set(user.auth).send(body), 403, 'FORBIDDEN');
  });

  it('BR-01 force-enable per city flips availableInCity', async () => {
    const admin = await makeAdmin(ctx);
    const city = (await ctx.http().get('/v1/cities')).body.find((c: any) => c.name === 'Pune').id;
    const code = `FE${Date.now().toString(36).toUpperCase()}`.slice(0, 12);
    await ctx.http().put(`/v1/admin/sports/${code}`).set(admin.auth).send({ code, name: 'Force Sport', abbr: 'FS', color: '#445566', skills: [{ code: 'SKILL_A', label: 'A' }] }).expect(200);
    const avail = async () => (await ctx.http().get(`/v1/sports?cityId=${city}`).set(admin.auth).expect(200)).body.find((s: any) => s.code === code).availableInCity;
    expect(await avail()).toBe(false);
    await ctx.http().put(`/v1/admin/sports/${code}/cities/${city}`).set(admin.auth).send({ forceEnabled: true }).expect(204);
    expect(await avail()).toBe(true);
    await ctx.http().put(`/v1/admin/sports/${code}/cities/${city}`).set(admin.auth).send({ forceEnabled: false }).expect(204);
    expect(await avail()).toBe(false);
    expectProblem(await ctx.http().put(`/v1/admin/sports/NOPE/cities/${city}`).set(admin.auth).send({ forceEnabled: true }), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().put(`/v1/admin/sports/${code}/cities/0190a000-0000-7000-8000-000000000000`).set(admin.auth).send({ forceEnabled: true }), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().put(`/v1/admin/sports/${code}/cities/${city}`).set(admin.auth).send({ forceEnabled: 'yes' }), 400, 'VALIDATION_FAILED');
    await ctx.prisma.sports.update({ where: { code }, data: { enabled: false } }); // keep the shared catalogue at the seeded sports
    expect(await ctx.prisma.audit_log.count({ where: { action: 'SPORT_CITY_OVERRIDE', entity_id: `${code}:${city}` } })).toBe(2);
  });
});

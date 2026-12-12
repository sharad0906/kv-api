import { batchBody, createTestApp, firstCity, login, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { newId } from '../src/common/ids';
import { PayoutsService } from '../src/modules/payments/payouts.service';

describe('academy (US-ACAD-01): setup, invites by phone, shared venues, academy earnings and payouts', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `ac-key-${Date.now()}-${n++}`;
  const phoneOf = async (userId: string) => (await ctx.prisma.users.findUniqueOrThrow({ where: { id: userId } })).phone_e164.replace('+91', '');

  async function academy(name = 'Smash Academy') {
    const admin = await login(ctx); const city = await firstCity(ctx);
    const r = await ctx.http().post('/v1/academies').set(admin.auth).send({ name, cityId: city.id }).expect(201);
    return { admin, city, academy: r.body, res: r };
  }

  it('create: the caller becomes ACADEMY_ADMIN, one academy per admin; admin edits, members read only', async () => {
    const { admin, city, academy: a, res } = await academy();
    expectContract(res, '/academies', 'post');
    expect(a).toMatchObject({ name: 'Smash Academy', payoutToAcademy: false, coaches: [] });
    expect(a.city.id).toBe(city.id);
    const me = await ctx.http().get('/v1/me').set((await login(ctx, await phoneOf((await ctx.prisma.academies.findUniqueOrThrow({ where: { id: a.id } })).admin_user_id))).auth).expect(200);
    expect(me.body.roles).toContain('ACADEMY_ADMIN');
    expectProblem(await ctx.http().post('/v1/academies').set(admin.auth).send({ name: 'Second', cityId: city.id }), 409, 'CONFLICT');
    expectProblem(await ctx.http().post('/v1/academies').set((await login(ctx)).auth).send({ name: 'Xyz', cityId: newId() }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/academies').set((await login(ctx)).auth).send({ name: 'A', cityId: city.id }), 400, 'VALIDATION_FAILED');
    const mine = await ctx.http().get('/v1/academies/mine').set(admin.auth).expect(200);
    expectContract(mine, '/academies/mine', 'get');
    const p = await ctx.http().patch(`/v1/academies/${a.id}`).set(admin.auth).send({ name: 'Smash Elite', payoutToAcademy: true }).expect(200);
    expect(p.body).toMatchObject({ name: 'Smash Elite', payoutToAcademy: true });
    const stranger = await login(ctx);
    expectProblem(await ctx.http().get(`/v1/academies/${a.id}`).set(stranger.auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get('/v1/academies/mine').set(stranger.auth), 404, 'NOT_FOUND');
  });

  it('invites by phone: coach accepts, joins, shares venues; duplicates and other-academy conflicts', async () => {
    const { admin, academy: a } = await academy();
    const coach = await makeVenueCoach(ctx);
    const phone = await phoneOf(coach.userId);
    expectProblem(await ctx.http().post(`/v1/academies/${a.id}/invites`).set(admin.auth).send({ phone: '12345' }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`/v1/academies/${a.id}/invites`).set(coach.auth).send({ phone }), 404, 'NOT_FOUND');
    const inv = await ctx.http().post(`/v1/academies/${a.id}/invites`).set(admin.auth).send({ phone }).expect(201);
    expect(inv.body).toMatchObject({ status: 'PENDING', phone: `+91${phone}` });
    expect((await ctx.http().post(`/v1/academies/${a.id}/invites`).set(admin.auth).send({ phone }).expect(201)).body.id).toBe(inv.body.id); // same pending invite
    expect(await ctx.prisma.notifications.count({ where: { user_id: coach.userId, event: 'ACADEMY_INVITE' } })).toBe(1);
    const list = await ctx.http().get('/v1/coach/academy-invites').set(coach.auth).expect(200);
    expectContract(list, '/coach/academy-invites', 'get');
    expect(list.body[0]).toMatchObject({ id: inv.body.id, academy: { id: a.id, name: 'Smash Academy' } });
    expectProblem(await ctx.http().post(`/v1/coach/academy-invites/${inv.body.id}/accept`).set((await login(ctx)).auth), 404, 'NOT_FOUND');
    await ctx.http().post(`/v1/coach/academy-invites/${inv.body.id}/accept`).set(coach.auth).expect(204);
    expectProblem(await ctx.http().post(`/v1/coach/academy-invites/${inv.body.id}/accept`).set(coach.auth), 409, 'CONFLICT');
    expect((await ctx.http().get(`/v1/academies/${a.id}`).set(admin.auth)).body.coaches.map((c: any) => c.id)).toEqual([coach.coachId]);
    expectProblem(await ctx.http().post(`/v1/academies/${a.id}/invites`).set(admin.auth).send({ phone }), 409, 'CONFLICT');
    // a member can read but not edit
    await ctx.http().get(`/v1/academies/${a.id}`).set(coach.auth).expect(200);
    expectProblem(await ctx.http().patch(`/v1/academies/${a.id}`).set(coach.auth).send({ name: 'Mine now' }), 403, 'FORBIDDEN');
    // shared venue: the admin adds a venue to the academy and the member can run a batch there
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const v = await ctx.http().post('/v1/venues').set(admin.auth).send({ name: 'Academy Hall', address: '1 Court Rd', cityId: a.city.id, lat: 9.97, lng: 76.28, sports: [{ sportCode: 'VOLLEYBALL', venueType: 'INDOOR' }], academyId: a.id }).expect(201);
    await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(v.body.id)).expect(201);
    // another academy cannot take a coach who already belongs elsewhere
    const other = await academy('Other Academy');
    const inv2 = await ctx.http().post(`/v1/academies/${other.academy.id}/invites`).set(other.admin.auth).send({ phone }).expect(201);
    expectProblem(await ctx.http().post(`/v1/coach/academy-invites/${inv2.body.id}/accept`).set(coach.auth), 409, 'CONFLICT');
    await ctx.http().post(`/v1/coach/academy-invites/${inv2.body.id}/decline`).set(coach.auth).expect(204);
    expect((await ctx.prisma.academy_invites.findUniqueOrThrow({ where: { id: inv2.body.id } })).status).toBe('DECLINED');
    // leaving and removal
    await ctx.http().delete(`/v1/academies/${a.id}/coaches/${coach.coachId}`).set(coach.auth).expect(204);
    expect((await ctx.prisma.coaches.findUniqueOrThrow({ where: { id: coach.coachId } })).academy_id).toBeNull();
    expectProblem(await ctx.http().delete(`/v1/academies/${a.id}/coaches/${coach.coachId}`).set(admin.auth), 404, 'NOT_FOUND');
  });

  it('an invite sent before sign-up shows once the coach exists; admin can remove a member', async () => {
    const { admin, academy: a } = await academy();
    const phone = `9${String(Date.now()).slice(-9)}`;
    await ctx.http().post(`/v1/academies/${a.id}/invites`).set(admin.auth).send({ phone }).expect(201);
    const newcomer = await login(ctx, phone);
    const created = await ctx.http().post('/v1/coach/profile').set(newcomer.auth).send({ displayName: 'Late Joiner' }).expect(201);
    const inv = (await ctx.http().get('/v1/coach/academy-invites').set(newcomer.auth).expect(200)).body;
    expect(inv).toHaveLength(1);
    await ctx.http().post(`/v1/coach/academy-invites/${inv[0].id}/accept`).set(newcomer.auth).expect(204);
    await ctx.http().delete(`/v1/academies/${a.id}/coaches/${created.body.id}`).set(admin.auth).expect(204);
    expect((await ctx.prisma.coaches.findUniqueOrThrow({ where: { id: created.body.id } })).academy_id).toBeNull();
  });

  it('academy earnings and payouts to the academy account', async () => {
    const { admin, academy: a } = await academy();
    await ctx.http().patch(`/v1/academies/${a.id}`).set(admin.auth).send({ payoutToAcademy: true }).expect(200);
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { academy_id: a.id, police_verified: true, first_verified_at: new Date(Date.now() - 120 * 86_400_000), payout_verified: true, payout_ref: `fa_mock_${newId()}` } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40 })).expect(201)).body;
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    const e = (await ctx.http().post('/v1/enrolments').set(s.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: me.body.players[0].id, plan: 'MONTHLY' }).expect(201)).body;
    const o = (await ctx.http().post('/v1/payments/orders').set(s.auth).set('Idempotency-Key', key()).send({ enrolmentId: e.id }).expect(201)).body;
    await ctx.http().post(`/v1/_dev/payments/${o.paymentId}/succeed`).expect(200);
    const ym = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7);
    const er = await ctx.http().get(`/v1/academies/${a.id}/earnings?month=${ym}`).set(admin.auth).expect(200);
    expect(er.body).toMatchObject({ month: ym, grossPaise: 250000, commissionPaise: 25000, gstOnCommissionPaise: 4500, refundsPaise: 0, netPaise: 220500 });
    expect(er.body.coaches).toEqual([expect.objectContaining({ coachId: coach.coachId, grossPaise: 250000 })]);
    expectProblem(await ctx.http().get(`/v1/academies/${a.id}/earnings?month=bad`).set(admin.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get(`/v1/academies/${a.id}/earnings?month=${ym}`).set(coach.auth), 403, 'FORBIDDEN');
    // the weekly payout goes to the academy, not the coach
    ctx.clock.freeze(new Date(Date.now() + 10 * 86_400_000));
    try {
      expect(await ctx.app.get(PayoutsService).build({ coachId: coach.coachId })).toBe(1);
      const p = await ctx.prisma.payouts.findFirstOrThrow({ where: { academy_id: a.id } });
      expect(p).toMatchObject({ coach_id: null, net_paise: 220500 });
      const list = await ctx.http().get('/v1/admin/payouts?limit=50').set((await (await import('./support/app')).makeAdmin(ctx)).auth).expect(200);
      expect(list.body.items.find((x: any) => x.id === p.id).payeeName).toBe('Smash Academy');
    } finally { ctx.clock.unfreeze(); }
  });
  it('owner console lists (CC-10): venues, batches, students, pending invites; owner only; batches paged', async () => {
    const { admin, academy: a } = await academy();
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { academy_id: a.id, police_verified: true } });
    const v = (await ctx.http().post('/v1/venues').set(admin.auth).send({ name: 'Academy Hall', address: '1 Court Rd', cityId: a.city.id, lat: 9.97, lng: 76.28, sports: [{ sportCode: 'VOLLEYBALL', venueType: 'INDOOR' }], academyId: a.id }).expect(201)).body;
    const b1 = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(v.id, { minAge: 8, maxAge: 40 })).expect(201)).body;
    await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(v.id, { title: 'Second', minAge: 8, maxAge: 40 })).expect(201);
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    await ctx.http().post('/v1/enrolments').set(s.auth).set('Idempotency-Key', key()).send({ batchId: b1.id, playerId: me.body.players[0].id, plan: 'MONTHLY' }).expect(201);
    await ctx.prisma.enrolments.updateMany({ where: { batch_id: b1.id }, data: { status: 'ACTIVE' } });
    await ctx.http().post(`/v1/academies/${a.id}/invites`).set(admin.auth).send({ phone: '9811122233' }).expect(201);

    const vs = await ctx.http().get(`/v1/academies/${a.id}/venues`).set(admin.auth).expect(200);
    expect(vs.body.map((x: any) => x.id)).toEqual([v.id]);
    const bs = await ctx.http().get(`/v1/academies/${a.id}/batches?limit=1`).set(admin.auth).expect(200);
    expect(bs.body.items).toHaveLength(1); expect(bs.body.nextCursor).toEqual(expect.any(String));
    const bs2 = await ctx.http().get(`/v1/academies/${a.id}/batches?limit=1&cursor=${bs.body.nextCursor}`).set(admin.auth).expect(200);
    expect(bs2.body.items[0].id).not.toBe(bs.body.items[0].id); expect(bs2.body.nextCursor).toBeNull();
    const st = await ctx.http().get(`/v1/academies/${a.id}/students`).set(admin.auth).expect(200);
    expect(st.body.items).toEqual([expect.objectContaining({ batchId: b1.id, coachId: coach.coachId, enrolmentStatus: 'ACTIVE', sportCode: 'VOLLEYBALL' })]);
    expect(st.body.items[0].player.id).toBe(me.body.players[0].id);
    const iv = await ctx.http().get(`/v1/academies/${a.id}/invites`).set(admin.auth).expect(200);
    expect(iv.body).toEqual([expect.objectContaining({ status: 'PENDING', phone: '+919811122233' })]);
    for (const path of ['venues', 'batches', 'students', 'invites']) {
      expectProblem(await ctx.http().get(`/v1/academies/${a.id}/${path}`).set(coach.auth), 403, 'FORBIDDEN');
      expectProblem(await ctx.http().get(`/v1/academies/${a.id}/${path}`).set((await login(ctx)).auth), 404, 'NOT_FOUND');
    }
  });
});

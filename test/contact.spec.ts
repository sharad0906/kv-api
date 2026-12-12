import { createTestApp, login, makeAdmin, makeChild, makeParent, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('selector contact requests (P2-C) and PlayerCard.userId', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name = 'Asha') {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Rao', dob: '1996-02-02', gender: 'FEMALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  async function selector() {
    const sel = await login(ctx); const admin = await makeAdmin(ctx);
    const ap = await ctx.http().post(`${S}/selector/apply`).set(sel.auth).send({ orgName: 'District Squad' }).expect(201);
    await ctx.http().post(`${S}/admin/selectors/${ap.body.userId}/verify`).set(admin.auth).send({ approve: true }).expect(200);
    return sel;
  }

  it('the contact number is shared only after the player accepts; one request per player', async () => {
    const sel = await selector(); const p = await mk();
    expectProblem(await ctx.http().post(`${S}/selector/contact-requests`).set(p.auth).send({ playerId: p.playerId }), 403, 'FORBIDDEN');
    const r = await ctx.http().post(`${S}/selector/contact-requests`).set(sel.auth).send({ playerId: p.playerId, message: 'Trials next month' }).expect(201);
    expectContract(r, '/selector/contact-requests', 'post'); expect(r.body).toMatchObject({ status: 'PENDING', contactPhone: null, selector: { orgName: 'District Squad' } });
    expectProblem(await ctx.http().post(`${S}/selector/contact-requests`).set(sel.auth).send({ playerId: p.playerId }), 409, 'CONFLICT');
    const inbox = await ctx.http().get(`${S}/me/contact-requests?status=PENDING`).set(p.auth).expect(200);
    expectContract(inbox, '/me/contact-requests', 'get'); expect(inbox.body[0]).toMatchObject({ id: r.body.id, contactPhone: null, message: 'Trials next month' });
    expectProblem(await ctx.http().post(`${S}/contact-requests/${r.body.id}/respond`).set(sel.auth).send({ accept: true }), 404, 'NOT_FOUND');
    const ok = await ctx.http().post(`${S}/contact-requests/${r.body.id}/respond`).set(p.auth).send({ accept: true }).expect(200);
    expectContract(ok, '/contact-requests/{id}/respond', 'post'); expect(ok.body.status).toBe('ACCEPTED');
    expectProblem(await ctx.http().post(`${S}/contact-requests/${r.body.id}/respond`).set(p.auth).send({ accept: false }), 409, 'CONFLICT');
    const mine = await ctx.http().get(`${S}/selector/contact-requests`).set(sel.auth).expect(200);
    expectContract(mine, '/selector/contact-requests', 'get'); expect(mine.body[0].contactPhone).toBe(`+91${p.phone}`);
    // declined can be re-requested
    const q = await mk('Bina'); const r2 = await ctx.http().post(`${S}/selector/contact-requests`).set(sel.auth).send({ playerId: q.playerId }).expect(201);
    await ctx.http().post(`${S}/contact-requests/${r2.body.id}/respond`).set(q.auth).send({ accept: false }).expect(200);
    expect((await ctx.http().get(`${S}/selector/contact-requests`).set(sel.auth)).body.find((x: any) => x.id === r2.body.id).contactPhone).toBeNull();
    await ctx.http().post(`${S}/selector/contact-requests`).set(sel.auth).send({ playerId: q.playerId }).expect(201);
  });

  it('a minor needs public consent to be found and the parent (with consent) to accept', async () => {
    const sel = await selector(); const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    expectProblem(await ctx.http().post(`${S}/selector/contact-requests`).set(sel.auth).send({ playerId: kid.id }), 404, 'NOT_FOUND');
    await ctx.http().post(`${S}/players/${kid.id}/consents`).set(parent.auth).send({ textVersion: '2026-12-01', consents: [{ type: 'LEADERBOARD_PUBLIC', granted: true }] }).expect(201);
    const r = await ctx.http().post(`${S}/selector/contact-requests`).set(sel.auth).send({ playerId: kid.id }).expect(201);
    expect(r.body.player).toMatchObject({ isMinor: true });
    const inbox = await ctx.http().get(`${S}/me/contact-requests`).set(parent.auth).expect(200); expect(inbox.body.map((x: any) => x.id)).toContain(r.body.id);
    // parent withdraws the processing consent: acceptance is refused
    await ctx.http().post(`${S}/players/${kid.id}/consents`).set(parent.auth).send({ textVersion: '2026-12-02', consents: [{ type: 'DATA_PROCESSING', granted: false }] }).expect(201);
    expectProblem(await ctx.http().post(`${S}/contact-requests/${r.body.id}/respond`).set(parent.auth).send({ accept: true }), 422, 'CONSENT_REQUIRED');
    const dec = await ctx.http().post(`${S}/contact-requests/${r.body.id}/respond`).set(parent.auth).send({ accept: false }).expect(200);
    expect(dec.body.status).toBe('DECLINED');
  });

  it('PlayerCard.userId is set for adults only', async () => {
    const a = await mk('Cara'); const b = await mk('Dina');
    const r = await ctx.http().get(`${S}/match-players/search?q=${b.phone}`).set(a.auth).expect(200);
    expectContract(r, '/match-players/search', 'get'); expect(r.body[0].userId).toBe(b.userId);
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    expect((await ctx.http().get(`${S}/match-players/search?q=${kid.id}`).set(a.auth).expect(200)).body[0].userId).toBeNull();
  });
});

describe('users lookup for scorer picking', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  it('returns a minimal card, never the caller, 404 when unknown', async () => {
    const a = await login(ctx); const b = await login(ctx);
    await ctx.prisma.users.update({ where: { phone_e164: `+91${b.phone}` }, data: { name: 'Suresh Kumar Nair' } });
    const r = await ctx.http().get(`/v1/users/lookup?phone=${b.phone}`).set(a.auth).expect(200);
    expectContract(r, '/users/lookup', 'get');
    expect(r.body).toEqual({ userId: expect.any(String), displayName: 'Suresh K.', initials: 'SK' });
    expectProblem(await ctx.http().get(`/v1/users/lookup?phone=${a.phone}`).set(a.auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get('/v1/users/lookup?phone=9111111111').set(a.auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get('/v1/users/lookup?phone=123').set(a.auth), 400, 'VALIDATION_FAILED');
  });
});

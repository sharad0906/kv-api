import { createTestApp, login, makeChild, makeParent, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('Match visibility, minor cap, follow a player (CC-25, D-96)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name: string, dob = '1995-04-04') {
    const s = await login(ctx);
    await ctx.http().patch(`${S}/me`).set(s.auth).send({ name }).expect(200);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Vee', dob, gender: 'MALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  async function liveMatch(a: any, b: any, extra: any = {}) {
    const m = (await ctx.http().post(`${S}/matches`).set(a.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, players: [{ playerId: b.playerId }], ...extra }).expect(201)).body;
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(b.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(a.auth).expect(200);
    return m;
  }
  const code = (u: any, id: string, path = '') => ctx.http().get(`${S}/matches/${id}${path}`).set(u.auth).then((r) => r.status);

  it('defaults to FOLLOWERS; followers of a player see it, strangers do not; creator can change it', async () => {
    const [a, b, fan, stranger] = [await mk('Va'), await mk('Vb'), await mk('Vf'), await mk('Vs')];
    const m = await liveMatch(a, b);
    expect(m.visibility).toBe('FOLLOWERS');
    expect(await code(stranger, m.id)).toBe(404); expect(await code(stranger, m.id, '/live')).toBe(404); expect(await code(stranger, m.id, '/commentary')).toBe(404);
    const fl = await ctx.http().post(`${S}/users/${a.userId}/follow`).set(fan.auth).expect(201);
    expectContract(fl, '/users/{id}/follow', 'post'); expect(fl.body.targetType).toBe('USER');
    for (const p of ['', '/live', '/commentary']) expect(await code(fan, m.id, p)).toBe(200);
    expectProblem(await ctx.http().post(`${S}/users/${fan.userId}/follow`).set(fan.auth), 409, 'CONFLICT');
    expectProblem(await ctx.http().patch(`${S}/matches/${m.id}`).set(b.auth).send({ visibility: 'PUBLIC' }), 403, 'FORBIDDEN');
    const pv = await ctx.http().patch(`${S}/matches/${m.id}`).set(a.auth).send({ visibility: 'PRIVATE' }).expect(200);
    expect(pv.body).toMatchObject({ visibility: 'PRIVATE', effectiveVisibility: 'PRIVATE' });
    expect(await code(fan, m.id)).toBe(404); expect(await code(b, m.id)).toBe(200);
    await ctx.http().patch(`${S}/matches/${m.id}`).set(a.auth).send({ visibility: 'PUBLIC' }).expect(200);
    expect(await code(stranger, m.id)).toBe(200);
    expect((await ctx.http().get(`${S}/follows`).set(fan.auth).expect(200)).body[0]).toMatchObject({ targetType: 'USER', targetId: a.userId });
    await ctx.http().delete(`${S}/users/${a.userId}/follow`).set(fan.auth).expect(204);
  });

  it('/matches/live: PUBLIC same-city matches plus what the viewer may see', async () => {
    const [a, b, other, fan] = [await mk('Wa'), await mk('Wb'), await mk('Wo'), await mk('Wf')];
    const city = (await ctx.http().get(`${S}/cities`).set(a.auth).expect(200)).body[0]?.id;
    for (const u of [a, b, other]) if (city) await ctx.http().patch(`${S}/me`).set(u.auth).send({ cityId: city }).expect(200);
    const pub = await liveMatch(a, b, { visibility: 'PUBLIC' });
    const priv = await liveMatch(a, b, { visibility: 'PRIVATE' });
    const ids = async (u: any) => (await ctx.http().get(`${S}/matches/live?limit=50`).set(u.auth).expect(200)).body.items.map((x: any) => x.id);
    expectContract(await ctx.http().get(`${S}/matches/live`).set(a.auth).expect(200), '/matches/live', 'get');
    const mine = await ids(a); expect(mine).toEqual(expect.arrayContaining([pub.id, priv.id]));
    const o = await ids(other);
    expect(o).not.toContain(priv.id);
    if (city) expect(o).toContain(pub.id); else expect(o).not.toContain(pub.id); // no city, no same-city listing
    expect(await ids(fan)).not.toContain(priv.id);
  });

  it('a minor caps PUBLIC at FOLLOWERS until the parent opts in', async () => {
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    const adult = await mk('Xa'); const stranger = await mk('Xs');
    expect(kid.id).toBeDefined();
    const m = (await ctx.http().post(`${S}/matches`).set(adult.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, visibility: 'PUBLIC', players: [{ playerId: kid.id }] }).expect(201)).body;
    expect(m).toMatchObject({ visibility: 'PUBLIC', effectiveVisibility: 'FOLLOWERS' });
    const before = await ctx.http().get(`${S}/matches/${m.id}`).set(parent.auth).expect(200);
    expect(before.body.me.canOptInPublic).toBe(true);
    expectProblem(await ctx.http().put(`${S}/matches/${m.id}/public-consent`).set(stranger.auth).send({ allow: true }), 404, 'NOT_FOUND');
    const ok = await ctx.http().put(`${S}/matches/${m.id}/public-consent`).set(parent.auth).send({ allow: true }).expect(200);
    expectContract(ok, '/matches/{id}/public-consent', 'put'); expect(ok.body.effectiveVisibility).toBe('PUBLIC');
  });
});

describe('Match context names (CC-26, D-98)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name: string) {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Vee', dob: '1995-04-04', gender: 'MALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  it('a session match carries sessionName; a plain friendly has all three names null', async () => {
    const [c, p] = [await mk('Na'), await mk('Nb')];
    const plain = (await ctx.http().post(`${S}/matches`).set(c.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, players: [{ playerId: p.playerId }] }).expect(201)).body;
    expect(plain).toMatchObject({ competitionName: null, roundName: null, sessionName: null });
    const sid = (await ctx.http().post(`${S}/sessions`).set(c.auth).send({ name: 'Friday Rally', sportCode: 'BADMINTON' }).expect(201)).body.id;
    const q = (await ctx.http().post(`${S}/sessions/${sid}/matches`).set(c.auth).send({ category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, players: [{ userId: p.userId }] }).expect(201)).body;
    expect(q).toMatchObject({ sessionName: 'Friday Rally', competitionName: null, venueName: null, cityName: null }); // CC-29: no venue or city set yet
    await ctx.http().patch(`${S}/sessions/${sid}`).set(c.auth).send({ venue: 'Kadavanthra Indoor' }).expect(200);
    const withVenue = (await ctx.http().get(`${S}/matches/${q.id}`).set(c.auth).expect(200)).body;
    expect(withVenue.venueName).toBe('Kadavanthra Indoor'); expect(withVenue.format).toBe('SINGLE_GAME'); expect(withVenue).toHaveProperty('scheduledAt'); expect(withVenue).toHaveProperty('startedAt');
    const got = await ctx.http().get(`${S}/matches/${q.id}`).set(c.auth).expect(200);
    expectContract(got, '/matches/{id}', 'get'); expect(got.body.sessionName).toBe('Friday Rally');
    const list = await ctx.http().get(`${S}/matches`).set(c.auth).expect(200);
    expect(list.body.items.find((x: any) => x.id === q.id).sessionName).toBe('Friday Rally');
  });
  it('cityName comes from the organiser city; /matches/live cards carry the venue, city, format and start fields (CC-29)', async () => {
    const [c, p] = [await mk('Ma'), await mk('Mb')];
    const city = (await ctx.http().get(`${S}/cities`).set(c.auth).expect(200)).body[0];
    await ctx.http().patch(`${S}/me`).set(c.auth).send({ cityId: city.id }).expect(200);
    const sid = (await ctx.http().post(`${S}/sessions`).set(c.auth).send({ name: 'Live card', sportCode: 'BADMINTON', venue: 'Court 4', visibility: 'PUBLIC' }).expect(201)).body.id;
    const m = (await ctx.http().post(`${S}/sessions/${sid}/matches`).set(c.auth).send({ category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, visibility: 'PUBLIC', players: [{ userId: p.userId }] }).expect(201)).body;
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(p.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(c.auth).expect(200);
    const live = await ctx.http().get(`${S}/matches/live?limit=50`).set(c.auth).expect(200);
    expectContract(live, '/matches/live', 'get');
    const card = live.body.items.find((x: any) => x.id === m.id);
    expect(card).toMatchObject({ venueName: 'Court 4', cityName: city.name, sessionName: 'Live card', competitionName: null, roundName: null, format: 'SINGLE_GAME', pointsPerGame: 11 });
    expect(card.startedAt).toBeTruthy();
  });
});

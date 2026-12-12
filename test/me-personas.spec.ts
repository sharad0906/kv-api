import { createTestApp, login, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('Personas, playedSports, scorerTasks and player-only onboarding (CC-21, D-91, D-161)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  const self = (name: string) => ({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Nair', dob: '1995-04-04', gender: 'MALE' } });
  async function mk(name: string, extra: any = {}) {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ ...self(name), ...extra }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string, me: me.body };
  }
  const get = async (u: { auth: any }) => { const r = await ctx.http().get(`${S}/me`).set(u.auth).expect(200); expectContract(r, '/me', 'get'); return r.body; };

  it('player-only onboarding sets the player persona with no coach or batch; a normal student has neither', async () => {
    const p = await mk('Ravi', { playerOnly: true });
    expect(p.me.personas).toEqual({ student: false, player: true });
    expect(p.me.playedSports).toEqual([]);
    expect(p.me.scorerTasks).toEqual({ count: 0, next: null });
    const s = await mk('Sita');
    expect(s.me.personas).toEqual({ student: false, player: false });
  });

  it('played matches add playedSports (rating after a rated match) and the player persona', async () => {
    const [a, b] = [await mk('Arun'), await mk('Bala')];
    const m = (await ctx.http().post(`${S}/matches`).set(a.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, players: [{ playerId: b.playerId }] }).expect(201)).body;
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(b.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(a.auth).expect(200);
    for (let i = 0; i < 11; i++) await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(a.auth).send({ pointWinnerSide: 1 }).expect(201);
    await ctx.http().post(`${S}/matches/${m.id}/submit`).set(a.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/confirm`).set(b.auth).expect(200);
    const me = await get(a);
    expect(me.personas.player).toBe(true);
    expect(me.playedSports).toEqual([expect.objectContaining({ sportCode: 'BADMINTON', matches: 1 })]);
    expect(typeof me.playedSports[0].rating).toBe('number');
  });

  it('scorerTasks counts nominations and assigned matches; next is the live one', async () => {
    const [a, b, sc] = [await mk('Cy'), await mk('Dee'), await mk('Eli')];
    const m = (await ctx.http().post(`${S}/matches`).set(a.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, players: [{ playerId: b.playerId }], scorerMode: 'USER', scorerUserId: sc.userId }).expect(201)).body;
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(b.auth).send({}).expect(200);
    const t = (await get(sc)).scorerTasks;
    expect(t.count).toBe(1); expect(t.next.id).toBe(m.id);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(sc.auth).expect(200);
    expect((await get(sc)).scorerTasks.next.status).toBe('LIVE');
    expect((await get(a)).scorerTasks.count).toBe(0);
  });
});

describe('Scoring mode QUICK/DETAILED (CC-23, D-93)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name: string) {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Das', dob: '1995-04-04', gender: 'MALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  const create = (u: any, body: any) => ctx.http().post(`${S}/matches`).set(u.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, ...body });

  it('self-scored defaults to QUICK: score only, no commentary; switch to DETAILED mid-match, never back', async () => {
    const [a, b] = [await mk('Qa'), await mk('Qb')];
    const m = (await create(a, { players: [{ playerId: b.playerId }] }).expect(201)).body;
    expectContract(await ctx.http().get(`${S}/matches/${m.id}`).set(a.auth).expect(200), '/matches/{id}', 'get');
    expect(m.scoringMode).toBe('QUICK');
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(b.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(a.auth).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(a.auth).send({ pointWinnerSide: 1 }).expect(201);
    await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(a.auth).send({ pointWinnerSide: 2 }).expect(201);
    const c1 = await ctx.http().get(`${S}/matches/${m.id}/commentary`).set(b.auth).expect(200);
    expect(c1.body.items).toEqual([]);
    expect((await ctx.http().get(`${S}/matches/${m.id}`).set(b.auth).expect(200)).body.gamesWon).toBeDefined();
    const sw = await ctx.http().patch(`${S}/matches/${m.id}`).set(a.auth).send({ scoringMode: 'DETAILED' }).expect(200);
    expect(sw.body.scoringMode).toBe('DETAILED');
    await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(a.auth).send({ pointWinnerSide: 1, result: 'WINNER', lastHitterPlayerId: a.playerId, shotType: 'SMASH' }).expect(201);
    expect((await ctx.http().get(`${S}/matches/${m.id}/commentary`).set(b.auth).expect(200)).body.items.length).toBeGreaterThan(0);
    expectProblem(await ctx.http().patch(`${S}/matches/${m.id}`).set(a.auth).send({ scoringMode: 'QUICK' }), 409, 'CONFLICT');
  });

  it('explicit mode at create; user-scored defaults to DETAILED', async () => {
    const [a, b, sc] = [await mk('Qc'), await mk('Qd'), await mk('Qe')];
    expect((await create(a, { players: [{ playerId: b.playerId }], scorerMode: 'USER', scorerUserId: sc.userId }).expect(201)).body.scoringMode).toBe('DETAILED');
    expect((await create(a, { players: [{ playerId: b.playerId }], scoringMode: 'DETAILED' }).expect(201)).body.scoringMode).toBe('DETAILED');
  });
});

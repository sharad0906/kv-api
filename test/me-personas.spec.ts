import { createTestApp, login, TestCtx } from './support/app';
import { expectContract } from './support/contract';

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

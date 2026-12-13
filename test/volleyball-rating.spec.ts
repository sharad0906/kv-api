import { createTestApp, login, makeAdmin, TestCtx } from './support/app';
import { expectContract } from './support/contract';

describe('Volleyball verification, rating, awards, career, highlights (V-M3) and badminton unchanged', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name = 'Arun') {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Kumar', dob: '1995-04-04', gender: 'MALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  type U = Awaited<ReturnType<typeof mk>>;
  const rally = (u: U, id: string, body: any) => ctx.http().post(`${S}/matches/${id}/rallies`).set(u.auth).send(body).expect(201);

  /** singles, one set to 15: DETAILED script gives A 12 kills (3 with dig credit), 1 block; B 2 kills, 2 attack errors; A wins 15-2 */
  async function vb(a: U, b: U | null, mode: 'DETAILED' | 'QUICK' = 'DETAILED') {
    const players = b ? [{ playerId: b.playerId, sideNo: 2 }] : [{ guestName: 'Gus', sideNo: 2 }];
    const m = (await ctx.http().post(`${S}/matches`).set(a.auth).send({ sportCode: 'VOLLEYBALL', scoringMode: mode, volleyball: { teamSize: 1, setsToWin: 1, pointsPerSet: 15 }, players }).expect(201)).body;
    if (b) await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(b.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(a.auth).expect(200);
    const q = mode === 'QUICK';
    const w1 = (extra: any) => rally(a, m.id, { pointWinnerSide: 1, ...(q ? {} : extra) });
    for (let i = 0; i < 8; i++) await w1({ action: 'KILL', actorSlotNo: 1, ...(i < 3 ? { digSlotNo: 1 } : {}) });
    for (let i = 0; i < 2; i++) await w1({ action: 'ATTACK_ERROR', actorSlotNo: 1 }); // actor is the losing side's slot (side 2)
    await w1({ action: 'BLOCK', actorSlotNo: 1 });
    for (let i = 0; i < 2; i++) await rally(a, m.id, { pointWinnerSide: 2, ...(q ? {} : { action: 'KILL', actorSlotNo: 1 }) });
    for (let i = 0; i < 4; i++) await w1({ action: 'KILL', actorSlotNo: 1 });
    await ctx.http().post(`${S}/matches/${m.id}/submit`).set(a.auth).send({}).expect(200);
    return m.id as string;
  }
  const get = async (u: U, id: string) => (await ctx.http().get(`${S}/matches/${id}`).set(u.auth).expect(200)).body;
  const career = async (u: U, sport: string, pid = u.playerId) => (await ctx.http().get(`${S}/players/${pid}/career?sportCode=${sport}`).set(u.auth).expect(200)).body;

  it('DETAILED: submit writes stats and awards; confirm rates the Elo (+25/-25), career and awards, Highlights for me and followers', async () => {
    const a = await mk('Asha'); const b = await mk('Bala');
    const id = await vb(a, b);
    const sub = await get(a, id);
    expect(sub.status).toBe('SUBMITTED');
    expect(sub.volleyball.awards.map((x: any) => [x.award, x.playerId])).toEqual([['MVP', a.playerId], ['BEST_SMASHER', a.playerId], ['BEST_BLOCKER', a.playerId], ['BEST_DEFENDER', a.playerId]]);
    expect(sub.volleyball.awards[0].stats).toMatchObject({ kills: 12, digs: 3, blocks: 1, attackErrors: 0 });
    expect(sub.playerOfMatch.playerId).toBe(a.playerId);
    const c = await ctx.http().post(`${S}/matches/${id}/confirm`).set(b.auth).expect(200);
    expectContract(c, '/matches/{id}/confirm', 'post');
    expect(c.body).toMatchObject({ status: 'CONFIRMED', rated: true });
    expect(c.body.ratingDeltas.map((r: any) => [r.playerId, r.after])).toEqual(expect.arrayContaining([[a.playerId, 1025], [b.playerId, 975]]));
    const ca = await career(a, 'VOLLEYBALL'); const cb = await career(b, 'VOLLEYBALL');
    expect(ca).toMatchObject({ rating: 1025, ratedMatches: 1, wins: 1, awards: { MVP: 1, BEST_SMASHER: 1, BEST_BLOCKER: 1, BEST_DEFENDER: 1, BEST_LIBERO: 0, BEST_SETTER: 0 }, volleyball: { detailedMatches: 1, kills: 12, digs: 3 } });
    expect(cb).toMatchObject({ rating: 975, losses: 1, awards: { MVP: 0 } });
    expect((await career(a, 'BADMINTON')).ratedMatches).toBe(0); // one rating per sport (D-170)
    expectContract(await ctx.http().get(`${S}/players/${a.playerId}/career?sportCode=VOLLEYBALL`).set(a.auth).expect(200), '/players/{id}/career', 'get');
    const h2h = (await ctx.http().get(`${S}/players/${a.playerId}/h2h?sportCode=VOLLEYBALL&vsPlayerId=${b.playerId}`).set(a.auth)); // vs must be your own player: B cannot be A's
    expect(h2h.status).toBe(403);
    const mine = await ctx.http().get(`${S}/me/highlights`).set(a.auth).expect(200);
    expectContract(mine, '/me/highlights', 'get');
    expect(mine.body.items.filter((i: any) => i.matchId === id).map((i: any) => i.award).sort()).toEqual(['BEST_BLOCKER', 'BEST_DEFENDER', 'BEST_SMASHER', 'MVP']);
    expect(mine.body.items.every((i: any) => i.isMine)).toBe(true);
    expect((await ctx.http().get(`${S}/me/highlights`).set(b.auth).expect(200)).body.items.filter((i: any) => i.matchId === id)).toHaveLength(0);
    await ctx.http().post(`${S}/users/${a.userId}/follow`).set(b.auth).expect(201);
    const fol = (await ctx.http().get(`${S}/me/highlights`).set(b.auth).expect(200)).body.items.filter((i: any) => i.matchId === id);
    expect(fol).toHaveLength(4); expect(fol[0].isMine).toBe(false);
    ctx.clock.unfreeze();
  });

  it('dispute then neutral resolve rates like badminton; the awards stay; QUICK has no awards, only the hint (D-165)', async () => {
    const a = await mk(); const b = await mk();
    const id = await vb(a, b);
    await ctx.http().post(`${S}/matches/${id}/dispute`).set(b.auth).send({ reason: 'wrong score' }).expect(200);
    const admin = await makeAdmin(ctx);
    const r = await ctx.http().post(`${S}/matches/${id}/resolve`).set(admin.auth).send({ action: 'CONFIRM' }).expect(200);
    expect(r.body).toMatchObject({ status: 'CONFIRMED', rated: true }); expect(r.body.volleyball.awards).toHaveLength(4);
    const c = await mk(); const d = await mk();
    const q = await vb(c, d, 'QUICK');
    const sub = await get(c, q);
    expect(sub.volleyball.awards).toEqual([]); expect(sub.volleyball.awardsHint).toBe('Score in Detailed mode to get awards'); expect(sub.playerOfMatch).toBeNull();
    const done = await ctx.http().post(`${S}/matches/${q}/confirm`).set(d.auth).expect(200);
    expect(done.body.rated).toBe(true); // QUICK still rates; it only has no awards
    expect((await career(c, 'VOLLEYBALL')).awards.MVP).toBe(0);
  });

  it('unrated: a side with only guests has no rated player, so a confirmed match stays unrated (D-168)', async () => {
    const a = await mk();
    const id = await vb(a, null);
    await ctx.prisma.matches.update({ where: { id }, data: { status: 'DISPUTED' } }); // a guest cannot confirm or dispute: an admin settles it
    const admin = await makeAdmin(ctx);
    const r = await ctx.http().post(`${S}/matches/${id}/resolve`).set(admin.auth).send({ action: 'CONFIRM' }).expect(200);
    expect(r.body).toMatchObject({ status: 'CONFIRMED', rated: false });
    expect((await career(a, 'VOLLEYBALL')).ratedMatches).toBe(0);
  });

  it('badminton ratings, careers and leaderboards are identical before and after volleyball matches (pinned numbers from the pre-V-M3 code)', async () => {
    const p = await mk('Pia'); const q = await mk('Quin');
    for (let i = 0; i < 5; i++) {
      const m = (await ctx.http().post(`${S}/matches`).set(p.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, players: [{ playerId: q.playerId }] }).expect(201)).body;
      await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(q.auth).send({}).expect(200);
      await ctx.http().post(`${S}/matches/${m.id}/start`).set(p.auth).expect(200);
      for (let k = 0; k < 11; k++) await rally(p, m.id, { pointWinnerSide: 1 });
      await ctx.http().post(`${S}/matches/${m.id}/submit`).set(p.auth).send({}).expect(200);
      await ctx.http().post(`${S}/matches/${m.id}/confirm`).set(q.auth).expect(200);
    }
    const snap = async () => {
      const board = async (u: U) => (await ctx.http().get(`${S}/leaderboards?type=PLAYER&sportCode=BADMINTON&scope=INDIA`).set(u.auth).expect(200)).body.me?.score ?? null;
      const pick = (c: any) => ({ rating: c.rating, ratedMatches: c.ratedMatches, matches: c.matches, wins: c.wins, losses: c.losses, gamesFor: c.gamesFor, pointsFor: c.pointsFor, pointsAgainst: c.pointsAgainst, form: c.form.results });
      return { p: pick(await career(p, 'BADMINTON')), q: pick(await career(q, 'BADMINTON')), bp: await board(p), bq: await board(q), hist: await ctx.prisma.rating_history.count({ where: { sport_code: 'BADMINTON', player_id: { in: [p.playerId, q.playerId] } } }) };
    };
    const before = await snap();
    expect(before.p.ratedMatches).toBe(5); expect(before.bp).toBe(before.p.rating);
    expect([before.p.rating, before.q.rating, before.bp, before.bq]).toEqual(PINNED);
    for (let i = 0; i < 2; i++) { const id = await vb(p, q); await ctx.http().post(`${S}/matches/${id}/confirm`).set(q.auth).expect(200); }
    expect(await snap()).toEqual(before);
    expect((await career(p, 'VOLLEYBALL')).ratedMatches).toBe(2);
  });
});
const PINNED = [1095, 905, 1095, 905]; // P rating, Q rating, P board score, Q board score

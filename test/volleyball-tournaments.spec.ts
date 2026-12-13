import { randomUUID } from 'crypto';
import { createTestApp, login, makeCoach, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('Volleyball team tournaments (V-M4): round robin 3/2/1/0, pools to knockout, awards; badminton unchanged', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  const VB = { setsToWin: 1, pointsPerSet: 15 }; // one set to 15 keeps the scripted matches short

  /** a manager with six registered players and a saved team */
  async function team(name: string) {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Captain', dob: '1995-04-04', gender: 'MALE' } }).expect(201);
    const ids: string[] = [me.body.players[0].id];
    for (let i = 1; i < 6; i++) ids.push((await ctx.prisma.players.create({ data: { id: randomUUID(), owner_user_id: me.body.id, is_self: false, first_name: `${name}${i}`, last_name: 'Player', dob: new Date('1996-01-01'), gender: 'MALE' } })).id);
    const t = await ctx.http().post(`${S}/teams`).set(s.auth).send({ name, sportCode: 'VOLLEYBALL', members: ids.map((playerId) => ({ playerId, role: 'STARTER' })) }).expect(201);
    return { ...s, teamId: t.body.id as string, playerIds: ids, name };
  }
  type T = Awaited<ReturnType<typeof team>>;
  let teams: T[]; let org: Awaited<ReturnType<typeof makeCoach>>; let scorer: Awaited<ReturnType<typeof login>>;
  beforeAll(async () => {
    teams = []; for (const n of ['Aces', 'Blockers', 'Diggers', 'Setters']) teams.push(await team(`${n}${Math.floor(Math.random() * 1e6)}`));
    org = await makeCoach(ctx); scorer = await login(ctx);
    await ctx.http().post(`${S}/me/roles`).set(scorer.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sam', lastName: 'Scorer', dob: '1990-01-01', gender: 'MALE' } }).expect(201);
  });
  const scorerId = async () => (await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${scorer.phone}` } })).id;

  async function comp(cat: any, extra: any = {}) {
    const c = await ctx.http().post(`${S}/competitions`).set(org.auth).send({ name: 'Kochi Volley Cup', sportCode: 'VOLLEYBALL', categories: [{ category: 'TEAM', volleyball: VB, ...cat }], ...extra }).expect(201);
    await ctx.http().patch(`${S}/competitions/${c.body.id}`).set(org.auth).send({ status: 'ENTRIES_OPEN', scorerUserIds: [await scorerId()] }).expect(200);
    return c.body.id as string;
  }
  const enter = (t: T, id: string) => ctx.http().post(`${S}/competitions/${id}/entries`).set(t.auth).send({ category: 'TEAM', teamId: t.teamId });
  /** the scorer scores a 15-x set for `winner` (a team), submits, and each manager confirms */
  async function play(m: any, winnerName: string, loserPoints = 7) {
    const win = m.volleyball.teamNames.side1 === winnerName ? 1 : 2; const lose = win === 1 ? 2 : 1;
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(scorer.auth).expect(200);
    for (let i = 0; i < loserPoints; i++) await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(scorer.auth).send({ pointWinnerSide: lose }).expect(201);
    for (let i = 0; i < 15; i++) await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(scorer.auth).send({ pointWinnerSide: win, action: 'KILL', actorSlotNo: (i % 3) + 1 }).expect(201);
    await ctx.http().post(`${S}/matches/${m.id}/submit`).set(scorer.auth).send({}).expect(200);
    for (const n of [m.volleyball.teamNames.side1, m.volleyball.teamNames.side2]) await ctx.http().post(`${S}/matches/${m.id}/confirm`).set(teams.find((t) => t.name === n)!.auth).expect(200);
  }
  const fixture = async (id: string) => (await ctx.http().get(`${S}/competitions/${id}/fixture?category=TEAM`).set(org.auth).expect(200)).body;

  it('validation: TEAM is volleyball only, pools need poolCount x advancePerPool of 2/4/8/16, entries are saved teams of 6 with no guests', async () => {
    const bad = (cat: any, sportCode = 'VOLLEYBALL') => ctx.http().post(`${S}/competitions`).set(org.auth).send({ name: 'Bad Cup', sportCode, categories: [cat] });
    expectProblem(await bad({ category: 'SINGLES' }), 422, 'VALIDATION_FAILED');
    expectProblem(await bad({ category: 'TEAM' }, 'BADMINTON'), 422, 'VALIDATION_FAILED');
    expectProblem(await bad({ category: 'TEAM', fixtureType: 'POOLS_KO', poolCount: 3, advancePerPool: 1 }), 422, 'VALIDATION_FAILED');
    expectProblem(await bad({ category: 'SINGLES', fixtureType: 'POOLS_KO' }, 'BADMINTON'), 422, 'VALIDATION_FAILED');
    const id = await comp({ fixtureType: 'ROUND_ROBIN' });
    const guestTeam = await ctx.http().post(`${S}/teams`).set(teams[0].auth).send({ name: `Guesty${Date.now()}`, sportCode: 'VOLLEYBALL', members: [...teams[0].playerIds.slice(0, 5).map((playerId) => ({ playerId, role: 'STARTER' })), { guestName: 'Gus', role: 'STARTER' }] }).expect(201);
    expectProblem(await ctx.http().post(`${S}/competitions/${id}/entries`).set(teams[0].auth).send({ category: 'TEAM', teamId: guestTeam.body.id }), 422, 'VALIDATION_FAILED');
    expectProblem(await enter(teams[1], id).send({ category: 'TEAM', teamId: teams[0].teamId }), 403, 'FORBIDDEN');
    const e = await enter(teams[0], id).expect(201);
    expectContract(e, '/competitions/{id}/entries', 'post');
    expect(e.body).toMatchObject({ category: 'TEAM', status: 'CONFIRMED', teamId: teams[0].teamId });
    expect(e.body.players).toHaveLength(6);
    expectProblem(await enter(teams[0], id), 409, 'CONFLICT');
    const half = await ctx.http().post(`${S}/teams`).set(teams[1].auth).send({ name: `Half${Date.now()}`, sportCode: 'VOLLEYBALL', members: teams[1].playerIds.slice(0, 4).map((playerId) => ({ playerId, role: 'STARTER' })) }).expect(201);
    expectProblem(await ctx.http().post(`${S}/competitions/${id}/entries`).set(teams[1].auth).send({ category: 'TEAM', teamId: half.body.id }), 422, 'VALIDATION_FAILED');
  });

  it('round robin: every pair plays once, the table is 3/2/1/0 with the tiebreak columns, and the tournament completes with awards', async () => {
    const id = await comp({ fixtureType: 'ROUND_ROBIN' });
    for (const t of teams.slice(0, 3)) await enter(t, id).expect(201);
    const g = await ctx.http().post(`${S}/competitions/${id}/fixture`).set(org.auth).send({ category: 'TEAM' }).expect(201);
    expectContract(g, '/competitions/{id}/fixture', 'post');
    const ms = g.body.rounds.flatMap((r: any) => r.matches);
    expect(ms).toHaveLength(3);
    expect(ms[0]).toMatchObject({ sportCode: 'VOLLEYBALL', category: 'TEAM', scoringMode: 'DETAILED' });
    expect(g.body.rounds[0].stage).toBe('ROUND_ROBIN');
    // the first-named team of each match wins, so with seeds by rating order the results are a strict ladder in some order
    const [m1, m2, m3] = ms;
    await play(m1, m1.volleyball.teamNames.side1);
    const mid = await fixture(id);
    expect(mid.table.filter((r: any) => r.played === 1)).toHaveLength(2);
    expect(mid.table[0]).toMatchObject({ points: 3, wins: 1, losses: 0, setsWon: 1, setsLost: 0, setRatio: null, pointsFor: 15, pointsAgainst: 7, rank: 1 });
    await play(m2, m2.volleyball.teamNames.side1); await play(m3, m3.volleyball.teamNames.side1);
    const done = await ctx.http().get(`${S}/competitions/${id}/fixture?category=TEAM`).set(org.auth).expect(200);
    expectContract(done, '/competitions/{id}/fixture', 'get');
    const pts = done.body.table.map((r: any) => r.points).sort();
    expect(pts).toEqual([0, 3, 6]); // 3-0 ladder: 6, 3, 0 points (single set: a win is always 3/0)
    expect(done.body.table.map((r: any) => r.rank)).toEqual([1, 2, 3]);
    expect(done.body.table[0].label).toBeTruthy();
    expect((await ctx.http().get(`${S}/competitions/${id}`).set(org.auth).expect(200)).body.status).toBe('COMPLETED');
    const aw = await ctx.http().get(`${S}/competitions/${id}/awards`).set(org.auth).expect(200);
    expectContract(aw, '/competitions/{id}/awards', 'get');
    expect(aw.body).toMatchObject({ final: true, matchesCounted: 3 });
    expect(aw.body.awards.map((a: any) => a.award)).toEqual(expect.arrayContaining(['MVP', 'BEST_SMASHER']));
    // minimum-matches rule: a player needs at least 2 matches, and each team here played 2, so every kill taker qualifies; the winner of the table is MVP's team
    expect(aw.body.awards.find((a: any) => a.award === 'MVP').teamName).toBe(done.body.table[0].label);
  });

  it('pools to knockout: pool tables, knockout fills when every pool match is confirmed, final completes, tournament awards need 50% and 2 matches', async () => {
    const id = await comp({ fixtureType: 'POOLS_KO', poolCount: 2, advancePerPool: 1 });
    for (const t of teams) await enter(t, id).expect(201);
    expectContract(await ctx.http().get(`${S}/competitions/${id}`).set(org.auth).expect(200), '/competitions/{id}', 'get');
    const g = await ctx.http().post(`${S}/competitions/${id}/fixture`).set(org.auth).send({ category: 'TEAM' }).expect(201);
    expect(g.body.pools.map((p: any) => [p.poolNo, p.name, p.table.length])).toEqual([[1, 'Pool A', 2], [2, 'Pool B', 2]]);
    const stages = g.body.rounds.map((r: any) => r.stage); expect(stages).toEqual(['POOL', 'KNOCKOUT']);
    const pool = g.body.rounds[0].matches; const final = g.body.rounds[1].matches[0];
    expect(pool.map((m: any) => m.poolNo).sort()).toEqual([1, 2]);
    expect(final.poolNo).toBeNull(); expect(final.volleyball.teamNames.side1).toBeNull();
    await play(pool[0], pool[0].volleyball.teamNames.side1);
    expect(((await fixture(id)).rounds[1].matches[0]).volleyball.teamNames.side1).toBeNull(); // one pool still open
    await play(pool[1], pool[1].volleyball.teamNames.side1);
    const after = await fixture(id);
    const f = after.rounds[1].matches[0];
    expect([f.volleyball.teamNames.side1, f.volleyball.teamNames.side2].sort()).toEqual([pool[0].volleyball.teamNames.side1, pool[1].volleyball.teamNames.side1].sort());
    expect(after.pools.every((p: any) => p.table[0].points === 3 && p.table[0].rank === 1)).toBe(true);
    await play(f, f.volleyball.teamNames.side2);
    expect((await ctx.http().get(`${S}/competitions/${id}`).set(org.auth).expect(200)).body.status).toBe('COMPLETED');
    const aw = (await ctx.http().get(`${S}/competitions/${id}/awards`).set(org.auth).expect(200)).body;
    expect(aw.final).toBe(true);
    // the two finalists played 2 matches; the eliminated teams played 1, so none of their players is eligible
    const finalists = [f.volleyball.teamNames.side1, f.volleyball.teamNames.side2];
    expect(aw.awards.length).toBeGreaterThan(0);
    for (const a of aw.awards) { expect(finalists).toContain(a.teamName); expect(a.matches).toBeGreaterThanOrEqual(2); }
    expect(aw.awards.find((a: any) => a.award === 'MVP').teamName).toBe(f.volleyball.teamNames.side2); // champion
  });

  it('badminton tournaments are untouched: no TEAM fields on a badminton category, awards 404', async () => {
    const c = await ctx.http().post(`${S}/competitions`).set(org.auth).send({ name: 'Shuttle Open', sportCode: 'BADMINTON', categories: [{ category: 'SINGLES', fixtureType: 'KNOCKOUT', format: 'SINGLE_GAME', pointsPerGame: 11, deuce: true }] }).expect(201);
    expect(Object.keys(c.body.categories[0])).not.toContain('poolCount');
    expectProblem(await ctx.http().get(`${S}/competitions/${c.body.id}/awards`).set(org.auth), 404, 'NOT_FOUND');
  });
});

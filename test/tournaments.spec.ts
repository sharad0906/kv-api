import { createTestApp, login, makeAdmin, makeChild, makeParent, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('Phase 2 tournaments (P2-B) and selector (P2-C)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(gender = 'MALE', name = 'Arun') {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Kumar', dob: '1995-04-04', gender } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  type U = Awaited<ReturnType<typeof mk>>;
  const cat = (category: string, fixtureType = 'KNOCKOUT') => ({ category, fixtureType, format: 'SINGLE_GAME', pointsPerGame: 11, deuce: true });
  async function comp(org: any, categories: any[], extra: any = {}) {
    const c = await ctx.http().post(`${S}/competitions`).set(org.auth).send({ name: 'City Open', sportCode: 'BADMINTON', categories, ...extra }).expect(201);
    await ctx.http().patch(`${S}/competitions/${c.body.id}`).set(org.auth).send({ status: 'ENTRIES_OPEN' }).expect(200);
    return c.body.id as string;
  }
  const enter = (u: U, id: string, body: any) => ctx.http().post(`${S}/competitions/${id}/entries`).set(u.auth).send(body);
  async function play(m: any, users: U[], winnerPlayerId: string, scorer: any) {
    const side = m.slots.find((s: any) => s.playerId === winnerPlayerId).sideNo;
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(scorer.auth).expect(200);
    for (let i = 0; i < 11; i++) await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(scorer.auth).send({ pointWinnerSide: side }).expect(201);
    await ctx.http().post(`${S}/matches/${m.id}/submit`).set(scorer.auth).send({}).expect(200);
    for (const s of [1, 2]) { const pid = m.slots.find((x: any) => x.sideNo === s).playerId; await ctx.http().post(`${S}/matches/${m.id}/confirm`).set(users.find((u) => u.playerId === pid)!.auth).expect(200); }
  }

  it('permissions, entries (singles + doubles pairing), knockout with a bye, scorer assignment, advancing and completion', async () => {
    const plain = await login(ctx);
    expectProblem(await ctx.http().post(`${S}/competitions`).set(plain.auth).send({ name: 'Nope Cup', sportCode: 'BADMINTON', categories: [cat('SINGLES')] }), 403, 'FORBIDDEN');
    const org = await makeParent(ctx); const scorer = await makeParent(ctx);
    const players = [await mk(), await mk(), await mk()];
    const id = await comp(org, [cat('SINGLES'), { ...cat('DOUBLES'), maxEntries: 2 }, cat('MIXED_DOUBLES')]);
    const got = await ctx.http().get(`${S}/competitions/${id}`).set(players[0].auth).expect(200);
    expectContract(got, '/competitions/{id}', 'get'); expect(got.body).toMatchObject({ status: 'ENTRIES_OPEN', funCommentary: false, isOrganiser: false });
    const drafts = await ctx.http().post(`${S}/competitions`).set(org.auth).send({ name: 'Draft Cup', sportCode: 'BADMINTON', categories: [cat('SINGLES')] }).expect(201);
    await ctx.http().get(`${S}/competitions/${drafts.body.id}`).set(players[0].auth).expect(404);
    expectProblem(await enter(players[0], drafts.body.id, { category: 'SINGLES', playerId: players[0].playerId }), 404, 'NOT_FOUND');
    for (const p of players) { const e = await enter(p, id, { category: 'SINGLES', playerId: p.playerId }).expect(201); expectContract(e, '/competitions/{id}/entries', 'post'); expect(e.body.status).toBe('CONFIRMED'); }
    expectProblem(await enter(players[0], id, { category: 'SINGLES', playerId: players[0].playerId }), 409, 'CONFLICT');
    expectProblem(await enter(players[0], id, { category: 'SINGLES', playerId: players[1].playerId }), 404, 'NOT_FOUND');
    // doubles pairing: partner must accept; mixed needs one man and one woman; a minor partner needs the parent
    const [d1, d2, d3] = [await mk(), await mk(), await mk()];
    const pend = await enter(d1, id, { category: 'DOUBLES', playerId: d1.playerId, partnerPlayerId: d2.playerId }).expect(201);
    expect(pend.body.status).toBe('PENDING_PARTNER');
    expectProblem(await ctx.http().post(`${S}/competitions/${id}/entries/${pend.body.id}/accept`).set(d3.auth), 404, 'NOT_FOUND');
    const acc = await ctx.http().post(`${S}/competitions/${id}/entries/${pend.body.id}/accept`).set(d2.auth).expect(200);
    expectContract(acc, '/competitions/{id}/entries/{entryId}/accept', 'post'); expect(acc.body.status).toBe('CONFIRMED'); expect(acc.body.players).toHaveLength(2);
    expectProblem(await enter(d3, id, { category: 'DOUBLES', playerId: d3.playerId }), 400, 'VALIDATION_FAILED');
    expectProblem(await enter(d3, id, { category: 'MIXED_DOUBLES', playerId: d3.playerId, partnerPlayerId: (await mk('MALE')).playerId }), 422, 'VALIDATION_FAILED');
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    const kp = await enter(d3, id, { category: 'DOUBLES', playerId: d3.playerId, partnerPlayerId: kid.id }).expect(201);
    expect(kp.body.status).toBe('PENDING_PARENT');
    expectProblem(await enter(await mk(), id, { category: 'DOUBLES', playerId: (await mk()).playerId, partnerPlayerId: d1.playerId }), 404, 'NOT_FOUND');
    await ctx.http().delete(`${S}/competitions/${id}/entries?entryId=${kp.body.id}`).set(d3.auth).expect(204);
    const list = await ctx.http().get(`${S}/competitions/${id}/entries?category=SINGLES`).set(org.auth).expect(200); expect(list.body).toHaveLength(3);
    // fixture: organiser only, scorers assigned
    await ctx.http().patch(`${S}/competitions/${id}`).set(org.auth).send({ scorerUserIds: [scorer.userId] }).expect(200);
    expectProblem(await ctx.http().post(`${S}/competitions/${id}/fixture`).set(players[0].auth).send({ category: 'SINGLES' }), 403, 'FORBIDDEN');
    const fx = await ctx.http().post(`${S}/competitions/${id}/fixture`).set(org.auth).send({ category: 'SINGLES' }).expect(201);
    expectContract(fx, '/competitions/{id}/fixture', 'post');
    expect(fx.body.rounds.map((r: any) => r.matches.length)).toEqual([1, 1]);
    const [semi, final] = [fx.body.rounds[0].matches[0], fx.body.rounds[1].matches[0]];
    expect(final.slots).toHaveLength(1); expect(final.ready).toBe(false); expect(semi.ready).toBe(true);
    expect(semi.kind).toBe('TOURNAMENT'); expect(semi.funCommentary).toBe(false); expect(semi.scorer).toMatchObject({ mode: 'USER', userId: scorer.userId });
    expect(typeof semi.competitionName).toBe('string'); expect(semi.roundName).toEqual(fx.body.rounds[0].name); expect(final.roundName).toBe(fx.body.rounds[1].name); expect(final.sessionName).toBeNull();
    expectProblem(await ctx.http().post(`${S}/competitions/${id}/fixture`).set(org.auth).send({ category: 'SINGLES' }), 409, 'CONFLICT');
    const late = await mk(); expectProblem(await enter(late, id, { category: 'SINGLES', playerId: late.playerId }), 409, 'CONFLICT'); // entries close once live
    expectProblem(await ctx.http().post(`${S}/matches/${final.id}/start`).set(org.auth), 409, 'PLAYERS_PENDING');
    expectProblem(await ctx.http().patch(`${S}/matches/${semi.id}`).set(org.auth).send({ pointsPerGame: 15 }), 409, 'CONFLICT');
    // play the semi; the winner reaches the final, which gets a scorer
    const winner = semi.slots[0].playerId;
    await play(semi, players, winner, scorer);
    const after = await ctx.http().get(`${S}/competitions/${id}/fixture?category=SINGLES`).set(org.auth).expect(200);
    expectContract(after, '/competitions/{id}/fixture', 'get');
    const f2 = after.body.rounds[1].matches[0];
    expect(f2.slots).toHaveLength(2); expect(f2.ready).toBe(true); expect(f2.scorer.userId).toBe(scorer.userId);
    expect(after.body.rounds[0].matches[0]).toMatchObject({ status: 'CONFIRMED', rated: true });
    await play(f2, players, f2.slots[0].playerId, scorer);
    const done = await ctx.http().get(`${S}/competitions/${id}`).set(org.auth).expect(200);
    expect(done.body.status).toBe('LIVE'); // doubles categories still have no fixture
    expect(done.body.categories.find((k: any) => k.category === 'SINGLES')).toMatchObject({ entriesCount: 3, fixtureGenerated: true });
    const mine = await ctx.http().get(`${S}/competitions?mine=true&sportCode=BADMINTON`).set(players[0].auth).expect(200);
    expectContract(mine, '/competitions', 'get'); expect(mine.body.items.map((c: any) => c.id)).toContain(id);
  });

  it('round robin table, completion and the admin dispute queue', async () => {
    const org = await makeParent(ctx); const ps = [await mk(), await mk(), await mk()];
    const id = await comp(org, [cat('SINGLES', 'ROUND_ROBIN')], { funCommentary: true });
    for (const p of ps) await enter(p, id, { category: 'SINGLES', playerId: p.playerId }).expect(201);
    const fx = await ctx.http().post(`${S}/competitions/${id}/fixture`).set(org.auth).send({ category: 'SINGLES' }).expect(201);
    const all = fx.body.rounds.flatMap((r: any) => r.matches);
    expect(all).toHaveLength(3); expect(all[0].funCommentary).toBe(true); expect(fx.body.table).toHaveLength(3);
    // organiser scores (no scorers set): SELF mode lets the creator score
    const ranks: string[] = [];
    for (const m of all) {
      const win = m.slots[0].playerId; ranks.push(win);
      await ctx.http().post(`${S}/matches/${m.id}/start`).set(org.auth).expect(200);
      for (let i = 0; i < 11; i++) await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(org.auth).send({ pointWinnerSide: 1 }).expect(201);
      await ctx.http().post(`${S}/matches/${m.id}/submit`).set(org.auth).send({}).expect(200);
      if (m === all[0]) { // dispute this one; the non-playing organiser resolves
        const loser = ps.find((p) => p.playerId === m.slots.find((s: any) => s.sideNo === 2).playerId)!;
        await ctx.http().post(`${S}/matches/${m.id}/dispute`).set(loser.auth).send({ reason: 'Score is wrong' }).expect(200);
        const admin = await makeAdmin(ctx);
        const q = await ctx.http().get(`${S}/admin/matches/disputes?limit=50`).set(admin.auth).expect(200);
        expectContract(q, '/admin/matches/disputes', 'get'); expect(q.body.items.map((x: any) => x.id)).toContain(m.id);
        expectProblem(await ctx.http().get(`${S}/admin/matches/disputes`).set(org.auth), 403, 'FORBIDDEN');
        const r = await ctx.http().post(`${S}/matches/${m.id}/resolve`).set(org.auth).send({ action: 'CONFIRM' }).expect(200);
        expect(r.body).toMatchObject({ status: 'CONFIRMED', rated: true });
      } else for (const s of [1, 2]) { const pid = m.slots.find((x: any) => x.sideNo === s).playerId; await ctx.http().post(`${S}/matches/${m.id}/confirm`).set(ps.find((u) => u.playerId === pid)!.auth).expect(200); }
    }
    const end = await ctx.http().get(`${S}/competitions/${id}/fixture?category=SINGLES`).set(org.auth).expect(200);
    expect(end.body.table.reduce((a: number, r: any) => a + r.wins, 0)).toBe(3); expect(end.body.table.every((r: any) => r.played === 2)).toBe(true);
    expect(end.body.table.map((r: any) => r.rank)[0]).toBe(1);
    expect((await ctx.http().get(`${S}/competitions/${id}`).set(org.auth)).body.status).toBe('COMPLETED');
  });

  it('selector: apply, admin verifies, search with filters, shortlists with private notes', async () => {
    const sel = await login(ctx); const admin = await makeAdmin(ctx);
    expectProblem(await ctx.http().get(`${S}/selector/players?sportCode=BADMINTON`).set(sel.auth), 403, 'FORBIDDEN');
    const ap = await ctx.http().post(`${S}/selector/apply`).set(sel.auth).send({ orgName: 'State Academy' }).expect(201);
    expectContract(ap, '/selector/apply', 'post'); expect(ap.body.status).toBe('PENDING');
    expectProblem(await ctx.http().post(`${S}/selector/apply`).set(sel.auth).send({ orgName: 'State Academy' }), 409, 'CONFLICT');
    const pend = await ctx.http().get(`${S}/admin/selectors?status=PENDING`).set(admin.auth).expect(200); expect(pend.body.map((x: any) => x.userId)).toContain(ap.body.userId);
    expectProblem(await ctx.http().post(`${S}/admin/selectors/${ap.body.userId}/verify`).set(sel.auth).send({ approve: true }), 403, 'FORBIDDEN');
    const v = await ctx.http().post(`${S}/admin/selectors/${ap.body.userId}/verify`).set(admin.auth).send({ approve: true }).expect(200); expect(v.body.status).toBe('VERIFIED');
    // two players with one rated match each
    const [a, b] = [await mk('MALE', 'Winner'), await mk('FEMALE', 'Loser')];
    const m = (await ctx.http().post(`${S}/matches`).set(a.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, players: [{ playerId: b.playerId }] }).expect(201)).body;
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(b.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(a.auth).expect(200);
    for (let i = 0; i < 11; i++) await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(a.auth).send({ pointWinnerSide: 1 }).expect(201);
    await ctx.http().post(`${S}/matches/${m.id}/submit`).set(a.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/confirm`).set(b.auth).expect(200);
    const found = await ctx.http().get(`${S}/selector/players?sportCode=BADMINTON&gender=FEMALE&minMatches=1&limit=50`).set(sel.auth).expect(200);
    expectContract(found, '/selector/players', 'get');
    const allFound: any[] = []; let fc: string | null = null; // the shared test DB accumulates rated women across suites: page through
    do { const pg: any = await ctx.http().get(`${S}/selector/players?sportCode=BADMINTON&gender=FEMALE&minMatches=1&limit=50${fc ? `&cursor=${fc}` : ''}`).set(sel.auth).expect(200); allFound.push(...pg.body.items); fc = pg.body.nextCursor; } while (fc);
    const mine = allFound.find((x: any) => x.playerId === b.playerId);
    expect(mine).toMatchObject({ gender: 'FEMALE', rating: 975, matches: 1, winRate: 0, form: ['L'], contactStatus: 'NONE', displayName: 'Loser K.' });
    expect(allFound.find((x: any) => x.playerId === a.playerId)).toBeUndefined();
    const hiIds: string[] = []; let cur: string | null = null; // the test DB accumulates 1-0 winners across suites: page through
    do {
      const pg: any = await ctx.http().get(`${S}/selector/players?sportCode=BADMINTON&minRating=1020&minWinRate=1&limit=50${cur ? `&cursor=${cur}` : ''}`).set(sel.auth).expect(200);
      hiIds.push(...pg.body.items.map((x: any) => x.playerId)); cur = pg.body.nextCursor;
    } while (cur);
    expect(hiIds).toContain(a.playerId); expect(hiIds).not.toContain(b.playerId);
    // shortlists: private notes, owner only
    const l = await ctx.http().post(`${S}/selector/shortlists`).set(sel.auth).send({ name: 'U19 trials', note: 'camp in May' }).expect(201);
    expectContract(l, '/selector/shortlists', 'post');
    const add = await ctx.http().post(`${S}/selector/shortlists/${l.body.id}/players`).set(sel.auth).send({ playerId: a.playerId, note: 'Strong smash' }).expect(201);
    expectContract(add, '/selector/shortlists/{id}/players', 'post'); expect(add.body.note).toBe('Strong smash');
    const lp = await ctx.http().get(`${S}/selector/shortlists/${l.body.id}/players`).set(sel.auth).expect(200); expect(lp.body).toHaveLength(1);
    const ls = await ctx.http().get(`${S}/selector/shortlists`).set(sel.auth).expect(200); expect(ls.body.find((x: any) => x.id === l.body.id).playerCount).toBe(1);
    const other = await login(ctx); await ctx.http().post(`${S}/selector/apply`).set(other.auth).send({ orgName: 'Other' }).expect(201);
    await ctx.http().post(`${S}/admin/selectors/${(await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${other.phone}` } })).id}/verify`).set(admin.auth).send({ approve: true }).expect(200);
    await ctx.http().get(`${S}/selector/shortlists/${l.body.id}/players`).set(other.auth).expect(404);
    const kid = await makeChild(ctx, await makeParent(ctx));
    expectProblem(await ctx.http().post(`${S}/selector/shortlists/${l.body.id}/players`).set(sel.auth).send({ playerId: kid.id }), 404, 'NOT_FOUND'); // minor without public consent
    await ctx.http().patch(`${S}/selector/shortlists/${l.body.id}`).set(sel.auth).send({ name: 'Final list' }).expect(200);
    await ctx.http().delete(`${S}/selector/shortlists/${l.body.id}/players?playerId=${a.playerId}`).set(sel.auth).expect(204);
    await ctx.http().delete(`${S}/selector/shortlists/${l.body.id}`).set(sel.auth).expect(204);
  });
});

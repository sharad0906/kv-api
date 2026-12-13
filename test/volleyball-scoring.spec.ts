import { createTestApp, login, TestCtx } from './support/app';
import { expectProblem } from './support/contract';

describe('Volleyball scoring: engine, chain, timeouts, substitutions, commentary, handover (V-M2)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name = 'Asha') {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Rao', dob: '1996-02-02', gender: 'FEMALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  const g = (side: 1 | 2, n: number, role = 'STARTER', tag = '') => Array.from({ length: n }, (_, i) => ({ sideNo: side, role, guestName: `G${side}${role[0]}${tag}${i}` }));
  /** side 1: organiser + 5 guests (slots 1-6), 2 bench (7, 8), libero (9); side 2: 6 guests (slots 1-6) */
  async function match(o: any, extra: any = {}, sc: 'QUICK' | 'DETAILED' = 'DETAILED') {
    const r = await ctx.http().post(`${S}/matches`).set(o.auth).send({
      sportCode: 'VOLLEYBALL', scoringMode: sc, volleyball: { teamSize: 6, liberoEnabled: true, ...extra },
      players: [...g(1, 5), ...g(1, 2, 'BENCH'), ...g(1, 1, 'LIBERO'), ...g(2, 6)],
    }).expect(201);
    const id = r.body.id as string;
    return { id, start: () => ctx.http().post(`${S}/matches/${id}/start`).set(o.auth).expect(200), r };
  }
  const rally = (o: any, id: string, body: any) => ctx.http().post(`${S}/matches/${id}/rallies`).set(o.auth).send(body);
  const pts = async (o: any, id: string, side: 1 | 2, n: number) => { let r: any; for (let i = 0; i < n; i++) r = await rally(o, id, { pointWinnerSide: side }).expect(201); return r.body; };
  const live = async (o: any, id: string) => (await ctx.http().get(`${S}/matches/${id}/live`).set(o.auth).expect(200)).body;
  const kinds = async (o: any, id: string, locale = 'en') => (await ctx.http().get(`${S}/matches/${id}/commentary?locale=${locale}`).set(o.auth).expect(200)).body;
  const count = (b: any, kind: string) => b.items.filter((i: any) => i.kind === kind).length;

  it('playing positions on teams and per match (D-182)', async () => {
    const o = await mk('Pos');
    const t = await ctx.http().post(`${S}/teams`).set(o.auth).send({ name: 'Setters', sportCode: 'VOLLEYBALL', members: [{ playerId: o.playerId, role: 'STARTER', position: 'SETTER' }, { guestName: 'Lib', role: 'LIBERO' }, { guestName: 'Smash', role: 'STARTER', position: 'OUTSIDE_HITTER' }] }).expect(201);
    expect(t.body.members.map((m: any) => m.position)).toEqual(['SETTER', 'LIBERO', 'OUTSIDE_HITTER']); // a libero defaults to the LIBERO position
    expectProblem(await ctx.http().post(`${S}/teams`).set(o.auth).send({ name: 'Bad', sportCode: 'VOLLEYBALL', members: [{ guestName: 'X', role: 'STARTER', position: 'LIBERO' }] }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`${S}/teams`).set(o.auth).send({ name: 'Bad', sportCode: 'VOLLEYBALL', members: [{ guestName: 'X', role: 'STARTER', position: 'GOALIE' }] }), 400, 'VALIDATION_FAILED');
    const m = await match(o);
    const r = await ctx.http().put(`${S}/matches/${m.id}/positions`).set(o.auth).send({ positions: [{ sideNo: 1, slotNo: 2, position: 'MIDDLE_BLOCKER' }, { sideNo: 2, slotNo: 1, position: 'SETTER' }] }).expect(200);
    expect(r.body.slots.find((s: any) => s.sideNo === 1 && s.slotNo === 2).position).toBe('MIDDLE_BLOCKER');
    expect(r.body.slots.find((s: any) => s.sideNo === 1 && s.role === 'LIBERO').position).toBe('LIBERO');
    expectProblem(await ctx.http().put(`${S}/matches/${m.id}/positions`).set(o.auth).send({ positions: [{ sideNo: 1, slotNo: 2, position: 'LIBERO' }] }), 422, 'VALIDATION_FAILED');
  });

  it('rotation order on side-out, server is position 1, a saved lineup is honoured, QUICK scoring to the set end', async () => {
    const o = await mk('Rot');
    const m = await match(o, { setsToWin: 1 }, 'QUICK');
    await ctx.http().put(`${S}/matches/${m.id}/lineup`).set(o.auth).send({ setNo: 1, side: 1, positions: [{ position: 1, slotNo: 6 }, { position: 2, slotNo: 1 }, { position: 3, slotNo: 2 }, { position: 4, slotNo: 3 }, { position: 5, slotNo: 4 }, { position: 6, slotNo: 5 }] }).expect(200);
    await m.start();
    let l = await live(o, m.id);
    expect(l.volleyball.side1.rotation.map((p: any) => p.slotNo)).toEqual([6, 1, 2, 3, 4, 5]);
    expect(l.serving).toMatchObject({ sideNo: 1 }); expect(l.volleyball.serving.slotNo).toBe(6);
    l = await pts(o, m.id, 1, 2); expect(l.volleyball.side1.rotation[0].slotNo).toBe(6); // holding serve: no rotation
    l = await pts(o, m.id, 2, 1); // side 2 wins the serve back: it rotates, position 1 serves
    expect(l.serving.sideNo).toBe(2); expect(l.volleyball.side2.rotation.map((p: any) => p.slotNo)).toEqual([2, 3, 4, 5, 6, 1]);
    l = await pts(o, m.id, 1, 1); // side 1 back: 6,1,2.. rotates to 1,2,3,4,5,6
    expect(l.volleyball.side1.rotation.map((p: any) => p.slotNo)).toEqual([1, 2, 3, 4, 5, 6]);
    expectProblem(await ctx.http().put(`${S}/matches/${m.id}/lineup`).set(o.auth).send({ setNo: 1, side: 1, positions: [] }), 422, 'VALIDATION_FAILED');
    // QUICK: no rally details, no touches; set ends at 25 (win by 2) and the single-set match is over
    expectProblem(await rally(o, m.id, { pointWinnerSide: 1, action: 'KILL', actorSlotNo: 2 }), 422, 'VALIDATION_FAILED');
    await ctx.http().post(`${S}/matches/${m.id}/touches`).set(o.auth).send({ type: 'DIG', sideNo: 1, slotNo: 2 }).expect(409);
    l = await live(o, m.id); const [a, b] = [l.score.side1, l.score.side2];
    l = await pts(o, m.id, 1, 24 - a); l = await pts(o, m.id, 2, 24 - b + 0);
    expect(l.matchOver).toBe(false); expect(l.score).toEqual({ side1: 24, side2: 24 }); // 24-24: not over
    l = await pts(o, m.id, 1, 1); expect(l.matchOver).toBe(false); // 25-24: win by 2
    l = await pts(o, m.id, 1, 1); expect(l).toMatchObject({ matchOver: true, winnerSide: 1, gamesWon: { side1: 1, side2: 0 } });
    expect(l.games[0]).toMatchObject({ gameNo: 1, side1: 26, side2: 24, winnerSide: 1 });
    expectProblem(await rally(o, m.id, { pointWinnerSide: 1 }), 409, 'CONFLICT');
    const sub = await ctx.http().post(`${S}/matches/${m.id}/submit`).set(o.auth).send({}).expect(200);
    expect(sub.body).toMatchObject({ status: 'SUBMITTED', winnerSide: 1 });
  });

  it('QUICK trigger lines only: comeback, set/match point, set/match won, deciding-set side switch; each fires once', async () => {
    const o = await mk('Trig');
    const m = await match(o, { setsToWin: 2 }, 'QUICK'); await m.start();
    await pts(o, m.id, 2, 5); await pts(o, m.id, 1, 25); // set 1: side 2 led 5-0, side 1 wins 25-5
    let c = await kinds(o, m.id);
    expect(count(c, 'RALLY')).toBe(0); expect(count(c, 'COMEBACK')).toBe(0 + 1); expect(count(c, 'SET_POINT')).toBe(1); expect(count(c, 'SET_END')).toBe(1);
    expect(count(c, 'STREAK')).toBe(7); // side 2: 4 in a row, side 1: 4, 8, 12, 16, 20, 24 in a row
    await pts(o, m.id, 2, 25); // set 2 to side 2
    await pts(o, m.id, 1, 8);
    expect(count(await kinds(o, m.id), 'SIDE_SWITCH')).toBe(1);
    await pts(o, m.id, 1, 7);
    c = await kinds(o, m.id);
    expect(count(c, 'SIDE_SWITCH')).toBe(1); expect(count(c, 'MATCH_POINT')).toBe(1); expect(count(c, 'MATCH_END')).toBe(1); expect(count(c, 'SET_END')).toBe(3);
    const hi = await kinds(o, m.id, 'hi'); expect(hi.items.find((i: any) => i.kind === 'MATCH_END').text).toMatch(/मैच/);
    expect((await live(o, m.id)).matchOver).toBe(true);
  });

  it('DETAILED rally chain: dig -> set -> kill credits assist and dig; undo removes the touch first, then the rally', async () => {
    const o = await mk('Chain');
    const m = await match(o); await m.start();
    const t = (type: string, sideNo: number, slotNo: number) => ctx.http().post(`${S}/matches/${m.id}/touches`).set(o.auth).send({ type, sideNo, slotNo });
    await t('DIG', 1, 2).expect(201); const l1 = (await t('SET', 1, 3).expect(201)).body;
    expect(l1.volleyball.chain.map((c: any) => [c.type, c.slotNo])).toEqual([['DIG', 2], ['SET', 3]]);
    let l = (await rally(o, m.id, { pointWinnerSide: 1, action: 'KILL', actorSlotNo: 4, receptionQuality: 'OK' }).expect(201)).body;
    expect(l.lastRally).toMatchObject({ action: 'KILL', actor: { sideNo: 1, slotNo: 4 }, assist: { sideNo: 1, slotNo: 3 }, dig: { sideNo: 1, slotNo: 2 }, receptionQuality: 'OK', touches: 2 });
    expect(l.volleyball.chain).toEqual([]); expect(l.score).toEqual({ side1: 1, side2: 0 });
    // an explicit shortcut wins over the chain
    l = (await rally(o, m.id, { pointWinnerSide: 1, action: 'KILL', actorSlotNo: 4, assistSlotNo: 5 }).expect(201)).body;
    expect(l.lastRally.assist).toMatchObject({ slotNo: 5 });
    // undo: first the open touch, then the rally
    await t('DIG', 2, 1).expect(201);
    l = (await ctx.http().delete(`${S}/matches/${m.id}/rallies`).set(o.auth).expect(200)).body;
    expect(l.volleyball.chain).toEqual([]); expect(l.rallyCount).toBe(2);
    l = (await ctx.http().delete(`${S}/matches/${m.id}/rallies`).set(o.auth).expect(200)).body;
    expect(l.rallyCount).toBe(1); expect(l.score).toEqual({ side1: 1, side2: 0 });
    // validation: actor must be on court on the right side; errors lose the point for the actor's side
    expectProblem(await rally(o, m.id, { pointWinnerSide: 1, action: 'KILL', actorSlotNo: 9 }), 422, 'VALIDATION_FAILED'); // libero is not on court
    expectProblem(await rally(o, m.id, { pointWinnerSide: 1, action: 'KILL' }), 422, 'VALIDATION_FAILED');
    expectProblem(await rally(o, m.id, { pointWinnerSide: 2, action: 'ACE' }), 422, 'VALIDATION_FAILED'); // side 1 serves
    l = (await rally(o, m.id, { pointWinnerSide: 2, action: 'SERVICE_ERROR' }).expect(201)).body; // server (slot 1, side 1) errs
    expect(l.lastRally.actor).toEqual({ sideNo: 1, slotNo: 1 }); expect(l.serving.sideNo).toBe(2);
    l = (await rally(o, m.id, { pointWinnerSide: 1, action: 'ATTACK_ERROR', actorSlotNo: 3 }).expect(201)).body; // side 2 attacker errs
    expect(l.lastRally.actor).toEqual({ sideNo: 2, slotNo: 3 });
    expect(count(await kinds(o, m.id), 'RALLY')).toBe(3);
  });

  it('long rally (6+ touches) fires once; commentary has English and Hindi lines with names', async () => {
    const o = await mk('Long');
    const m = await match(o); await m.start();
    for (const [ty, sd, sl] of [['RECEPTION', 2, 1], ['SET', 2, 2], ['ATTACK', 2, 3], ['DIG', 1, 2], ['SET', 1, 3], ['DIG', 2, 4]] as const) await ctx.http().post(`${S}/matches/${m.id}/touches`).set(o.auth).send({ type: ty, sideNo: sd, slotNo: sl }).expect(201);
    await rally(o, m.id, { pointWinnerSide: 1, action: 'KILL', actorSlotNo: 4 }).expect(201);
    const en = await kinds(o, m.id); expect(count(en, 'LONG_RALLY')).toBe(1);
    expect(en.items.find((i: any) => i.kind === 'RALLY').text).toMatch(/G1S|Asha/);
    const hi = await kinds(o, m.id, 'hi'); expect(hi.items.find((i: any) => i.kind === 'LONG_RALLY').text).toMatch(/टच/);
    await rally(o, m.id, { pointWinnerSide: 1 }).expect(201); expect(count(await kinds(o, m.id), 'LONG_RALLY')).toBe(1);
  });

  it('timeouts: 2 per team per set, a 3rd is refused in DETAILED and only warned in QUICK; logged with score', async () => {
    const o = await mk('Time');
    const m = await match(o); await m.start();
    await pts(o, m.id, 1, 3);
    const to = (id: string, sideNo = 1) => ctx.http().post(`${S}/matches/${id}/timeouts`).set(o.auth).send({ sideNo });
    await to(m.id).expect(201); const l = (await to(m.id).expect(201)).body;
    expect(l.volleyball.side1.timeouts).toEqual({ used: 2, max: 2, remaining: 0 }); expect(l.volleyball.timeoutLog[0]).toMatchObject({ setNo: 1, sideNo: 1, score: { side1: 3, side2: 0 } });
    const r = await to(m.id).expect(409); expect(r.body.errors[0].message).toBe('TIMEOUT_LIMIT');
    await to(m.id, 2).expect(201); // the other team still has its own
    expect(count(await kinds(o, m.id), 'TIMEOUT')).toBe(3);
    const q = await match(o, {}, 'QUICK'); await q.start();
    await to(q.id).expect(201); await to(q.id).expect(201);
    const w = (await to(q.id).expect(201)).body; expect(w.warnings).toEqual(['TIMEOUT_LIMIT']);
    // a new set resets the count
    await pts(o, m.id, 1, 25); expect((await to(m.id).expect(201)).body.volleyball.side1.timeouts.used).toBe(1);
  });

  it('substitutions: limit, return-to-own-position, libero back-row only / cannot serve / swap is not a sub; QUICK only shows', async () => {
    const o = await mk('Subs');
    const m = await match(o); await m.start();
    const sub = (b: any, id = m.id) => ctx.http().post(`${S}/matches/${id}/substitutions`).set(o.auth).send(b);
    expectProblem(await sub({ sideNo: 1, outSlotNo: 1, inSlotNo: 9 }), 422, 'VALIDATION_FAILED'); // libero cannot serve (position 1, side 1 serves)
    expectProblem(await sub({ sideNo: 1, outSlotNo: 2, inSlotNo: 9 }), 422, 'VALIDATION_FAILED'); // position 2 is front row
    let l = (await sub({ sideNo: 1, outSlotNo: 6, inSlotNo: 9 }).expect(201)).body; // position 6
    expect(l.volleyball.side1.rotation[5].slotNo).toBe(9); expect(l.volleyball.side1.substitutions.used).toBe(0); expect(l.volleyball.side1.liberoOnCourt).toBe(9);
    l = (await sub({ sideNo: 1, outSlotNo: 2, inSlotNo: 7 }).expect(201)).body; expect(l.volleyball.side1.substitutions.used).toBe(1);
    expectProblem(await sub({ sideNo: 1, outSlotNo: 3, inSlotNo: 2 }), 422, 'VALIDATION_FAILED'); // 2 may return only for 7
    expectProblem(await sub({ sideNo: 1, outSlotNo: 1, inSlotNo: 7 }), 422, 'VALIDATION_FAILED'); // 7 is already on court
    l = (await sub({ sideNo: 1, outSlotNo: 7, inSlotNo: 2 }).expect(201)).body; expect(l.volleyball.side1.rotation[1].slotNo).toBe(2);
    expect(count(await kinds(o, m.id), 'SUBSTITUTION')).toBe(2); expect(count(await kinds(o, m.id), 'LIBERO_SWAP')).toBe(1);
    // undoing the rally a substitution followed removes the substitution
    await pts(o, m.id, 1, 1); await sub({ sideNo: 1, outSlotNo: 4, inSlotNo: 8 }).expect(201);
    l = (await ctx.http().delete(`${S}/matches/${m.id}/rallies`).set(o.auth).expect(200)).body;
    expect(l.volleyball.side1.rotation[3].slotNo).toBe(4);
    // the libero cannot reach the front row: side 1 loses the serve, wins it back twice
    await pts(o, m.id, 2, 1); l = await pts(o, m.id, 1, 1); expect(l.volleyball.side1.liberoOnCourt).toBe(9);
    await pts(o, m.id, 2, 1); l = await pts(o, m.id, 1, 1);
    expect(l.volleyball.side1.liberoOnCourt).toBeNull(); expect(l.volleyball.side1.substitutions.used).toBe(2); expect(count(await kinds(o, m.id), 'LIBERO_SWAP')).toBe(2);
    // limit of 6 per set (DETAILED): bench has only 2, so use returns in a fresh match with enough bench
    const q = await match(o, {}, 'QUICK'); await q.start();
    for (const [out, inn] of [[2, 7], [3, 8], [7, 2], [8, 3]]) await sub({ sideNo: 1, outSlotNo: out, inSlotNo: inn }, q.id).expect(201);
    await sub({ sideNo: 1, outSlotNo: 2, inSlotNo: 7 }, q.id).expect(201); // QUICK: the return rule is not enforced
  });

  it('the substitution cap is 6 per set in DETAILED', async () => {
    const o = await mk('Cap');
    const r = await ctx.http().post(`${S}/matches`).set(o.auth).send({ sportCode: 'VOLLEYBALL', scoringMode: 'DETAILED', volleyball: { teamSize: 6 }, players: [...g(1, 5), ...g(1, 4, 'BENCH'), ...g(2, 6)] }).expect(201);
    await ctx.http().post(`${S}/matches/${r.body.id}/start`).set(o.auth).expect(200);
    const sub = (a: number, b: number) => ctx.http().post(`${S}/matches/${r.body.id}/substitutions`).set(o.auth).send({ sideNo: 1, outSlotNo: a, inSlotNo: b });
    for (const [a, b] of [[1, 7], [2, 8], [3, 9], [4, 10]]) await sub(a, b).expect(201);
    await sub(7, 1).expect(201); await sub(8, 2).expect(201); // returns count as substitutions: 6 used
    expectProblem(await sub(9, 3), 422, 'VALIDATION_FAILED'); // the sixth cap hit (also a closed pair)
    expectProblem(await sub(5, 7), 422, 'VALIDATION_FAILED');
  });

  it('scorer handover mid-match keeps the score and the open chain; live feed shows sets and points', async () => {
    const o = await mk('Own'); const n = await mk('Next');
    const m = await match(o); await m.start();
    await pts(o, m.id, 1, 3);
    await ctx.http().post(`${S}/matches/${m.id}/touches`).set(o.auth).send({ type: 'DIG', sideNo: 1, slotNo: 2 }).expect(201);
    await ctx.http().post(`${S}/matches/${m.id}/handover`).set(o.auth).send({ userId: n.userId }).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/scorer/accept`).set(n.auth).expect(200);
    expectProblem(await rally(o, m.id, { pointWinnerSide: 1 }), 403, 'FORBIDDEN');
    const l = (await rally(n, m.id, { pointWinnerSide: 1, action: 'KILL', actorSlotNo: 4 }).expect(201)).body;
    expect(l.lastRally.dig).toMatchObject({ slotNo: 2 }); expect(l.score).toEqual({ side1: 4, side2: 0 });
    const feed = (await ctx.http().get(`${S}/matches/live`).set(o.auth).expect(200)).body;
    const card = feed.items.find((x: any) => x.matchId === m.id || x.id === m.id);
    expect(card).toBeTruthy();
    const lv = await live(o, m.id); expect(lv).toMatchObject({ gameNo: 1, gamesWon: { side1: 0, side2: 0 }, score: { side1: 4, side2: 0 } });
  });
});

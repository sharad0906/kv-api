import { createTestApp, login, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('Volleyball setup, rosters, lineups and sessions (V-M1)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name = 'Asha') {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Rao', dob: '1996-02-02', gender: 'FEMALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  const guests = (side: 1 | 2, n: number, role = 'STARTER') => Array.from({ length: n }, (_, i) => ({ sideNo: side, role, guestName: `G${side}${role[0]}${i}` }));
  const vb = (o: any = {}) => ({ sportCode: 'VOLLEYBALL', ...o, volleyball: { teamSize: 6, ...(o.volleyball ?? {}) } });

  it('GET /sports exposes scoringEnabled (badminton and volleyball only)', async () => {
    const u = await mk();
    const r = await ctx.http().get(`${S}/sports`).set(u.auth).expect(200);
    expectContract(r, '/sports', 'get');
    const by = Object.fromEntries(r.body.map((s: any) => [s.code, s.scoringEnabled]));
    expect(by.BADMINTON).toBe(true); expect(by.VOLLEYBALL).toBe(true); expect(by.FOOTBALL).toBe(false);
    expectProblem(await ctx.http().post(`${S}/matches`).set(u.auth).send({ sportCode: 'FOOTBALL', category: 'SINGLES', players: [{ invitePhone: '9876543210' }] }), 422, 'VALIDATION_FAILED');
  });

  it('creates a 6-a-side indoor match with guests, bench and libero; rejects bad rosters', async () => {
    const o = await mk('Olga');
    const body = vb({ volleyball: { liberoEnabled: true }, teamNames: { side1: 'Kochi Kings' }, players: [...guests(1, 5), ...guests(2, 6), ...guests(1, 2, 'BENCH'), ...guests(2, 1, 'LIBERO')] });
    const r = await ctx.http().post(`${S}/matches`).set(o.auth).send(body).expect(201);
    expectContract(r, '/matches', 'post');
    expect(r.body).toMatchObject({ sportCode: 'VOLLEYBALL', category: 'TEAM', format: 'BEST_OF_3', pointsPerGame: 25, ready: true, volleyball: { teamSize: 6, mode: 'ROTATION', setsToWin: 2, pointsPerSet: 25, decidingSetPoints: 15, liberoEnabled: true, teamNames: { side1: 'Kochi Kings', side2: null }, lineups: [] } });
    expect(r.body.slots).toHaveLength(6 + 2 + 6 + 1);
    expect(r.body.slots.find((s: any) => s.isGuest)).toMatchObject({ status: 'ACCEPTED', role: expect.any(String) });
    expect(r.body.slots.filter((s: any) => s.sideNo === 1 && s.role === 'STARTER')).toHaveLength(6);
    // too few starters, ROTATION with 4, libero without libero mode, 2 liberos, 5 bench
    expectProblem(await ctx.http().post(`${S}/matches`).set(o.auth).send(vb({ players: [...guests(1, 4), ...guests(2, 6)] })), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`${S}/matches`).set(o.auth).send(vb({ volleyball: { teamSize: 4, mode: 'ROTATION' }, players: [...guests(1, 3), ...guests(2, 4)] })), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`${S}/matches`).set(o.auth).send(vb({ players: [...guests(1, 5), ...guests(2, 6), ...guests(1, 1, 'LIBERO')] })), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`${S}/matches`).set(o.auth).send(vb({ volleyball: { liberoEnabled: true }, players: [...guests(1, 5), ...guests(2, 6), ...guests(1, 2, 'LIBERO')] })), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`${S}/matches`).set(o.auth).send(vb({ players: [...guests(1, 5), ...guests(2, 6), ...guests(1, 5, 'BENCH')] })), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`${S}/matches`).set(o.auth).send(vb({ volleyball: { teamSize: 10 }, players: [] })), 400, 'VALIDATION_FAILED');
  });

  it('2-a-side defaults to FIXED, 25 points; 9-a-side works; patch settings while SCHEDULED', async () => {
    const o = await mk('Bea'); const mate = await mk('Mia');
    const r = await ctx.http().post(`${S}/matches`).set(o.auth).send({ sportCode: 'VOLLEYBALL', volleyball: { teamSize: 2, setsToWin: 1 }, players: [{ sideNo: 1, playerId: mate.playerId }, ...guests(2, 2)] }).expect(201);
    expect(r.body.volleyball).toMatchObject({ mode: 'FIXED', pointsPerSet: 25, decidingSetPoints: 25, setsToWin: 1 }); expect(r.body.format).toBe('SINGLE_GAME');
    expect(r.body.ready).toBe(false); // mate has not accepted
    const p = await ctx.http().patch(`${S}/matches/${r.body.id}`).set(o.auth).send({ volleyball: { setsToWin: 3, pointsPerSet: 15 }, teamNames: { side2: 'Sandstorm' } }).expect(200);
    expectContract(p, '/matches/{id}', 'patch');
    expect(p.body).toMatchObject({ format: 'BEST_OF_5', pointsPerGame: 15, volleyball: { setsToWin: 3, pointsPerSet: 15, decidingSetPoints: 15, teamNames: { side2: 'Sandstorm' } } });
    expectProblem(await ctx.http().patch(`${S}/matches/${r.body.id}`).set(o.auth).send({ volleyball: { mode: 'ROTATION' } }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().patch(`${S}/matches/${r.body.id}`).set(o.auth).send({ format: 'BEST_OF_3' }), 422, 'VALIDATION_FAILED');
    const nine = await ctx.http().post(`${S}/matches`).set(o.auth).send({ sportCode: 'VOLLEYBALL', volleyball: { teamSize: 9 }, players: [...guests(1, 8), ...guests(2, 9)] }).expect(201);
    expect(nine.body.volleyball.mode).toBe('FIXED');
    // a guest can be added to an open invited slot; badminton keeps rejecting guests
    await ctx.http().post(`${S}/matches/${r.body.id}/invites`).set(o.auth).send({ sideNo: 1, guestName: 'Walk-in' }).expect(201);
    // start is not available until V-M2
    await ctx.http().post(`${S}/matches/${nine.body.id}/start`).set(o.auth).expect(200); // scoring is live from V-M2
  });

  it('lineups: PUT /matches/{id}/lineup validates positions, roles and access', async () => {
    const o = await mk('Lin'); const stranger = await mk();
    const m = (await ctx.http().post(`${S}/matches`).set(o.auth).send(vb({ players: [...guests(1, 5), ...guests(2, 6), ...guests(1, 1, 'BENCH')] })).expect(201)).body;
    const pos = (slots: number[]) => slots.map((slotNo, i) => ({ position: i + 1, slotNo }));
    const put = (who: any, b: any) => ctx.http().put(`${S}/matches/${m.id}/lineup`).set(who.auth).send(b);
    const ok = await put(o, { setNo: 1, side: 1, positions: pos([1, 2, 3, 4, 5, 6]) }).expect(200);
    expectContract(ok, '/matches/{id}/lineup', 'put');
    expect(ok.body.volleyball.lineups).toEqual([{ setNo: 1, side: 1, positions: [1, 2, 3, 4, 5, 6].map((n) => ({ position: n, slotNo: n })) }]);
    // replace, and set 2 may use the bench player (slot 7)
    await put(o, { setNo: 1, side: 1, positions: pos([6, 5, 4, 3, 2, 1]) }).expect(200);
    const s2 = await put(o, { setNo: 2, side: 1, positions: pos([7, 2, 3, 4, 5, 6]) }).expect(200);
    expect(s2.body.volleyball.lineups).toHaveLength(2);
    expectProblem(await put(o, { setNo: 1, side: 1, positions: pos([7, 2, 3, 4, 5, 6]) }), 422, 'VALIDATION_FAILED'); // bench in set 1
    expectProblem(await put(o, { setNo: 1, side: 1, positions: pos([1, 1, 3, 4, 5, 6]) }), 422, 'VALIDATION_FAILED'); // duplicate player
    expectProblem(await put(o, { setNo: 1, side: 1, positions: pos([1, 2, 3, 4, 5]) }), 422, 'VALIDATION_FAILED');
    expectProblem(await put(o, { setNo: 1, side: 2, positions: pos([1, 2, 3, 4, 5, 7]) }), 422, 'VALIDATION_FAILED'); // slot 7 is not on side 2
    expectProblem(await put(o, { setNo: 4, side: 1, positions: pos([1, 2, 3, 4, 5, 6]) }), 422, 'VALIDATION_FAILED'); // best of 3 has 3 sets
    expectProblem(await put(stranger, { setNo: 1, side: 1, positions: pos([1, 2, 3, 4, 5, 6]) }), 404, 'NOT_FOUND');
    // FIXED mode has no lineups
    const f = (await ctx.http().post(`${S}/matches`).set(o.auth).send({ sportCode: 'VOLLEYBALL', volleyball: { teamSize: 4 }, players: [...guests(1, 3), ...guests(2, 4)] }).expect(201)).body;
    expectProblem(await ctx.http().put(`${S}/matches/${f.id}/lineup`).set(o.auth).send({ setNo: 1, side: 1, positions: pos([1, 2, 3, 4, 5, 6]) }), 409, 'CONFLICT');
  });

  it('sessions queue volleyball team matches, guests allowed, session sport must match', async () => {
    const c = await mk('Cap'); const friend = await mk('Fri');
    const s = (await ctx.http().post(`${S}/sessions`).set(c.auth).send({ name: 'Court day', sportCode: 'VOLLEYBALL' }).expect(201)).body;
    const q = await ctx.http().post(`${S}/sessions/${s.id}/matches`).set(c.auth).send({ sportCode: 'VOLLEYBALL', volleyball: { teamSize: 2 }, players: [{ sideNo: 1, userId: friend.userId }, ...guests(2, 2)] }).expect(201);
    expect(q.body).toMatchObject({ sessionId: s.id, queuePos: 1, sportCode: 'VOLLEYBALL', category: 'TEAM' });
    expect(q.body.slots.filter((x: any) => x.isGuest)).toHaveLength(2);
    const sess = await ctx.http().get(`${S}/sessions/${s.id}`).set(c.auth).expect(200);
    expectContract(sess, '/sessions/{id}', 'get'); expect(sess.body.members.map((m: any) => m.userId)).toContain(friend.userId);
    // badminton in a volleyball session is rejected; badminton queue keeps working elsewhere
    expectProblem(await ctx.http().post(`${S}/sessions/${s.id}/matches`).set(c.auth).send({ category: 'SINGLES', sportCode: 'BADMINTON', players: [{ userId: friend.userId }] }), 400, 'VALIDATION_FAILED');
  });

  it('teams: CRUD, members, guests, search; a match side takes {teamId} or saves its ad-hoc players as a team', async () => {
    const o = await mk('Tia'); const other = await mk('Rob');
    const members = [{ playerId: o.playerId, role: 'STARTER', jerseyNo: 7 }, ...Array.from({ length: 5 }, (_, i) => ({ guestName: `Ace ${i}`, role: 'STARTER' })), { guestName: 'Bench B', role: 'BENCH' }];
    const t = await ctx.http().post(`${S}/teams`).set(o.auth).send({ name: 'Kochi Kings', sportCode: 'VOLLEYBALL', members }).expect(201);
    expectContract(t, '/teams', 'post');
    expect(t.body).toMatchObject({ name: 'Kochi Kings', isMine: true, counts: { starters: 6, bench: 1, libero: 0 } });
    expect(t.body.members[0]).toMatchObject({ playerId: o.playerId, role: 'STARTER', jerseyNo: 7, order: 1 });
    expectProblem(await ctx.http().post(`${S}/teams`).set(o.auth).send({ name: 'Bad', members: [{ guestName: 'a', role: 'LIBERO' }, { guestName: 'b', role: 'LIBERO' }] }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`${S}/teams`).set(o.auth).send({ name: 'Foot', sportCode: 'FOOTBALL', members: [] }), 422, 'VALIDATION_FAILED');
    const mineList = await ctx.http().get(`${S}/teams?mine=true&sportCode=VOLLEYBALL`).set(o.auth).expect(200);
    expectContract(mineList, '/teams', 'get'); expect(mineList.body.items.map((x: any) => x.id)).toContain(t.body.id);
    expect((await ctx.http().get(`${S}/teams?mine=true&sportCode=VOLLEYBALL`).set(other.auth).expect(200)).body.items).toHaveLength(0);
    const found = await ctx.http().get(`${S}/teams?sportCode=VOLLEYBALL&q=kochi k`).set(other.auth).expect(200); // opponents can find it
    expect(found.body.items.map((x: any) => x.id)).toContain(t.body.id); expect(found.body.items[0].isMine).toBe(false);
    expectProblem(await ctx.http().patch(`${S}/teams/${t.body.id}`).set(other.auth).send({ name: 'Mine now' }), 403, 'FORBIDDEN');
    const added = await ctx.http().post(`${S}/teams/${t.body.id}/members`).set(o.auth).send({ guestName: 'Libby', role: 'LIBERO' }).expect(201);
    expect(added.body.counts.libero).toBe(1);
    expectProblem(await ctx.http().post(`${S}/teams/${t.body.id}/members`).set(o.auth).send({ guestName: 'Libby 2', role: 'LIBERO' }), 422, 'VALIDATION_FAILED');
    const libby = added.body.members.find((m: any) => m.displayName === 'Libby');
    const rm = await ctx.http().delete(`${S}/teams/${t.body.id}/members/${libby.id}`).set(o.auth).expect(200);
    expect(rm.body.counts.libero).toBe(0);
    const pa = await ctx.http().patch(`${S}/teams/${t.body.id}`).set(o.auth).send({ name: 'Kochi Kings II' }).expect(200); expect(pa.body.name).toBe('Kochi Kings II');
    // friendly: side 1 saved team (organiser is in it), side 2 ad hoc and saved on the spot
    const r = await ctx.http().post(`${S}/matches`).set(o.auth).send({ sportCode: 'VOLLEYBALL', volleyball: { teamSize: 6 }, sides: [{ sideNo: 1, teamId: t.body.id }, { sideNo: 2, saveAsTeam: { name: 'Rivals' } }], players: guests(2, 6) }).expect(201);
    expectContract(r, '/matches', 'post');
    expect(r.body.volleyball.teamNames).toEqual({ side1: 'Kochi Kings II', side2: 'Rivals' });
    expect(r.body.volleyball.teamIds.side1).toBe(t.body.id); expect(r.body.volleyball.teamIds.side2).not.toBeNull();
    expect(r.body.slots.filter((x: any) => x.sideNo === 1)).toHaveLength(7); // 6 starters + 1 bench
    expect(r.body.ready).toBe(true);
    const mine2 = await ctx.http().get(`${S}/teams?mine=true&sportCode=VOLLEYBALL`).set(o.auth).expect(200);
    expect(mine2.body.items.map((x: any) => x.name)).toContain('Rivals');
    // both sides a team; wrong combos rejected
    const rivals = mine2.body.items.find((x: any) => x.name === 'Rivals');
    await ctx.http().post(`${S}/matches`).set(o.auth).send({ sportCode: 'VOLLEYBALL', volleyball: { teamSize: 6 }, sides: [{ sideNo: 1, teamId: t.body.id }, { sideNo: 2, teamId: rivals.id }], players: [] }).expect(201);
    expectProblem(await ctx.http().post(`${S}/matches`).set(o.auth).send({ sportCode: 'VOLLEYBALL', volleyball: { teamSize: 6 }, sides: [{ sideNo: 1, teamId: t.body.id }, { sideNo: 2, teamId: t.body.id }], players: [] }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`${S}/matches`).set(o.auth).send({ sportCode: 'VOLLEYBALL', volleyball: { teamSize: 6 }, sides: [{ sideNo: 1, teamId: t.body.id }, { sideNo: 2, teamId: rivals.id }], players: guests(2, 1) }), 422, 'VALIDATION_FAILED');
    await ctx.http().delete(`${S}/teams/${rivals.id}`).set(o.auth).expect(204);
    await ctx.http().get(`${S}/teams/${rivals.id}`).set(o.auth).expect(404);
  });
});

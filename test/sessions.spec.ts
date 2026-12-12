import { createTestApp, login, makeAdmin, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('Play sessions, follows, scorer nomination and handover (P2 section 12)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name = 'Asha') {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Rao', dob: '1996-02-02', gender: 'FEMALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  type U = Awaited<ReturnType<typeof mk>>;
  async function member(sid: string, owner: U, u: U) {
    await ctx.http().post(`${S}/sessions/${sid}/members`).set(owner.auth).send({ userId: u.userId }).expect(201);
    await ctx.http().patch(`${S}/sessions/${sid}/members/${u.userId}`).set(u.auth).send({ accept: true }).expect(200);
  }
  const queue = (owner: U, sid: string, body: any) => ctx.http().post(`${S}/sessions/${sid}/matches`).set(owner.auth).send({ category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, ...body });

  it('create, visibility, members accept/decline, queue with scorer rules, reorder, close', async () => {
    const [c, p2, scorer, stranger, other] = [await mk('Cara'), await mk('Dev'), await mk('Sam'), await mk(), await mk()];
    const r = await ctx.http().post(`${S}/sessions`).set(c.auth).send({ name: 'Sunday smash', sportCode: 'BADMINTON', venue: 'Kadavanthra' }).expect(201);
    expectContract(r, '/sessions', 'post'); expect(r.body).toMatchObject({ status: 'OPEN', visibility: 'PRIVATE', members: [], matches: [], me: { isCreator: true } });
    const id = r.body.id;
    expectProblem(await ctx.http().post(`${S}/sessions`).set(c.auth).send({ name: 'x', sportCode: 'VOLLEYBALL' }), 400, 'VALIDATION_FAILED');
    await ctx.http().get(`${S}/sessions/${id}`).set(stranger.auth).expect(404); // private
    expectProblem(await ctx.http().patch(`${S}/sessions/${id}`).set(p2.auth).send({ name: 'Hijack' }), 404, 'NOT_FOUND');
    await ctx.http().post(`${S}/sessions/${id}/members`).set(c.auth).send({ userId: p2.userId }).expect(201);
    const inv = await ctx.http().get(`${S}/sessions/${id}`).set(p2.auth).expect(200); // invited people can see it
    expectContract(inv, '/sessions/{id}', 'get'); expect(inv.body.me).toMatchObject({ memberStatus: 'INVITED', isCreator: false });
    expectProblem(await ctx.http().post(`${S}/sessions/${id}/members`).set(c.auth).send({ userId: p2.userId }), 409, 'CONFLICT');
    expectProblem(await ctx.http().patch(`${S}/sessions/${id}/members/${p2.userId}`).set(c.auth).send({ accept: true }), 404, 'NOT_FOUND'); // only the invitee answers
    await ctx.http().patch(`${S}/sessions/${id}/members/${p2.userId}`).set(p2.auth).send({ accept: true }).expect(200);
    await member(id, c, scorer);
    const mine = await ctx.http().get(`${S}/sessions`).set(scorer.auth).expect(200); expectContract(mine, '/sessions', 'get'); expect(mine.body.map((s: any) => s.id)).toContain(id);
    // queue two matches; the scorer must be an accepted member who is not playing
    expectProblem(await queue(c, id, { players: [{ playerId: p2.playerId }], scorerMode: 'USER', scorerUserId: stranger.userId }), 422, 'VALIDATION_FAILED');
    expectProblem(await queue(c, id, { players: [{ playerId: p2.playerId }], scorerMode: 'USER', scorerUserId: p2.userId }), 422, 'VALIDATION_FAILED'); // plays in it
    expectProblem(await queue(p2, id, { players: [{ playerId: c.playerId }] }), 403, 'FORBIDDEN');
    const m1 = await queue(c, id, { players: [{ playerId: p2.playerId }], scorerMode: 'USER', scorerUserId: scorer.userId }).expect(201);
    expectContract(m1, '/sessions/{id}/matches', 'post'); expect(m1.body).toMatchObject({ sessionId: id, queuePos: 1, kind: 'FRIENDLY', scorer: { userId: scorer.userId } });
    const m2 = await queue(c, id, { players: [{ playerId: p2.playerId }] }).expect(201); expect(m2.body.queuePos).toBe(2);
    expectProblem(await ctx.http().patch(`${S}/matches/${m2.body.id}`).set(c.auth).send({ scorerMode: 'USER', scorerUserId: stranger.userId }), 422, 'VALIDATION_FAILED');
    const re = await ctx.http().patch(`${S}/sessions/${id}/matches`).set(c.auth).send({ matchIds: [m2.body.id, m1.body.id] }).expect(200);
    expectContract(re, '/sessions/{id}/matches', 'patch'); expect(re.body.matches.map((m: any) => m.id)).toEqual([m2.body.id, m1.body.id]);
    expectProblem(await ctx.http().patch(`${S}/sessions/${id}/matches`).set(c.auth).send({ matchIds: [m1.body.id] }), 400, 'VALIDATION_FAILED');
    // remove and leave
    await ctx.http().delete(`${S}/sessions/${id}/members/${scorer.userId}`).set(scorer.auth).expect(200);
    expectProblem(await ctx.http().delete(`${S}/sessions/${id}/members/${p2.userId}`).set(scorer.auth), 404, 'NOT_FOUND');
    // public session: anyone can follow; creator cannot
    expectProblem(await ctx.http().post(`${S}/sessions/${id}/follow`).set(other.auth), 404, 'NOT_FOUND');
    await ctx.http().patch(`${S}/sessions/${id}`).set(c.auth).send({ visibility: 'PUBLIC' }).expect(200);
    expectProblem(await ctx.http().post(`${S}/sessions/${id}/follow`).set(c.auth), 409, 'CONFLICT');
    const f = await ctx.http().post(`${S}/sessions/${id}/follow`).set(other.auth).expect(201);
    expectContract(f, '/sessions/{id}/follow', 'post'); expect(f.body).toMatchObject({ targetType: 'SESSION', targetId: id, name: 'Sunday smash' });
    await ctx.http().post(`${S}/sessions/${id}/follow`).set(other.auth).expect(201); // idempotent
    // follower sees the queued match and may be promoted to scorer (must accept)
    await ctx.http().get(`${S}/matches/${m1.body.id}`).set(other.auth).expect(200);
    const view = await ctx.http().get(`${S}/sessions/${id}`).set(c.auth).expect(200); expect(view.body.followers.map((x: any) => x.userId)).toEqual([other.userId]); expect(view.body.followerCount).toBe(1);
    expectProblem(await ctx.http().post(`${S}/sessions/${id}/members`).set(c.auth).send({ userId: stranger.userId, role: 'SCORER' }), 409, 'CONFLICT'); // not a follower
    await ctx.http().post(`${S}/sessions/${id}/members`).set(c.auth).send({ userId: other.userId, role: 'SCORER' }).expect(201);
    await ctx.http().patch(`${S}/sessions/${id}/members/${other.userId}`).set(other.auth).send({ accept: true }).expect(200);
    const sm = (await ctx.http().get(`${S}/sessions/${id}`).set(c.auth)).body.members.find((m: any) => m.userId === other.userId); expect(sm).toMatchObject({ role: 'SCORER', status: 'ACCEPTED' });
    const asScorer = await ctx.http().put(`${S}/matches/${m2.body.id}/scorer`).set(c.auth).send({ userId: other.userId }).expect(200); expect(asScorer.body.pendingScorer.userId).toBe(other.userId);
    const fl = await ctx.http().get(`${S}/follows`).set(other.auth).expect(200); expectContract(fl, '/follows', 'get'); expect(fl.body[0].targetId).toBe(id);
    await ctx.http().delete(`${S}/sessions/${id}/follow`).set(other.auth).expect(204);
    // close
    const cl = await ctx.http().post(`${S}/sessions/${id}/close`).set(c.auth).expect(200); expect(cl.body.status).toBe('CLOSED');
    expectProblem(await queue(c, id, { players: [{ playerId: p2.playerId }] }), 409, 'CONFLICT');
  });

  it('nominate then accept; handover mid-match continues the score, is audited, and locks out the old scorer', async () => {
    const [c, p2, s1, s2, s3] = [await mk('Cara'), await mk('Dev'), await mk('Sam'), await mk('Tia'), await mk('Uma')];
    const sid = (await ctx.http().post(`${S}/sessions`).set(c.auth).send({ name: 'Handover night', sportCode: 'BADMINTON', visibility: 'PUBLIC' }).expect(201)).body.id;
    for (const u of [s1, s2, p2]) await member(sid, c, u);
    const m = (await queue(c, sid, { players: [{ playerId: p2.playerId }], scorerMode: 'USER', scorerUserId: s1.userId, visibility: 'PUBLIC' }).expect(201)).body;
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(p2.auth).send({}).expect(200);
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/handover`).set(s1.auth).send({ userId: s2.userId }), 409, 'CONFLICT'); // not live yet
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(s1.auth).expect(200);
    for (const w of [1, 1, 2, 1, 2]) await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(s1.auth).send({ pointWinnerSide: w }).expect(201);
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/handover`).set(p2.auth).send({ userId: s2.userId }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/handover`).set(s1.auth).send({ userId: s3.userId }), 422, 'VALIDATION_FAILED'); // not a member
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/handover`).set(s1.auth).send({ userId: p2.userId }), 422, 'VALIDATION_FAILED'); // playing
    const view = (await ctx.http().get(`${S}/matches/${m.id}`).set(s1.auth).expect(200)).body; // the scorer sees who owns each slot
    expect(view.slots.map((x: any) => x.userId).sort()).toEqual([c.userId, p2.userId].sort());
    expect((await ctx.http().get(`${S}/matches/${m.id}`).set(s3.auth).expect(200)).body.slots.every((x: any) => x.userId === null)).toBe(true); // a spectator does not
    const h = await ctx.http().post(`${S}/matches/${m.id}/handover`).set(s1.auth).send({ userId: s2.userId }).expect(200);
    expectContract(h, '/matches/{id}/handover', 'post'); expect(h.body.pendingScorer.userId).toBe(s2.userId); expect(h.body.scorer.userId).toBe(s1.userId);
    // until accepted the old scorer still scores; a decline clears the nomination
    await ctx.http().post(`${S}/matches/${m.id}/scorer/decline`).set(s2.auth).expect(200);
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/scorer/accept`).set(s2.auth), 404, 'NOT_FOUND');
    await ctx.http().post(`${S}/matches/${m.id}/handover`).set(c.auth).send({ userId: s2.userId }).expect(200); // the creator may nominate too
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/scorer/accept`).set(s1.auth), 404, 'NOT_FOUND');
    const before = (await ctx.http().get(`${S}/matches/${m.id}/live`).set(c.auth)).body;
    const me = await ctx.http().get(`${S}/matches/${m.id}`).set(s2.auth).expect(200); expect(me.body.me).toMatchObject({ isPendingScorer: true, needsMyAction: true });
    const acc = await ctx.http().post(`${S}/matches/${m.id}/scorer/accept`).set(s2.auth).expect(200);
    expectContract(acc, '/matches/{id}/scorer/accept', 'post'); expect(acc.body).toMatchObject({ scorer: { userId: s2.userId }, pendingScorer: null });
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(s1.auth).send({ pointWinnerSide: 1 }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().delete(`${S}/matches/${m.id}/rallies`).set(s1.auth), 403, 'FORBIDDEN');
    const next = await ctx.http().post(`${S}/matches/${m.id}/rallies`).set(s2.auth).send({ pointWinnerSide: 1 }).expect(201);
    expect(before.score).toEqual({ side1: 3, side2: 2 }); expect(next.body.score).toEqual({ side1: 4, side2: 2 }); expect(next.body.rallyCount).toBe(6);
    const audit = await ctx.http().get(`${S}/matches/${m.id}/rallies/audit?limit=50`).set(c.auth).expect(200);
    expectContract(audit, '/matches/{id}/rallies/audit', 'get');
    const ho = audit.body.items.filter((x: any) => x.action === 'HANDOVER');
    expect(ho).toHaveLength(1);
    expect(ho[0]).toMatchObject({ rallyId: null, actorId: c.userId, before: { scorerUserId: s1.userId }, after: { scorerUserId: s2.userId, score: { side1: 3, side2: 2, gameNo: 1 } } });
    // nominating before the start (PUT) changes the scorer on accept, without an audit row
    const m2 = (await queue(c, sid, { players: [{ playerId: p2.playerId }] }).expect(201)).body;
    await ctx.http().put(`${S}/matches/${m2.id}/scorer`).set(c.auth).send({ userId: s1.userId }).expect(200);
    expect((await ctx.http().post(`${S}/matches/${m2.id}/scorer/accept`).set(s1.auth).expect(200)).body.scorer.userId).toBe(s1.userId);
    expect((await ctx.http().get(`${S}/matches/${m2.id}/rallies/audit`).set(c.auth)).body.items).toEqual([]);
    await makeAdmin(ctx);
  });

  it('follow a tournament', async () => {
    const org = await mk('Org'); const f = await mk('Fan');
    await ctx.prisma.users.update({ where: { id: org.userId }, data: { kyc_status: 'PASSED' } });
    const c = await ctx.http().post(`${S}/competitions`).set(org.auth).send({ name: 'Follow Cup', sportCode: 'BADMINTON', categories: [{ category: 'SINGLES' }] }).expect(201);
    await ctx.http().post(`${S}/competitions/${c.body.id}/follow`).set(f.auth).expect(404); // draft
    await ctx.http().patch(`${S}/competitions/${c.body.id}`).set(org.auth).send({ status: 'ENTRIES_OPEN' }).expect(200);
    const r = await ctx.http().post(`${S}/competitions/${c.body.id}/follow`).set(f.auth).expect(201);
    expectContract(r, '/competitions/{id}/follow', 'post'); expect(r.body).toMatchObject({ targetType: 'TOURNAMENT', name: 'Follow Cup' });
    expect((await ctx.http().get(`${S}/follows`).set(f.auth)).body.map((x: any) => x.targetId)).toContain(c.body.id);
    await ctx.http().delete(`${S}/competitions/${c.body.id}/follow`).set(f.auth).expect(204);
    expect((await ctx.http().get(`${S}/follows`).set(f.auth)).body).toEqual([]);
  });
});

describe('Session match rules, reopen and clone (CC-28, D-99)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  async function mk(name: string) {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Rao', dob: '1996-02-02', gender: 'FEMALE' } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  const queue = (owner: any, sid: string, body: any) => ctx.http().post(`${S}/sessions/${sid}/matches`).set(owner.auth).send({ category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, ...body });

  it('players must be session members; userId adds someone new in one call; start waits for acceptance', async () => {
    const [c, outsider, newbie] = [await mk('Cc'), await mk('Co'), await mk('Cn')];
    const sid = (await ctx.http().post(`${S}/sessions`).set(c.auth).send({ name: 'Rules night', sportCode: 'BADMINTON' }).expect(201)).body.id;
    expectProblem(await queue(c, sid, { players: [{ playerId: outsider.playerId }] }), 422, 'VALIDATION_FAILED'); // not a member
    expectProblem(await queue(c, sid, { players: [{ invitePhone: '9876543210' }] }), 422, 'VALIDATION_FAILED');
    const m = (await queue(c, sid, { players: [{ userId: newbie.userId }] }).expect(201)).body;
    const sess = (await ctx.http().get(`${S}/sessions/${sid}`).set(c.auth).expect(200)).body;
    expect(sess.members.find((x: any) => x.userId === newbie.userId)).toMatchObject({ status: 'INVITED' }); // invited to the session too
    expect(m.me.canStart).toBe(false);
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/start`).set(c.auth), 409, 'PLAYERS_PENDING');
    // an invited member can be put in a match too
    const other = await mk('Cx');
    await ctx.http().post(`${S}/sessions/${sid}/members`).set(c.auth).send({ userId: other.userId }).expect(201);
    await queue(c, sid, { players: [{ playerId: other.playerId }] }).expect(201);
    // accepting the match accepts the session
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(newbie.auth).send({}).expect(200);
    expect((await ctx.http().get(`${S}/sessions/${sid}`).set(c.auth)).body.members.find((x: any) => x.userId === newbie.userId).status).toBe('ACCEPTED');
    const ready = await ctx.http().get(`${S}/matches/${m.id}`).set(c.auth).expect(200); expect(ready.body.me.canStart).toBe(true);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(c.auth).expect(200);
  });

  it('reopen (creator only, CLOSED only) keeps members; clone re-invites the same group into a new OPEN session', async () => {
    const [c, p1, p2, stranger] = [await mk('Dc'), await mk('Dp'), await mk('Dq'), await mk('Ds')];
    const sid = (await ctx.http().post(`${S}/sessions`).set(c.auth).send({ name: 'Repeat crew', sportCode: 'BADMINTON', venue: 'Court 9', visibility: 'PUBLIC' }).expect(201)).body.id;
    for (const u of [p1, p2]) await ctx.http().post(`${S}/sessions/${sid}/members`).set(c.auth).send({ userId: u.userId }).expect(201);
    await ctx.http().patch(`${S}/sessions/${sid}/members/${p1.userId}`).set(p1.auth).send({ accept: true }).expect(200);
    await ctx.http().patch(`${S}/sessions/${sid}/members/${p2.userId}`).set(p2.auth).send({ accept: false }).expect(200);
    expectProblem(await ctx.http().post(`${S}/sessions/${sid}/reopen`).set(c.auth), 409, 'CONFLICT'); // already open
    await ctx.http().post(`${S}/sessions/${sid}/close`).set(c.auth).expect(200);
    expectProblem(await ctx.http().post(`${S}/sessions/${sid}/reopen`).set(stranger.auth), 403, 'FORBIDDEN');
    const re = await ctx.http().post(`${S}/sessions/${sid}/reopen`).set(c.auth).expect(200);
    expectContract(re, '/sessions/{id}/reopen', 'post'); expect(re.body.status).toBe('OPEN'); expect(re.body.members).toHaveLength(2);
    const cl = await ctx.http().post(`${S}/sessions/${sid}/clone`).set(c.auth).send({}).expect(201);
    expectContract(cl, '/sessions/{id}/clone', 'post');
    expect(cl.body).toMatchObject({ status: 'OPEN', name: 'Repeat crew', venue: 'Court 9', visibility: 'PUBLIC' }); expect(cl.body.id).not.toBe(sid);
    expect(cl.body.members.map((m: any) => [m.userId, m.status])).toEqual([[p1.userId, 'INVITED']]); // the one who declined is left out
    expectProblem(await ctx.http().post(`${S}/sessions/${sid}/clone`).set(p1.auth).send({}), 403, 'FORBIDDEN');
  });
});

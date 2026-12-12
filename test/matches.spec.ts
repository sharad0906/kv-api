import { createTestApp, login, makeAdmin, makeChild, makeParent, TestCtx, testPhone } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { SettleService } from '../src/modules/matches/settle.service';

describe('Phase 2 friendly matches: setup, scoring, undo, commentary, confirm, rating, boards', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const S = '/v1';

  async function mk(gender = 'MALE', name = 'Arun') {
    const s = await login(ctx);
    const me = await ctx.http().post(`${S}/me/roles`).set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: name, lastName: 'Kumar', dob: '1995-04-04', gender } }).expect(201);
    return { ...s, userId: me.body.id as string, playerId: me.body.players[0].id as string };
  }
  type U = Awaited<ReturnType<typeof mk>>;
  const create = (u: U, body: any) => ctx.http().post(`${S}/matches`).set(u.auth).send({ sportCode: 'BADMINTON', category: 'SINGLES', format: 'SINGLE_GAME', pointsPerGame: 11, players: [], ...body });
  const rally = (u: U, id: string, body: any) => ctx.http().post(`${S}/matches/${id}/rallies`).set(u.auth).send(body);
  async function ready(a: U, b: U, extra: any = {}) {
    const m = (await create(a, { players: [{ playerId: b.playerId }], ...extra }).expect(201)).body;
    await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(b.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${m.id}/start`).set(extra.scorerMode === 'USER' ? extra.scorerAuth : a.auth).expect(200);
    return m.id as string;
  }
  async function finish(a: U, b: U, winner: 1 | 2, confirmBy = b) {
    const id = await ready(a, b);
    for (let i = 0; i < 11; i++) await rally(a, id, { pointWinnerSide: winner }).expect(201);
    await ctx.http().post(`${S}/matches/${id}/submit`).set(a.auth).send({}).expect(200);
    const c = await ctx.http().post(`${S}/matches/${id}/confirm`).set(confirmBy.auth).expect(200);
    return { id, body: c.body };
  }

  it('creates a match, invites accept/decline, start needs everyone accepted, contract shapes', async () => {
    const [a, b] = [await mk(), await mk('FEMALE', 'Neha')];
    const res = await create(a, { players: [{ playerId: b.playerId }], court: 'Court 2' }).expect(201);
    expectContract(res, '/matches', 'post');
    expect(res.body).toMatchObject({ status: 'SCHEDULED', kind: 'FRIENDLY', format: 'SINGLE_GAME', pointsPerGame: 11, deuce: true, funCommentary: true, commentaryTone: 'FUN', ready: false });
    expect(res.body.slots.map((s: any) => s.status)).toEqual(['ACCEPTED', 'INVITED']);
    const id = res.body.id;
    expect(res.body.me.canStart).toBe(false); // not ready yet
    expectProblem(await ctx.http().post(`${S}/matches/${id}/start`).set(a.auth), 409, 'PLAYERS_PENDING');
    const mine = await ctx.http().get(`${S}/matches?needsMyAction=true`).set(b.auth).expect(200);
    expectContract(mine, '/matches', 'get'); expect(mine.body.items.map((m: any) => m.id)).toContain(id);
    expectProblem(await ctx.http().post(`${S}/matches/${id}/invites/accept`).set((await mk()).auth).send({}), 404, 'NOT_FOUND');
    const acc = await ctx.http().post(`${S}/matches/${id}/invites/accept`).set(b.auth).send({}).expect(200);
    expectContract(acc, '/matches/{id}/invites/accept', 'post'); expect(acc.body.ready).toBe(true);
    expect(acc.body.me.canStart).toBe(true); // self-scored: the accepting player may start too
    expect((await ctx.http().get(`${S}/matches/${id}`).set(a.auth).expect(200)).body.me).toMatchObject({ canStart: true, canScore: false });
    expect((await ctx.http().get(`${S}/matches/${id}`).set((await mk()).auth)).status).toBe(404);
    expectProblem(await ctx.http().patch(`${S}/matches/${id}`).set(b.auth).send({ deuce: false }), 403, 'FORBIDDEN');
    const p = await ctx.http().patch(`${S}/matches/${id}`).set(a.auth).send({ deuce: false, funCommentary: false, pointsPerGame: 15 }).expect(200);
    expect(p.body).toMatchObject({ deuce: false, pointsPerGame: 15, commentaryTone: 'NEUTRAL' });
    const st = await ctx.http().post(`${S}/matches/${id}/start`).set(a.auth).expect(200);
    expectContract(st, '/matches/{id}/start', 'post'); expect(st.body).toMatchObject({ status: 'LIVE', score: { side1: 0, side2: 0 } });
    expectProblem(await ctx.http().patch(`${S}/matches/${id}`).set(a.auth).send({ deuce: true }), 409, 'CONFLICT');
    // decline path
    const c = await mk();
    const m2 = (await create(a, { players: [{ playerId: c.playerId }] }).expect(201)).body;
    const dec = await ctx.http().post(`${S}/matches/${m2.id}/invites/decline`).set(c.auth).send({}).expect(200);
    expect(dec.body.slots[1].status).toBe('DECLINED');
    const re = await ctx.http().post(`${S}/matches/${m2.id}/invites`).set(a.auth).send({ sideNo: 2, playerId: b.playerId }).expect(201);
    expect(re.body.slots[1]).toMatchObject({ playerId: b.playerId, status: 'INVITED' });
    // validation
    expectProblem(await create(a, { players: [] }), 400, 'VALIDATION_FAILED');
    expectProblem(await create(a, { players: [{ playerId: a.playerId }] }), 400, 'VALIDATION_FAILED');
    expectProblem(await create(a, { sportCode: 'VOLLEYBALL', players: [{ playerId: b.playerId }] }), 422, 'VALIDATION_FAILED');
    expectProblem(await create(a, { scorerMode: 'USER', scorerUserId: b.userId, players: [{ playerId: b.playerId }] }), 422, 'VALIDATION_FAILED');
  });

  it('doubles with an invite link for a non-user, mixed gender check, minors need the parent', async () => {
    const [a, p2, p3] = [await mk('MALE'), await mk('FEMALE', 'Mira'), await mk('MALE', 'Dev')];
    const phone = testPhone();
    const d = await create(a, { category: 'DOUBLES', players: [{ playerId: p2.playerId, sideNo: 1 }, { invitePhone: phone, inviteName: 'Ravi' }, { playerId: p3.playerId }] }).expect(201);
    const link = d.body.slots.find((s: any) => s.invitePhoneMasked);
    expect(link.inviteUrl).toMatch(/^https:\/\/whistleup\.app\/m\//); expect(link.invitePhoneMasked).not.toContain(phone);
    const token = link.inviteUrl.split('/m/')[1];
    const newbie = await login(ctx, phone);
    const prev = await ctx.http().get(`${S}/match-invites/${token}`).set(newbie.auth).expect(200);
    expectContract(prev, '/match-invites/{token}', 'get'); expect(prev.body).toMatchObject({ matchId: d.body.id, category: 'DOUBLES' });
    await ctx.http().post(`${S}/me/roles`).set(newbie.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Ravi', lastName: 'M', dob: '1990-01-01', gender: 'MALE' } }).expect(201);
    const acc = await ctx.http().post(`${S}/matches/${d.body.id}/invites/accept`).set(newbie.auth).send({ token }).expect(200);
    expect(acc.body.slots.filter((s: any) => s.status === 'ACCEPTED')).toHaveLength(2); // creator + the invitee; p2 and p3 still pending
    await ctx.http().get(`${S}/match-invites/${token}`).set(newbie.auth).expect(404); // single use
    // mixed doubles: two men on one side is rejected
    expectProblem(await create(a, { category: 'MIXED_DOUBLES', players: [{ playerId: p3.playerId, sideNo: 1 }, { playerId: p2.playerId }, { playerId: (await mk('MALE')).playerId }] }), 422, 'VALIDATION_FAILED');
    // minor added by someone else needs the parent to approve
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    const m = (await create(a, { players: [{ playerId: kid.id }] }).expect(201)).body;
    expect(m.slots[1]).toMatchObject({ status: 'INVITED', parentApproval: 'PENDING', displayName: 'A.S.' });
    expectProblem(await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(p2.auth).send({}), 404, 'NOT_FOUND');
    const ok = await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(parent.auth).send({ playerId: kid.id }).expect(200);
    expect(ok.body.slots[1]).toMatchObject({ status: 'ACCEPTED', parentApproval: 'APPROVED' }); expect(ok.body.commentaryTone).toBe('KIND');
    // a minor without consent cannot be put in a match by their parent
    const p4 = await makeParent(ctx); const raw = (await ctx.http().post(`${S}/players`).set(p4.auth).send({ firstName: 'Zed', lastName: 'Q', dob: `${new Date().getUTCFullYear() - 11}-03-03`, gender: 'MALE' }).expect(201)).body;
    expectProblem(await create(p4 as any, { myPlayerId: raw.id, players: [{ playerId: a.playerId }] }), 422, 'CONSENT_REQUIRED');
  });

  it('scorer pad: rallies, deuce, multi-undo, derived winner, edit, audit, commentary retraction', async () => {
    const [a, b, outsider, scorer] = [await mk(), await mk('FEMALE', 'Neha'), await mk(), await mk()];
    const id = await ready(a, b, { scorerMode: 'USER', scorerUserId: scorer.userId, scorerAuth: scorer.auth, visibility: 'PUBLIC' });
    expectProblem(await rally(a, id, { pointWinnerSide: 1 }), 403, 'FORBIDDEN'); // a player cannot score when a scorer is assigned
    const first = await rally(scorer, id, { pointWinnerSide: 1 }).expect(201);
    expectContract(first, '/matches/{id}/rallies', 'post');
    expect(first.body).toMatchObject({ score: { side1: 1, side2: 0 }, serving: { sideNo: 1 }, rallyCount: 1, version: expect.any(Number) });
    // derived: side 2's player hits a winner; then side 1 unforced error => side 2 again; service fault by server (side 2 serves) => side 1
    expect((await rally(scorer, id, { lastHitterPlayerId: b.playerId, result: 'WINNER', shotType: 'SMASH', zoneRow: 'BACK', zoneCol: 'LEFT' }).expect(201)).body.score).toEqual({ side1: 1, side2: 1 });
    expect((await rally(scorer, id, { lastHitterPlayerId: a.playerId, result: 'UNFORCED_ERROR' }).expect(201)).body.score).toEqual({ side1: 1, side2: 2 });
    const sf = await rally(scorer, id, { result: 'SERVICE_FAULT' }).expect(201);
    expect(sf.body.score).toEqual({ side1: 2, side2: 2 }); expect(sf.body.lastRally).toMatchObject({ result: 'SERVICE_FAULT', pointWinnerSide: 1, lastHitterPlayerId: b.playerId });
    expectProblem(await rally(scorer, id, { lastHitterPlayerId: a.playerId, result: 'WINNER', pointWinnerSide: 2 }), 400, 'VALIDATION_FAILED');
    expectProblem(await rally(scorer, id, {}), 400, 'VALIDATION_FAILED');
    expectProblem(await rally(scorer, id, { lastHitterPlayerId: outsider.playerId, result: 'WINNER' }), 400, 'VALIDATION_FAILED');
    // run to 10-10 deuce zone (target 11: deuce from 10-10), then 11-10 is not a win
    let r: any;
    for (let i = 0; i < 8; i++) { await rally(scorer, id, { pointWinnerSide: 1 }).expect(201); r = await rally(scorer, id, { pointWinnerSide: 2 }).expect(201); }
    expect(r.body.score).toEqual({ side1: 10, side2: 10 }); expect(r.body.deuce).toBe(true);
    r = await rally(scorer, id, { pointWinnerSide: 1 }).expect(201);
    expect(r.body).toMatchObject({ score: { side1: 11, side2: 10 }, matchOver: false, gamePointSide: 1, matchPointSide: 1 });
    r = await rally(scorer, id, { pointWinnerSide: 1 }).expect(201);
    expect(r.body).toMatchObject({ matchOver: true, winnerSide: 1, gamesWon: { side1: 1, side2: 0 } });
    expectProblem(await rally(scorer, id, { pointWinnerSide: 1 }), 409, 'CONFLICT');
    // multi-undo: 3 points back to 10-10 and not over
    const und = await ctx.http().delete(`${S}/matches/${id}/rallies?count=3`).set(scorer.auth).expect(200);
    expectContract(und, '/matches/{id}/rallies', 'delete');
    expect(und.body).toMatchObject({ score: { side1: 10, side2: 9 }, matchOver: false, rallyCount: 19 });
    expectProblem(await ctx.http().delete(`${S}/matches/${id}/rallies?count=99`).set(scorer.auth), 400, 'VALIDATION_FAILED');
    // edit details but never the winner
    const rid = und.body.lastRally.id;
    await ctx.http().patch(`${S}/matches/${id}/rallies/${rid}`).set(scorer.auth).send({ shotType: 'DROP', zoneRow: 'FRONT', zoneCol: 'RIGHT' }).expect(200);
    expectProblem(await ctx.http().patch(`${S}/matches/${id}/rallies/${rid}`).set(scorer.auth).send({ lastHitterPlayerId: a.playerId, result: 'UNFORCED_ERROR' }), 409, 'CONFLICT');
    // audit: creator or admin only
    expectProblem(await ctx.http().get(`${S}/matches/${id}/rallies/audit`).set(scorer.auth), 403, 'FORBIDDEN');
    const admin = await makeAdmin(ctx);
    const audit = await ctx.http().get(`${S}/matches/${id}/rallies/audit?limit=50`).set(a.auth).expect(200);
    expectContract(audit, '/matches/{id}/rallies/audit', 'get');
    const acts = audit.body.items.map((x: any) => x.action);
    expect(acts.filter((x: string) => x === 'ADD')).toHaveLength(22); expect(acts.filter((x: string) => x === 'UNDO')).toHaveLength(3); expect(acts.filter((x: string) => x === 'EDIT')).toHaveLength(1);
    expect(audit.body.items.find((x: any) => x.action === 'EDIT')).toMatchObject({ before: { shotType: null }, after: { shotType: 'DROP' } });
    await ctx.http().get(`${S}/matches/${id}/rallies/audit`).set(admin.auth).expect(200);
    // commentary: spec example text, moments, retraction, locales
    const feed = await ctx.http().get(`${S}/matches/${id}/commentary?after=0&limit=100`).set(outsider.auth).expect(200);
    expectContract(feed, '/matches/{id}/commentary', 'get');
    expect(feed.body.items[0].text).toMatch(/Side A.* 1-0\.$/);
    expect(feed.body.items.map((x: any) => x.kind)).toEqual(expect.arrayContaining(['RALLY', 'MATCH_POINT']));
    expect(feed.body.items.some((x: any) => /Smash to the back-left corner, clean winner\./.test(x.text) || x.text.includes('Smash to the back-left corner'))).toBe(true);
    expect(feed.body.retractedSeqs.length).toBeGreaterThanOrEqual(3);
    const retracted = new Set(feed.body.retractedSeqs); expect(feed.body.items.every((x: any) => !retracted.has(x.seq))).toBe(true);
    const hi = await ctx.http().get(`${S}/matches/${id}/commentary?locale=hi`).set(outsider.auth).expect(200);
    expect(hi.body.locale).toBe('hi'); expect(hi.body.items[0].text).toMatch(/पॉइंट/);
    const later = await ctx.http().get(`${S}/matches/${id}/commentary?after=${feed.body.latestSeq}`).set(outsider.auth).expect(200);
    expect(later.body.items).toEqual([]);
    // live feed is visible to a signed-in stranger and in /matches/live
    const live = await ctx.http().get(`${S}/matches/${id}/live`).set(outsider.auth).expect(200);
    expectContract(live, '/matches/{id}/live', 'get'); expect(live.body.commentaryLatestSeq).toBe(feed.body.latestSeq);
    const list = await ctx.http().get(`${S}/matches/live?sportCode=BADMINTON&limit=50`).set(outsider.auth).expect(200);
    expectContract(list, '/matches/live', 'get'); expect(list.body.items.map((m: any) => m.id)).toContain(id);
    // a SCHEDULED match is private
    const sch = (await create(a, { players: [{ playerId: b.playerId }] }).expect(201)).body;
    await ctx.http().get(`${S}/matches/${sch.id}/live`).set(outsider.auth).expect(404);
  });

  it('doubles server rotation is exposed and the fun toggle is ignored when a minor plays', async () => {
    const [a, p2, p3, p4] = [await mk(), await mk(), await mk(), await mk()];
    const m = (await create(a, { category: 'DOUBLES', players: [{ playerId: p2.playerId, sideNo: 1 }, { playerId: p3.playerId }, { playerId: p4.playerId }] }).expect(201)).body;
    for (const u of [p2, p3, p4]) await ctx.http().post(`${S}/matches/${m.id}/invites/accept`).set(u.auth).send({}).expect(200);
    const l = await ctx.http().post(`${S}/matches/${m.id}/start`).set(a.auth).expect(200);
    expect(l.body.serving).toMatchObject({ sideNo: 1, serverPlayerId: a.playerId, serveFromRight: true });
    const r1 = await rally(a, m.id, { pointWinnerSide: 1 }).expect(201);
    expect(r1.body.serving).toMatchObject({ serverPlayerId: a.playerId, serveFromRight: false });
    const r2 = await rally(a, m.id, { pointWinnerSide: 2 }).expect(201);
    expect(r2.body.serving).toMatchObject({ sideNo: 2, serverPlayerId: p4.playerId, serveFromRight: false });
  });

  it('submit, confirm, rating, career, form and h2h (self-scored: the other side confirms)', async () => {
    const [a, b] = [await mk(), await mk('FEMALE', 'Neha')];
    const id = await ready(a, b);
    expectProblem(await ctx.http().post(`${S}/matches/${id}/submit`).set(a.auth).send({}), 409, 'CONFLICT'); // not finished
    for (let i = 0; i < 11; i++) await rally(a, id, { lastHitterPlayerId: a.playerId, result: 'WINNER', shotType: i < 4 ? 'SMASH' : undefined }).expect(201);
    expectProblem(await ctx.http().post(`${S}/matches/${id}/submit`).set((await mk()).auth).send({}), 403, 'FORBIDDEN');
    const sub = await ctx.http().post(`${S}/matches/${id}/submit`).set(a.auth).send({ note: 'good game' }).expect(200);
    expectContract(sub, '/matches/{id}/submit', 'post');
    expect(sub.body).toMatchObject({ status: 'SUBMITTED', winnerSide: 1, rated: false }); expect(sub.body.deadlineAt).toBeTruthy();
    expect(sub.body.playerOfMatch.playerId).toBe(a.playerId);
    expect(sub.body.me.canConfirm).toBe(false); // submitter's side is already confirmed
    const bv = await ctx.http().get(`${S}/matches/${id}`).set(b.auth).expect(200); expect(bv.body.me).toMatchObject({ canConfirm: true, needsMyAction: true });
    expectProblem(await ctx.http().post(`${S}/matches/${id}/confirm`).set((await mk()).auth), 403, 'FORBIDDEN');
    const done = await ctx.http().post(`${S}/matches/${id}/confirm`).set(b.auth).expect(200);
    expectContract(done, '/matches/{id}/confirm', 'post');
    expect(done.body).toMatchObject({ status: 'CONFIRMED', rated: true });
    expect(done.body.ratingDeltas).toEqual(expect.arrayContaining([{ playerId: a.playerId, before: 1000, after: 1025, delta: 25 }, { playerId: b.playerId, before: 1000, after: 975, delta: -25 }]));
    await ctx.http().post(`${S}/matches/${id}/confirm`).set(b.auth).expect(409);
    const career = await ctx.http().get(`${S}/players/${a.playerId}/career?sportCode=BADMINTON`).set(b.auth).expect(200);
    expectContract(career, '/players/{id}/career', 'get');
    expect(career.body.userId).toBe(a.userId); // adult own profile: Follow target (CC-27)
    expect(career.body).toMatchObject({ rating: 1025, provisional: true, ratedMatches: 1, matches: 1, wins: 1, losses: 0, winRate: 1, pointsFor: 11, pointsAgainst: 0, gamesFor: 1, ranks: { city: null, state: null, india: null } });
    expect(career.body.perMatch).toEqual({ smashes: 4, unforcedErrors: 0, serviceFaults: 0 });
    const form = await ctx.http().get(`${S}/players/${b.playerId}/form?sportCode=BADMINTON`).set(a.auth).expect(200);
    expectContract(form, '/players/{id}/form', 'get'); expect(form.body).toMatchObject({ results: ['L'], winRate: 0 });
    const h = await ctx.http().get(`${S}/players/${a.playerId}/h2h?sportCode=BADMINTON`).set(b.auth).expect(200);
    expectContract(h, '/players/{id}/h2h', 'get'); expect(h.body).toMatchObject({ wins: 1, losses: 0, pointsFor: 11, pointsAgainst: 0 }); expect(h.body.last[0]).toMatchObject({ matchId: id, result: 'W', score: '11-0' });
    expectProblem(await ctx.http().get(`${S}/players/${a.playerId}/h2h?sportCode=BADMINTON&vsPlayerId=${b.playerId}`).set(a.auth), 403, 'FORBIDDEN');
  });

  it('dispute goes to a neutral scorer or organiser, or an admin, who confirms (rated) or voids; walkover and 48 h timeout are not rated', async () => {
    const [a, b] = [await mk(), await mk('FEMALE', 'Neha')];
    const id = await ready(a, b);
    for (let i = 0; i < 11; i++) await rally(a, id, { pointWinnerSide: 2 }).expect(201);
    await ctx.http().post(`${S}/matches/${id}/submit`).set(a.auth).send({}).expect(200);
    expectProblem(await ctx.http().post(`${S}/matches/${id}/dispute`).set(a.auth).send({ reason: 'wrong' }), 409, 'CONFLICT'); // own side already confirmed
    const d = await ctx.http().post(`${S}/matches/${id}/dispute`).set(b.auth).send({ reason: 'Score was wrong' }).expect(200);
    expectContract(d, '/matches/{id}/dispute', 'post'); expect(d.body.status).toBe('DISPUTED');
    expectProblem(await ctx.http().post(`${S}/matches/${id}/resolve`).set(b.auth).send({ action: 'CONFIRM' }), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().post(`${S}/matches/${id}/resolve`).set(a.auth).send({ action: 'VOID' }), 403, 'FORBIDDEN'); // a playing organiser is not neutral
    const v = await ctx.http().post(`${S}/matches/${id}/resolve`).set((await makeAdmin(ctx)).auth).send({ action: 'VOID' }).expect(200);
    expect(v.body).toMatchObject({ status: 'VOIDED', rated: false });
    expect((await ctx.http().get(`${S}/players/${a.playerId}/form?sportCode=BADMINTON`).set(b.auth)).body.results).toEqual([]);
    // dispute then admin confirm
    const id2 = await ready(a, b);
    for (let i = 0; i < 11; i++) await rally(a, id2, { pointWinnerSide: 1 }).expect(201);
    await ctx.http().post(`${S}/matches/${id2}/submit`).set(a.auth).send({}).expect(200);
    await ctx.http().post(`${S}/matches/${id2}/dispute`).set(b.auth).send({ reason: 'not sure' }).expect(200);
    const admin = await makeAdmin(ctx);
    const ok = await ctx.http().post(`${S}/matches/${id2}/resolve`).set(admin.auth).send({ action: 'CONFIRM' }).expect(200);
    expectContract(ok, '/matches/{id}/resolve', 'post'); expect(ok.body).toMatchObject({ status: 'CONFIRMED', rated: true });
    // walkover: no rally, no rating
    const id3 = await ready(a, b);
    expectProblem(await ctx.http().post(`${S}/matches/${id3}/submit`).set(a.auth).send({ resultReason: 'WALKOVER' }), 400, 'VALIDATION_FAILED');
    await ctx.http().post(`${S}/matches/${id3}/submit`).set(a.auth).send({ resultReason: 'WALKOVER', winnerSide: 1, note: 'opponent absent' }).expect(200);
    const w = await ctx.http().post(`${S}/matches/${id3}/confirm`).set(b.auth).expect(200);
    expect(w.body).toMatchObject({ status: 'CONFIRMED', rated: false, resultReason: 'WALKOVER' }); expect(w.body.ratingDeltas).toBeUndefined();
    // 48 h unanswered friendly: confirmed but unrated
    const id4 = await ready(a, b);
    for (let i = 0; i < 11; i++) await rally(a, id4, { pointWinnerSide: 1 }).expect(201);
    await ctx.http().post(`${S}/matches/${id4}/submit`).set(a.auth).send({}).expect(200);
    ctx.clock.advance(49 * 3_600_000);
    expect((await ctx.app.get(SettleService).autoConfirmDue()).confirmed).toBeGreaterThanOrEqual(1);
    ctx.clock.unfreeze();
    const t = await ctx.http().get(`${S}/matches/${id4}`).set(b.auth).expect(200);
    expect(t.body).toMatchObject({ status: 'CONFIRMED', rated: false });
    // only the admin-confirmed match counted
    expect((await ctx.http().get(`${S}/players/${a.playerId}/career?sportCode=BADMINTON`).set(b.auth)).body).toMatchObject({ matches: 1, ratedMatches: 1 });
  });

  it('PLAYER leaderboard needs 5 rated matches; career ranks per scope; search and recent opponents', async () => {
    const [a, b] = [await mk(), await mk('FEMALE', 'Neha')];
    const city = await ctx.prisma.cities.findFirstOrThrow({ where: { is_active: true } });
    await ctx.prisma.players.updateMany({ where: { id: { in: [a.playerId, b.playerId] } }, data: { city_id: city.id } });
    for (let i = 0; i < 4; i++) await finish(a, b, 1);
    const board0 = await ctx.http().get(`${S}/leaderboards?type=PLAYER&sportCode=BADMINTON&scope=INDIA&limit=50`).set(a.auth).expect(200);
    expect(board0.body.items.some((e: any) => e.entityId === a.playerId)).toBe(false);
    await finish(a, b, 1);
    const board = await ctx.http().get(`${S}/leaderboards?type=PLAYER&sportCode=BADMINTON&scope=INDIA&limit=50`).set(a.auth).expect(200);
    expectContract(board, '/leaderboards', 'get');
    expect(board.body.comingSoon).toBeUndefined();
    const everyone: any[] = []; let bc: string | null = null; // the shared test DB accumulates 5-0 players: page through
    do { const pg: any = await ctx.http().get(`${S}/leaderboards?type=PLAYER&sportCode=BADMINTON&scope=INDIA&limit=50${bc ? `&cursor=${bc}` : ''}`).set(a.auth).expect(200); everyone.push(...pg.body.items); bc = pg.body.nextCursor; } while (bc);
    const mineE = everyone.find((e: any) => e.entityId === a.playerId); const theirs = everyone.find((e: any) => e.entityId === b.playerId);
    expect(mineE).toMatchObject({ isMe: true, displayName: 'Arun K.' }); expect(theirs.rank).toBeGreaterThan(mineE.rank); expect(mineE.score).toBeGreaterThan(1050);
    expect(board.body.me.entityId).toBe(a.playerId);
    const ids: string[] = []; let lc: string | null = null; // the shared test DB accumulates rated women across runs: page through
    do {
      const pg: any = await ctx.http().get(`${S}/leaderboards?type=PLAYER&sportCode=BADMINTON&scope=CITY&cityId=${city.id}&gender=FEMALE${lc ? `&cursor=${lc}` : ''}`).set(a.auth).expect(200);
      ids.push(...pg.body.items.map((e: any) => e.entityId)); lc = pg.body.nextCursor;
    } while (lc);
     expect(ids).toContain(b.playerId); expect(ids).not.toContain(a.playerId); // gender filter
    const career = await ctx.http().get(`${S}/players/${a.playerId}/career?sportCode=BADMINTON`).set(a.auth).expect(200);
    expect(career.body.ratedMatches).toBe(5);
    expect(career.body.ranks.india).toMatchObject({ rank: mineE.rank }); expect(career.body.ranks.city.label).toBe(city.name); expect(career.body.ranks.state.label).toBe(city.state);
    expect(career.body.form.results).toEqual(['W', 'W', 'W', 'W', 'W']);
    // snapshots include the player board
    const snap = await ctx.app.get((await import('../src/modules/scores/leaderboards.service')).LeaderboardsService).snapshotAll({ sportCode: 'BADMINTON' });
    expect(snap).toBeTruthy();
    expect(await ctx.prisma.leaderboard_snapshots.count({ where: { type: 'PLAYER_RATING', sport_code: 'BADMINTON' } })).toBeGreaterThan(0);
    // find people
    const byName = await ctx.http().get(`${S}/match-players/search?q=Neha&sportCode=BADMINTON`).set(a.auth).expect(200);
    expectContract(byName, '/match-players/search', 'get');
    const byPhone = await ctx.http().get(`${S}/match-players/search?q=${b.phone}`).set(a.auth).expect(200);
    expect(byPhone.body.map((c: any) => c.playerId)).toEqual([b.playerId]); expect(byPhone.body[0].displayName).toBe('Neha K.');
    expect((await ctx.http().get(`${S}/match-players/search?q=${b.playerId}`).set(a.auth).expect(200)).body).toHaveLength(1);
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent, { firstName: 'Kiddo' });
    expect((await ctx.http().get(`${S}/match-players/search?q=Kiddo`).set(a.auth).expect(200)).body).toEqual([]); // minors are not searchable by name
    const recent = await ctx.http().get(`${S}/match-players/recent?sportCode=BADMINTON`).set(a.auth).expect(200);
    expectContract(recent, '/match-players/recent', 'get'); expect(recent.body.map((c: any) => c.playerId)).toContain(b.playerId);
    // a minor's career is private to others
    expectProblem(await ctx.http().get(`${S}/players/${kid.id}/career?sportCode=BADMINTON`).set(a.auth), 404, 'NOT_FOUND');
    await ctx.http().get(`${S}/players/${kid.id}/career?sportCode=BADMINTON`).set(parent.auth).expect(200);
  });
});

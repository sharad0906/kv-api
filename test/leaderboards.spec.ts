import { batchBody, createTestApp, login, makeChild, makeParent, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { newId } from '../src/common/ids';
import { LeaderboardsService } from '../src/modules/scores/leaderboards.service';

describe('leaderboards: live boards, privacy, snapshots and rank change (BR-21, BR-23, BR-24)', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const key = () => `lb-key-${Date.now()}-${n++}`;
  const newCity = (tag: string) => ctx.prisma.cities.create({ data: { id: newId(), name: `LB ${tag} ${Date.now()}${n++}`, state: `LBState ${tag} ${Date.now()}${n++}`, lat: 10, lng: 76 } });
  const board = (who: any, qs: string) => ctx.http().get(`/v1/leaderboards?${qs}`).set(who.auth);

  async function adult(city: any, rating: number, gender: 'MALE' | 'FEMALE', dob: string, first = 'Asha') {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: first, lastName: 'Rao', dob, gender } }).expect(201);
    const pid = me.body.players[0].id as string;
    await ctx.prisma.players.update({ where: { id: pid }, data: { city_id: city.id } });
    await ctx.prisma.player_ratings.create({ data: { player_id: pid, sport_code: 'VOLLEYBALL', rating } });
    return { ...s, playerId: pid };
  }

  it('player board: ranks with ties, filters, privacy for minors, pin, paging, snapshot rank change', async () => {
    const city = await newCity('P');
    const a = await adult(city, 1300, 'FEMALE', '1998-01-01', 'Asha');
    const b = await adult(city, 1250, 'FEMALE', '1998-02-02', 'Bela');
    const c = await adult(city, 1250, 'MALE', '1999-03-03', 'Chet');
    const parent = await makeParent(ctx);
    const kidPrivate = await makeChild(ctx, parent); // no LEADERBOARD_PUBLIC consent
    const kidPublic = await makeChild(ctx, parent, { firstName: 'Meera', lastName: 'Sen' });
    await ctx.http().post(`/v1/players/${kidPublic.id}/consents`).set(parent.auth).send({ textVersion: '2026-12-01', consents: [{ type: 'LEADERBOARD_PUBLIC', granted: true }] }).expect(201);
    for (const [k, r] of [[kidPrivate, 1400], [kidPublic, 1100]] as const) {
      await ctx.prisma.players.update({ where: { id: k.id }, data: { city_id: city.id } });
      await ctx.prisma.player_ratings.create({ data: { player_id: k.id, sport_code: 'VOLLEYBALL', rating: r } });
    }
    const q = `type=PROGRESS&sportCode=VOLLEYBALL&scope=CITY&cityId=${city.id}`;
    const r = await board(a, q).expect(200);
    expectContract(r, '/leaderboards', 'get');
    expect(r.body.scopeLabel).toBe(city.name);
    expect(r.body.items.map((x: any) => [x.rank, x.score])).toEqual([[1, 1400], [2, 1300], [3, 1250], [3, 1250], [5, 1100]]);
    expect(r.body.items[0]).toMatchObject({ displayName: 'Private player', isPrivate: true, avatarUrl: null, initials: '?' }); // BR-24 still ranked
    expect(r.body.items[4]).toMatchObject({ displayName: 'Meera S.', isPrivate: false });
    expect(r.body.items[1]).toMatchObject({ displayName: 'Asha R.', isMe: true });
    expect(r.body.me).toMatchObject({ rank: 2, entityId: a.playerId, isMe: true });
    expect((await board(parent, q).expect(200)).body.me.rank).toBe(1); // the parent's own child, best first
    // filters
    expect((await board(a, `${q}&gender=MALE`)).body.items).toHaveLength(1);
    expect((await board(a, `${q}&ageBand=U14`)).body.items).toHaveLength(2);
    expect((await board(a, `${q}&ageBand=OPEN`)).body.items.map((x: any) => x.score)).toEqual([1300, 1250, 1250]);
    // paging
    const p1 = (await board(a, `${q}&limit=2`)).body; expect(p1.items).toHaveLength(2); expect(p1.nextCursor).toBeTruthy();
    expect((await board(a, `${q}&limit=10&cursor=${p1.nextCursor}`)).body.items).toHaveLength(3);
    // state and India scopes include the city's entries
    expect((await board(a, `type=PROGRESS&sportCode=VOLLEYBALL&scope=STATE&state=${encodeURIComponent((await ctx.prisma.cities.findUniqueOrThrow({ where: { id: city.id } })).state)}`)).body.items).toHaveLength(5);
    expect((await board(a, 'type=PROGRESS&sportCode=VOLLEYBALL&scope=INDIA&limit=1')).body.items).toHaveLength(1);
    // snapshot, then b overtakes a: rankChange compares with the snapshot
    expect((await board(a, q)).body.items.every((x: any) => x.rankChange === 0 && x.ratingChange === null)).toBe(true); // no snapshot yet (CC-30)
    expect(await ctx.app.get(LeaderboardsService).snapshotAll({ sportCode: 'VOLLEYBALL' })).toBeGreaterThan(0);
    await ctx.prisma.player_ratings.update({ where: { player_id_sport_code: { player_id: b.playerId, sport_code: 'VOLLEYBALL' } }, data: { rating: 1350 } });
    const after = (await board(a, q)).body;
    expect(after.items.map((x: any) => [x.rank, x.rankChange])).toEqual([[1, 0], [2, 1], [3, -1], [4, -1], [5, 0]]);
    expect(after.snapshotAt).not.toBe(r.body.snapshotAt);
    expect(after.items.map((x: any) => x.ratingChange).sort((p: number, q2: number) => p - q2)).toEqual([0, 0, 0, 0, 100]); // only b moved: 1250 to 1350 since the snapshot
    // PLAYER (match-based, Phase 2): no rated matches for volleyball yet, so the board is empty and no longer comingSoon
    const pl = await board(a, 'type=PLAYER&sportCode=VOLLEYBALL&scope=INDIA');
    expect(pl.status).toBe(200); expect(pl.body).toMatchObject({ type: 'PLAYER', items: [], me: null }); expect(pl.body.comingSoon).toBeUndefined();
    // validation
    expectProblem(await board(a, 'type=PROGRESS&sportCode=VOLLEYBALL&scope=CITY&cityId=0190a000-0000-7000-8000-000000000001'), 400, 'VALIDATION_FAILED');
    expectProblem(await board(a, 'type=PROGRESS&sportCode=NOPE&scope=INDIA'), 404, 'NOT_FOUND');
    expectProblem(await board(a, 'type=COACH&sportCode=VOLLEYBALL&scope=INDIA&gender=MALE'), 400, 'VALIDATION_FAILED');
    expectProblem(await board(a, 'type=PROGRESS&sportCode=VOLLEYBALL'), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get('/v1/leaderboards?type=PROGRESS&sportCode=VOLLEYBALL&scope=INDIA'), 401, 'UNAUTHORIZED');
  });

  it('coach and academy boards: BR-21 eligibility (verified, >=3 students, >=3 reviews), academy needs 2 coaches', async () => {
    const city = await newCity('C');
    const viewer = await login(ctx);
    const mkCoach = async (score: number, students: number, reviews: number, verified = true) => {
      const c = await makeVenueCoach(ctx, `Coach ${score}`);
      await ctx.prisma.venues.update({ where: { id: c.venueId }, data: { city_id: city.id } });
      if (verified) await verifyCoach(ctx, c.coachId);
      await ctx.prisma.coach_scores.create({ data: { coach_id: c.coachId, sport_code: 'VOLLEYBALL', score, r_reviews: 0.5, r_retention: 0.5, r_improvement: 0.5, r_verification: 0.5, r_responsiveness: 0.5, review_count: reviews, active_students: students } });
      const batch = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, { feePaise: 0 })).expect(201)).body;
      const owner = await login(ctx);
      const ownerId = (await ctx.prisma.users.findFirstOrThrow({ where: { phone_e164: `+91${owner.phone}` } })).id;
      for (let i = 0; i < Math.max(students, reviews); i++) {
        const pl = await ctx.prisma.players.create({ data: { id: newId(), owner_user_id: ownerId, is_self: false, first_name: 'K', last_name: `S${i}`, dob: new Date('2000-01-01'), gender: 'MALE' } });
        const enr = await ctx.prisma.enrolments.create({ data: { id: newId(), batch_id: batch.id, player_id: pl.id, enrolled_by_user_id: ownerId, status: i < students ? 'ACTIVE' : 'CANCELLED', plan: 'MONTHLY' } });
        if (i < reviews) await ctx.prisma.reviews.create({ data: { id: newId(), coach_id: c.coachId, sport_code: 'VOLLEYBALL', player_id: pl.id, author_user_id: ownerId, enrolment_id: enr.id, stars: 5, editable_until: new Date() } });
      }
      return c;
    };
    const top = await mkCoach(900, 3, 3); const mid = await mkCoach(800, 4, 4);
    await mkCoach(990, 2, 5); await mkCoach(980, 5, 2); await mkCoach(970, 5, 5, false); // each misses one rule
    const r = await board(top, `type=COACH&sportCode=VOLLEYBALL&scope=CITY&cityId=${city.id}`).expect(200);
    expectContract(r, '/leaderboards', 'get');
    expect(r.body.items.map((x: any) => [x.rank, x.score, x.displayName])).toEqual([[1, 900, 'Coach 900'], [2, 800, 'Coach 800']]);
    expect(r.body.items[0].subtitle).toBe('3 students');
    expect(r.body.me).toMatchObject({ rank: 1, isMe: true });
    expect((await board(viewer, `type=COACH&sportCode=VOLLEYBALL&scope=CITY&cityId=${city.id}`)).body.me).toBeNull();
    // academy of both coaches: mean score, needs 2 coaches
    const owner = await login(ctx); const ownerId = (await ctx.prisma.users.findFirstOrThrow({ where: { phone_e164: `+91${owner.phone}` } })).id;
    const ac = await ctx.prisma.academies.create({ data: { id: newId(), name: 'Hoop Academy', admin_user_id: ownerId, city_id: city.id } });
    await ctx.prisma.coaches.update({ where: { id: top.coachId }, data: { academy_id: ac.id } });
    expect((await board(viewer, `type=ACADEMY&sportCode=VOLLEYBALL&scope=CITY&cityId=${city.id}`)).body.items).toHaveLength(0);
    await ctx.prisma.coaches.update({ where: { id: mid.coachId }, data: { academy_id: ac.id } });
    const a = await board(owner, `type=ACADEMY&sportCode=VOLLEYBALL&scope=CITY&cityId=${city.id}`).expect(200);
    expect(a.body.items).toEqual([expect.objectContaining({ rank: 1, displayName: 'Hoop Academy', score: 850, subtitle: '2 coaches', isMe: true })]);
  });
});

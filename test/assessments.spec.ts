import { batchBody, createTestApp, login, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { BadgesService } from '../src/modules/assessments/badges.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';

describe('assessments (BR-47), player rating (BR-22), summary (US-PLAYER-01), badges (BR-48)', () => {
  let ctx: TestCtx; let n = 0; let skills: { code: string; optional: boolean }[] = [];
  beforeAll(async () => {
    ctx = await createTestApp();
    skills = await ctx.prisma.sport_skills.findMany({ where: { sport_code: 'VOLLEYBALL', active: true }, select: { code: true, optional: true } });
  });
  afterAll(async () => { await ctx.app.close(); });
  const key = () => `as-key-${Date.now()}-${n++}`;
  const all = (v: number | ((c: string) => number), extra: any[] = []) => [...skills.filter((s) => !s.optional).map((s) => ({ skillCode: s.code, score: typeof v === 'number' ? v : v(s.code) })), ...extra];
  const assess = (who: any, body: any, k = key()) => ctx.http().post('/v1/assessments').set(who.auth).set('Idempotency-Key', k).send(body);

  async function setup(attended = 4) {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, feePaise: 0, customSkills: [{ label: 'Court vision' }] })).expect(201)).body;
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    const player = { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
    await ctx.http().post('/v1/enrolments').set(s.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: player.playerId, plan: 'MONTHLY' }).expect(201);
    const sessions = await ctx.prisma.sessions.findMany({ where: { batch_id: batch.id }, orderBy: { starts_at: 'asc' } });
    for (const x of sessions.slice(0, attended)) await ctx.prisma.attendance.create({ data: { session_id: x.id, player_id: player.playerId, status: 'PRESENT', source: 'COACH', marked_at: new Date() } });
    const customCode = ((await ctx.prisma.batches.findUniqueOrThrow({ where: { id: batch.id } })).custom_skills as any[])[0].code as string;
    return { coach, batch, player, sessions, customCode };
  }

  it('BR-47: creates a month assessment, validates skills, replaces within the month, notifies the owner', async () => {
    const { coach, batch, player, customCode } = await setup();
    const sent: string[] = []; const svc = ctx.app.get(NotificationsService); const orig = svc.notify.bind(svc);
    jest.spyOn(svc, 'notify').mockImplementation(async (x: any) => { sent.push(`${x.userId}:${x.event}`); return orig(x); });
    try {
      const body = { playerId: player.playerId, sportCode: 'VOLLEYBALL', batchId: batch.id, scores: all(6, [{ skillCode: customCode, score: 9 }]), note: 'Good month' };
      const r = await assess(coach, body).expect(201);
      expectContract(r, '/assessments', 'post');
      expect(r.body.coach.displayName).toBe('Ravi Kumar');
      expect(r.body.scores).toHaveLength(skills.filter((s) => !s.optional).length + 1);
      expect(r.body.scores.find((s: any) => s.skillCode === customCode)).toMatchObject({ label: 'Court vision', isCustom: true, score: 9, previous: null, delta: null });
      expect(sent).toContain(`${player.userId}:ASSESSMENT_NEW`);
      const again = await assess(coach, { ...body, scores: all(7), note: 'Edited' }).expect(201);
      expect(again.body.id).toBe(r.body.id);
      expect(again.body.note).toBe('Edited');
      expect(again.body.scores.every((s: any) => !s.isCustom && s.score === 7)).toBe(true);
      expect(await ctx.prisma.assessments.count({ where: { player_id: player.playerId, sport_code: 'VOLLEYBALL' } })).toBe(1);
      const miss = await assess(coach, { ...body, scores: all(6).slice(1) });
      expectProblem(miss, 422, 'VALIDATION_FAILED');
      expectProblem(await assess(coach, { ...body, scores: all(6, [{ skillCode: 'NOPE', score: 5 }]) }), 422, 'VALIDATION_FAILED');
      expectProblem(await assess(coach, { ...body, scores: all(6, [{ skillCode: skills[0].code, score: 5 }]) }), 422, 'VALIDATION_FAILED'); // duplicate
      expectProblem(await assess(coach, { ...body, scores: all(11) }), 400, 'VALIDATION_FAILED');
      expectProblem(await assess(coach, { ...body, note: 'x'.repeat(301) }), 400, 'VALIDATION_FAILED');
      expectProblem(await assess(player, body), 403, 'FORBIDDEN');
      expectProblem(await assess(await makeVenueCoach(ctx), body), 404, 'NOT_FOUND'); // BR-03
      expectProblem(await ctx.http().post('/v1/assessments').set(coach.auth).send(body), 400, 'VALIDATION_FAILED'); // missing Idempotency-Key
    } finally { jest.restoreAllMocks(); }
  });

  it('BR-22: no rating before 4 attended sessions; then 1000 + 175 x (m-5) x v x a', async () => {
    const few = await setup(3);
    await assess(few.coach, { playerId: few.player.playerId, sportCode: 'VOLLEYBALL', scores: all(7) }).expect(201);
    const s0 = await ctx.http().get(`/v1/players/${few.player.playerId}/sports/VOLLEYBALL`).set(few.player.auth).expect(200);
    expectContract(s0, '/players/{playerId}/sports/{sportCode}', 'get');
    expect(s0.body).toMatchObject({ progressPrevious: null, progressMax: 1875, sessionsCompletedYtd: expect.any(Number), progressScore: null, progressProvisional: true, progressRank: null, rating: null, ratingProvisional: true, ratingEligibility: { attendedSessions: 3, hasAssessment: true }, rank: null });
    const ok = await setup(4);
    await ctx.prisma.users.update({ where: { id: ok.player.userId }, data: { city_id: ok.coach.cityId } });
    await assess(ok.coach, { playerId: ok.player.playerId, sportCode: 'VOLLEYBALL', scores: all(7) }).expect(201);
    const s1 = await ctx.http().get(`/v1/players/${ok.player.playerId}/sports/VOLLEYBALL`).set(ok.player.auth).expect(200);
    expect(s1.body.rating).toBe(1350); // m=7, verified coach, attendance factor 1
    expect(s1.body.rank).toMatchObject({ scope: 'STATE', segmentLabel: expect.stringMatching(/^Women /) });
    expect(s1.body.currentCoach.displayName).toBe('Ravi Kumar');
    expect(s1.body.latestAssessment.scores.length).toBeGreaterThan(0);
    // unverified assessing coach -> v = 0.8
    await ctx.prisma.coach_sports.update({ where: { coach_id_sport_code: { coach_id: ok.coach.coachId, sport_code: 'VOLLEYBALL' } }, data: { status: 'SUSPENDED' } });
    await assess(ok.coach, { playerId: ok.player.playerId, sportCode: 'VOLLEYBALL', scores: all(7) }).expect(201);
    expect((await ctx.http().get(`/v1/players/${ok.player.playerId}/sports/VOLLEYBALL`).set(ok.player.auth)).body.rating).toBe(1280);
    // access: owner and related coach only
    await ctx.http().get(`/v1/players/${ok.player.playerId}/sports/VOLLEYBALL`).set(ok.coach.auth).expect(200);
    expectProblem(await ctx.http().get(`/v1/players/${ok.player.playerId}/sports/VOLLEYBALL`).set((await login(ctx)).auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().get(`/v1/players/${ok.player.playerId}/sports/NOPE`).set(ok.player.auth), 404, 'NOT_FOUND');
  });

  it('deltas against the previous month and the badges they earn (FIRST_ASSESSMENT, SKILL_UP, SKILL_8)', async () => {
    const { coach, player } = await setup(4);
    const code = skills.find((s) => !s.optional)!.code;
    // a previous assessment last month
    const prev = new Date(); prev.setUTCDate(1); prev.setUTCMonth(prev.getUTCMonth() - 1);
    const pid = (await ctx.prisma.assessments.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).padStart(12, '0').slice(-12), player_id: player.playerId, coach_id: coach.coachId, sport_code: 'VOLLEYBALL', period_month: new Date(`${prev.toISOString().slice(0, 7)}-01T00:00:00Z`), created_at: new Date(Date.now() - 30 * 86_400_000), updated_at: new Date(Date.now() - 30 * 86_400_000) } })).id;
    await ctx.prisma.assessment_scores.createMany({ data: skills.filter((s) => !s.optional).map((s) => ({ assessment_id: pid, skill_code: s.code, score: 5 })) });
    const r = await assess(coach, { playerId: player.playerId, sportCode: 'VOLLEYBALL', scores: all((c) => (c === code ? 8 : 6)) }).expect(201);
    expect(r.body.scores.find((s: any) => s.skillCode === code)).toMatchObject({ score: 8, previous: 5, delta: 3 });
    expect(r.body.scores.find((s: any) => s.skillCode !== code)).toMatchObject({ previous: 5, delta: 1 });
    const sum = (await ctx.http().get(`/v1/players/${player.playerId}/sports/VOLLEYBALL`).set(player.auth)).body;
    expect(sum.badges.map((b: any) => b.code)).toEqual(expect.arrayContaining(['FIRST_ASSESSMENT', 'SKILL_UP', 'SKILL_8']));
    expect(sum).toMatchObject({ progressPrevious: 1000, progressMax: 1875 }); // previous assessment averaged 5 (CC-30)
    expect(sum.sessionsCompletedYtd).toBeLessThanOrEqual(4); expect(sum.sessionsCompletedYtd).toBeGreaterThanOrEqual(0); // attended this year, never more than the 4 attended in all
    // awarded once
    await assess(coach, { playerId: player.playerId, sportCode: 'VOLLEYBALL', scores: all((c) => (c === code ? 8 : 6)) }).expect(201);
    expect(await ctx.prisma.player_badges.count({ where: { player_id: player.playerId, badge_code: 'SKILL_8' } })).toBe(1);
    const list = await ctx.http().get(`/v1/players/${player.playerId}/assessments?sportCode=VOLLEYBALL&limit=1`).set(player.auth).expect(200);
    expectContract(list, '/players/{playerId}/assessments', 'get');
    expect(list.body.items).toHaveLength(1); expect(list.body.nextCursor).toBeTruthy();
    const p2 = await ctx.http().get(`/v1/players/${player.playerId}/assessments?sportCode=VOLLEYBALL&limit=5&cursor=${list.body.nextCursor}`).set(player.auth).expect(200);
    expect(p2.body.items).toHaveLength(1);
    expectProblem(await ctx.http().get(`/v1/players/${player.playerId}/assessments`).set(player.auth), 400, 'VALIDATION_FAILED');
  });

  it('BR-48: per-sport skill badge and the 10-session streak (nightly job)', async () => {
    const sb = await ctx.prisma.badges.findFirst({ where: { sport_code: 'VOLLEYBALL' } });
    expect(sb).not.toBeNull();
    const rule: any = sb!.rule;
    const { coach, player, sessions } = await setup(0);
    await assess(coach, { playerId: player.playerId, sportCode: 'VOLLEYBALL', scores: all((c) => (c === rule.skillCode ? rule.minScore : 4)) }).expect(201);
    expect((await ctx.prisma.player_badges.findMany({ where: { player_id: player.playerId } })).map((b) => b.badge_code)).toContain(sb!.code);
    const svc = ctx.app.get(BadgesService);
    for (const x of sessions.slice(0, 9)) await ctx.prisma.attendance.create({ data: { session_id: x.id, player_id: player.playerId, status: 'PRESENT', source: 'COACH', marked_at: new Date() } });
    expect(await svc.evaluate(player.playerId, 'VOLLEYBALL')).not.toContain('STREAK_10');
    await ctx.prisma.attendance.create({ data: { session_id: sessions[9].id, player_id: player.playerId, status: 'PRESENT', source: 'COACH', marked_at: new Date() } });
    expect(await svc.evaluate(player.playerId, 'VOLLEYBALL')).toContain('STREAK_10');
    expect(await svc.evaluate(player.playerId, 'VOLLEYBALL')).toEqual([]);
  });

  it('streak maths: ABSENT breaks it, EXCUSED is skipped', () => {
    const P = 'PRESENT';
    expect(BadgesService.longestStreak([P, P, P, 'ABSENT', P, P])).toBe(3);
    expect(BadgesService.longestStreak([P, P, 'EXCUSED', P])).toBe(3);
    expect(BadgesService.longestStreak([])).toBe(0);
  });
});

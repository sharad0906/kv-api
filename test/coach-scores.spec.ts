import { batchBody, createTestApp, login, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { newId } from '../src/common/ids';
import { coachScore } from '../src/domain/scores';
import { CoachScoresService } from '../src/modules/scores/coach-scores.service';

describe('Coach Score job (BR-20)', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const key = () => `cs-key-${Date.now()}-${n++}`;
  const uid = (_p = 0) => newId();

  it('a new coach scores the neutral defaults; reviews, verification and chat response move it as BR-20 says', async () => {
    const coach = await makeVenueCoach(ctx);
    const svc = ctx.app.get(CoachScoresService);
    // no reviews, unverified, no enquiries: R=0.75 (prior only), RET .5, IMP .5, VER 0, RESP .7
    const base = coachScore({ reviewCount: 0, sumStars: 0, retention: null, meanSkillDelta: null, verification: { verified: false, policeVerified: false, nisOrSaiOrFederation: false }, medianFirstResponseHours: null });
    expect(await svc.recompute(coach.coachId, 'VOLLEYBALL')).toBe(base.score);
    const row = await ctx.prisma.coach_scores.findUniqueOrThrow({ where: { coach_id_sport_code: { coach_id: coach.coachId, sport_code: 'VOLLEYBALL' } } });
    expect(Number(row.r_reviews)).toBe(0.75); expect(Number(row.r_responsiveness)).toBe(0.7); expect(row.review_count).toBe(0);

    // verification + police + credential
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    await ctx.prisma.credentials.create({ data: { id: uid(1), coach_id: coach.coachId, type: 'NIS', file_key: 'x/y.pdf' } });
    // 3 five-star reviews (published) and a hidden one-star one that must not count
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    const author = (await ctx.prisma.users.findFirstOrThrow({ where: { id: me.body.id } })).id;
    const mk = (stars: number, status: any, i: number) => ({ id: uid(), coach_id: coach.coachId, sport_code: 'VOLLEYBALL', player_id: me.body.players[0].id, author_user_id: author, stars, status, editable_until: new Date(), enrolment_id: null as any, booking_id: null as any });
    // CHECK needs an enrolment or booking: use a real enrolment
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, feePaise: 0 })).expect(201)).body;
    const e = (await ctx.http().post('/v1/enrolments').set(s.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: me.body.players[0].id, plan: 'MONTHLY' }).expect(201)).body;
    const specs: [number, string][] = [[5, 'PUBLISHED'], [5, 'PUBLISHED'], [5, 'PUBLISHED'], [1, 'HIDDEN']];
    const rows: any[] = [];
    for (const [i, [stars, status]] of specs.entries()) {
      const enr = await ctx.prisma.enrolments.create({ data: { id: uid(), batch_id: batch.id, player_id: me.body.players[0].id, enrolled_by_user_id: author, status: 'CANCELLED', plan: 'MONTHLY' } });
      rows.push({ ...mk(stars, status, i), enrolment_id: enr.id });
    }
    await ctx.prisma.reviews.createMany({ data: rows });
    // a chat enquiry answered after 2 h
    const thread = await ctx.http().post('/v1/chat/threads').set(s.auth).send({ coachId: coach.coachId }).expect(201);
    const t0 = new Date(Date.now() - 5 * 3_600_000);
    await ctx.prisma.chat_threads.update({ where: { id: thread.body.id }, data: { created_at: t0, first_response_at: new Date(t0.getTime() + 2 * 3_600_000) } });
    const exp = coachScore({
      reviewCount: 3, sumStars: 15, retention: null, meanSkillDelta: null,
      verification: { verified: true, policeVerified: true, nisOrSaiOrFederation: true }, medianFirstResponseHours: 2,
    });
    expect(await svc.recompute(coach.coachId, 'VOLLEYBALL')).toBe(exp.score);
    const r2 = await ctx.prisma.coach_scores.findUniqueOrThrow({ where: { coach_id_sport_code: { coach_id: coach.coachId, sport_code: 'VOLLEYBALL' } } });
    expect(r2).toMatchObject({ review_count: 3, active_students: 1 });
    expect(Number(r2.review_avg)).toBe(5); expect(Number(r2.r_verification)).toBe(1);
    expect(exp.score).toBeGreaterThan(base.score);
    // search shows the stored score
    expect(await svc.recomputeAll({ coachId: coach.coachId })).toBe(1);
  });
});

import { batchBody, createTestApp, login, makeAdmin, makeChild, makeParent, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { ReviewsService } from '../src/modules/reviews/reviews.service';

describe('reviews (BR-30/31), coach reply, reports and moderation, review prompt job', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `rv-key-${Date.now()}-${n++}`;

  /** coach + free batch + adult enrolled with `attended` PRESENT marks */
  async function setup(attended = 4) {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, feePaise: 0 })).expect(201)).body;
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    const student = { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
    const enrolment = (await ctx.http().post('/v1/enrolments').set(s.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: student.playerId, plan: 'MONTHLY' }).expect(201)).body;
    const attend = async (playerId: string, count: number) => {
      const sessions = await ctx.prisma.sessions.findMany({ where: { batch_id: batch.id }, orderBy: { starts_at: 'asc' }, take: count });
      for (const x of sessions) await ctx.prisma.attendance.upsert({ where: { session_id_player_id: { session_id: x.id, player_id: playerId } }, update: {}, create: { session_id: x.id, player_id: playerId, status: 'PRESENT', source: 'COACH', marked_at: new Date() } });
    };
    await attend(student.playerId, attended);
    return { coach, batch, student, enrolment, attend };
  }
  const post = (who: any, body: any) => ctx.http().post('/v1/reviews').set(who.auth).send(body);
  const publicList = (who: any, coachId: string) => ctx.http().get(`/v1/coaches/${coachId}/reviews`).set(who.auth);

  it('BR-30: needs 4 attended sessions, one per enrolment, owner or parent only; shows publicly with a summary', async () => {
    const { coach, student, enrolment, attend } = await setup(3);
    expectProblem(await post(student, { enrolmentId: enrolment.id, stars: 5 }), 422, 'VALIDATION_FAILED');
    await attend(student.playerId, 4);
    const r = await post(student, { enrolmentId: enrolment.id, stars: 5, tags: ['PUNCTUAL', 'MOTIVATING', 'PUNCTUAL'], body: 'Brilliant sessions' }).expect(201);
    expectContract(r, '/reviews', 'post');
    expect(r.body).toMatchObject({ stars: 5, tags: ['PUNCTUAL', 'MOTIVATING'], status: 'PUBLISHED', coachReply: null });
    expect(r.body.authorLabel).toBe('Sneha M · verified student');
    expect(new Date(r.body.editableUntil).getTime() - new Date(r.body.createdAt).getTime()).toBe(7 * 86_400_000);
    expectProblem(await post(student, { enrolmentId: enrolment.id, stars: 4 }), 409, 'CONFLICT');
    expectProblem(await post(await login(ctx), { enrolmentId: enrolment.id, stars: 4 }), 404, 'NOT_FOUND');
    expectProblem(await post(student, { enrolmentId: enrolment.id, stars: 6 }), 400, 'VALIDATION_FAILED');
    expectProblem(await post(student, { enrolmentId: enrolment.id, stars: 3, tags: ['NOPE'] }), 400, 'VALIDATION_FAILED');
    expectProblem(await post(student, { enrolmentId: enrolment.id, stars: 3, body: 'x'.repeat(501) }), 400, 'VALIDATION_FAILED');
    const list = await publicList(student, coach.coachId).expect(200);
    expectContract(list, '/coaches/{coachId}/reviews', 'get');
    expect(list.body.items).toHaveLength(1);
    expect(list.body.summary).toEqual({ avg: 5, count: 1, tagCounts: { PUNCTUAL: 1, MOTIVATING: 1 } });
  });

  it('a parent reviews on behalf of a child', async () => {
    const { coach, batch, attend } = await setup(0);
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    const e = (await ctx.http().post('/v1/enrolments').set(parent.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: kid.id, plan: 'MONTHLY' }).expect(201)).body;
    await attend(kid.id, 4);
    const r = await post(parent, { enrolmentId: e.id, stars: 4 }).expect(201);
    expect(r.body.authorLabel).toMatch(/^Ananya S · verified student/);
    expect(await ctx.prisma.reviews.count({ where: { coach_id: coach.coachId, author_user_id: parent.userId } })).toBe(1);
  });

  it('BR-31: profanity goes to the admin queue (hidden from the public) until approved', async () => {
    const { coach, student, enrolment } = await setup();
    const admin = await makeAdmin(ctx);
    const r = await post(student, { enrolmentId: enrolment.id, stars: 1, body: 'what a sh1t coach' }).expect(201);
    expect(r.body.status).toBe('FLAGGED');
    expect((await publicList(student, coach.coachId)).body.items).toHaveLength(0);
    const q = await ctx.http().get('/v1/admin/reviews?status=FLAGGED&limit=50').set(admin.auth).expect(200);
    expectContract(q, '/admin/reviews', 'get');
    expect(q.body.items.map((x: any) => x.id)).toContain(r.body.id);
    expectProblem(await ctx.http().get('/v1/admin/reviews').set(student.auth), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().get('/v1/admin/reviews?status=NOPE').set(admin.auth), 400, 'VALIDATION_FAILED');
    const ok = await ctx.http().post(`/v1/admin/reviews/${r.body.id}/moderate`).set(admin.auth).send({ status: 'PUBLISHED', note: 'harsh but fair' }).expect(200);
    expectContract(ok, '/admin/reviews/{reviewId}/moderate', 'post');
    expect(ok.body.status).toBe('PUBLISHED');
    expect((await publicList(student, coach.coachId)).body.items).toHaveLength(1);
    expect(await ctx.prisma.audit_log.count({ where: { action: 'REVIEW_MODERATED', entity_id: r.body.id } })).toBe(1);
    await ctx.http().post(`/v1/admin/reviews/${r.body.id}/moderate`).set(admin.auth).send({ status: 'HIDDEN' }).expect(200);
    expect((await publicList(student, coach.coachId)).body.items).toHaveLength(0);
    expectProblem(await ctx.http().post(`/v1/admin/reviews/${r.body.id}/moderate`).set(admin.auth).send({ status: 'WHAT' }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/admin/reviews/0190a000-0000-7000-8000-000000000001/moderate').set(admin.auth).send({ status: 'HIDDEN' }), 404, 'NOT_FOUND');
  });

  it('edit: author only, 7 days, a filtered edit is re-queued', async () => {
    const { student, enrolment, coach } = await setup();
    const r = (await post(student, { enrolmentId: enrolment.id, stars: 3, body: 'ok' }).expect(201)).body;
    const e = await ctx.http().patch(`/v1/reviews/${r.id}`).set(student.auth).send({ stars: 5, tags: ['SAFE'] }).expect(200);
    expectContract(e, '/reviews/{reviewId}', 'patch');
    expect(e.body).toMatchObject({ stars: 5, tags: ['SAFE'], body: 'ok', status: 'PUBLISHED' });
    expectProblem(await ctx.http().patch(`/v1/reviews/${r.id}`).set(coach.auth).send({ stars: 1 }), 404, 'NOT_FOUND');
    expect((await ctx.http().patch(`/v1/reviews/${r.id}`).set(student.auth).send({ body: 'so f u c k mess' }).expect(200)).body.status).toBe('FLAGGED');
    ctx.clock.freeze(new Date(Date.now() + 8 * 86_400_000));
    try { expectProblem(await ctx.http().patch(`/v1/reviews/${r.id}`).set(student.auth).send({ stars: 2 }), 409, 'CONFLICT'); } finally { ctx.clock.unfreeze(); }
  });

  it('coach reply once (<=300, respectful); only the reviewed coach', async () => {
    const { coach, student, enrolment } = await setup();
    const r = (await post(student, { enrolmentId: enrolment.id, stars: 5 }).expect(201)).body;
    const reply = (who: any, body: any) => ctx.http().post(`/v1/reviews/${r.id}/reply`).set(who.auth).send(body);
    expectProblem(await reply(student, { body: 'thanks' }), 403, 'FORBIDDEN');
    expectProblem(await reply(await makeVenueCoach(ctx), { body: 'thanks' }), 404, 'NOT_FOUND');
    expectProblem(await reply(coach, { body: 'x'.repeat(301) }), 400, 'VALIDATION_FAILED');
    expectProblem(await reply(coach, { body: 'you bitch' }), 422, 'VALIDATION_FAILED');
    const ok = await reply(coach, { body: 'Thank you Sneha!' }).expect(200);
    expectContract(ok, '/reviews/{reviewId}/reply', 'post');
    expect(ok.body.coachReply).toBe('Thank you Sneha!');
    expectProblem(await reply(coach, { body: 'again' }), 409, 'CONFLICT');
    expect((await publicList(student, coach.coachId)).body.items[0].coachReply).toBe('Thank you Sneha!');
  });

  it('reports: a coach reports a review, admin sees and resolves it; hiding the review closes it', async () => {
    const { coach, student, enrolment } = await setup();
    const admin = await makeAdmin(ctx);
    const r = (await post(student, { enrolmentId: enrolment.id, stars: 1, body: 'unfair' }).expect(201)).body;
    await ctx.http().post('/v1/reports').set(coach.auth).send({ targetType: 'REVIEW', targetId: r.id, reason: 'Never attended' }).expect(201);
    const list = await ctx.http().get('/v1/admin/reports?status=OPEN').set(admin.auth).expect(200);
    expectContract(list, '/admin/reports', 'get');
    const rep = list.body.find((x: any) => x.targetId === r.id);
    expect(rep).toMatchObject({ targetType: 'REVIEW', status: 'OPEN', reason: 'Never attended' });
    const done = await ctx.http().post(`/v1/admin/reports/${rep.id}/resolve`).set(admin.auth).send({ status: 'DISMISSED', note: 'Verified attendance' }).expect(204);
    expectContract(done, '/admin/reports/{reportId}/resolve', 'post');
    expect((await ctx.prisma.reports.findUniqueOrThrow({ where: { id: rep.id } })).status).toBe('DISMISSED');
    expectProblem(await ctx.http().post(`/v1/admin/reports/${rep.id}/resolve`).set(admin.auth).send({ status: 'ACTIONED' }), 409, 'CONFLICT');
    expectProblem(await ctx.http().post(`/v1/admin/reports/${rep.id}/resolve`).set(coach.auth).send({ status: 'ACTIONED' }), 403, 'FORBIDDEN');
    // a second report closed by moderation
    await ctx.http().post('/v1/reports').set(coach.auth).send({ targetType: 'REVIEW', targetId: r.id, reason: 'Abusive' }).expect(201);
    await ctx.http().post(`/v1/admin/reviews/${r.id}/moderate`).set(admin.auth).send({ status: 'HIDDEN' }).expect(200);
    const after = (await ctx.http().get('/v1/admin/reports?status=ACTIONED').set(admin.auth)).body;
    expect(after.some((x: any) => x.targetId === r.id && x.reason === 'Abusive')).toBe(true);
  });

  it('job: one review prompt per enrolment after the 4th attended session', async () => {
    const { batch, student, enrolment } = await setup(3);
    const sent: string[] = []; const svc = ctx.app.get(NotificationsService); const orig = svc.notify.bind(svc);
    jest.spyOn(svc, 'notify').mockImplementation(async (x: any) => { sent.push(`${x.userId}:${x.event}`); return orig(x); });
    try {
      const job = ctx.app.get(ReviewsService);
      expect(await job.promptDue({ batchId: batch.id })).toBe(0);
      const s4 = await ctx.prisma.sessions.findMany({ where: { batch_id: batch.id }, orderBy: { starts_at: 'asc' }, skip: 3, take: 1 });
      await ctx.prisma.attendance.create({ data: { session_id: s4[0].id, player_id: student.playerId, status: 'PRESENT', source: 'COACH', marked_at: new Date() } });
      await ctx.redis.client.del(`rvprompt:${enrolment.id}`);
      expect(await job.promptDue({ batchId: batch.id })).toBe(1);
      expect(sent).toContain(`${student.userId}:REVIEW_PROMPT`);
      expect(await job.promptDue({ batchId: batch.id })).toBe(0);
      await post(student, { enrolmentId: enrolment.id, stars: 5 }).expect(201);
      await ctx.redis.client.del(`rvprompt:${enrolment.id}`);
      expect(await job.promptDue({ batchId: batch.id })).toBe(0); // reviewed: no prompt
    } finally { jest.restoreAllMocks(); }
  });
});

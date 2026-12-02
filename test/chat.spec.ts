import { batchBody, createTestApp, login, makeChild, makeParent, makeVenueCoach, TestCtx, upload, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('chat: threads, messages, masking (BR-50), relationship rules (BR-03/42), first response, report and block', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const key = () => `chat-key-${Date.now()}-${n++}`;
  const coachOf = async (name = 'Ravi Kumar') => { const c = await makeVenueCoach(ctx, name); await verifyCoach(ctx, c.coachId); await ctx.prisma.coaches.update({ where: { id: c.coachId }, data: { police_verified: true } }); return c; };
  const student = async (first = 'Sneha') => {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: first, lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    await ctx.http().patch('/v1/me').set(s.auth).send({ name: `${first} Menon` });
    return { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
  };
  const start = (who: any, body: any) => ctx.http().post('/v1/chat/threads').set(who.auth).send(body);
  const say = (who: any, tid: string, body: any) => ctx.http().post(`/v1/chat/threads/${tid}/messages`).set(who.auth).send(body);
  const enrol = async (who: any, coach: any, playerId: string) => {
    const b = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, feePaise: 0 })).expect(201)).body;
    await ctx.http().post('/v1/enrolments').set(who.auth).set('Idempotency-Key', key()).send({ batchId: b.id, playerId, plan: 'MONTHLY' }).expect(201);
  };

  it('starting a thread is idempotent; unknown, unverified or own coach is refused', async () => {
    const coach = await coachOf('Meera Nair'); const s = await student();
    const r = await start(s, { coachId: coach.coachId, sportCode: 'VOLLEYBALL' }).expect(201);
    expectContract(r, '/chat/threads', 'post');
    expect(r.body).toMatchObject({ counterpart: { name: 'Meera Nair', initials: 'MN', role: 'COACH' }, sportCode: 'VOLLEYBALL', lastMessage: null, unread: 0, blocked: false });
    const again = await start(s, { coachId: coach.coachId }).expect(201);
    expect(again.body.id).toBe(r.body.id);
    expectProblem(await start(s, { coachId: '0190a000-0000-7000-8000-000000000001' }), 404, 'NOT_FOUND');
    const draft = await makeVenueCoach(ctx); // never verified
    expectProblem(await start(s, { coachId: draft.coachId }), 404, 'NOT_FOUND');
    expectProblem(await start(coach, { coachId: coach.coachId }), 422, 'VALIDATION_FAILED');
    expectProblem(await start(s, {}), 400, 'VALIDATION_FAILED');
    expectProblem(await start(s, { coachId: coach.coachId, memberUserId: s.userId }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/chat/threads').send({ coachId: coach.coachId }), 401, 'UNAUTHORIZED');
  });

  it('BR-50: the first message of an unbooked enquirer has contact details masked; later ones and booked members are not', async () => {
    const coach = await coachOf(); const s = await student();
    const t = (await start(s, { coachId: coach.coachId }).expect(201)).body;
    const m1 = await say(s, t.id, { body: 'Hi, call me on 98765 43210 or see www.mysite.in' }).expect(201);
    expectContract(m1, '/chat/threads/{threadId}/messages', 'post');
    expect(m1.body).toMatchObject({ mine: true, masked: true, imageUrl: null });
    expect(m1.body.body).toContain('[Share contact after booking]');
    expect(m1.body.body).not.toMatch(/\d{5}/);
    const m2 = await say(s, t.id, { body: 'Is 5 pm on Saturday possible?' }).expect(201);
    expect(m2.body.masked).toBe(false);
    // coach reply: coach's first message to an unbooked member is masked too
    const m3 = await say(coach, t.id, { body: 'Sure. WhatsApp me at +91 90000 11111' }).expect(201);
    expect(m3.body.masked).toBe(true);
    // booked members are free to share
    const booked = await student('Bina'); await enrol(booked, coach, booked.playerId);
    const t2 = (await start(booked, { coachId: coach.coachId }).expect(201)).body;
    expect((await say(booked, t2.id, { body: 'My number is 9876543210' }).expect(201)).body.masked).toBe(false);
    expectProblem(await say(s, t.id, { body: '   ' }), 400, 'VALIDATION_FAILED');
    expectProblem(await say(s, t.id, {}), 400, 'VALIDATION_FAILED');
    expectProblem(await say(s, t.id, { body: 'x'.repeat(2001) }), 400, 'VALIDATION_FAILED');
  });

  it('messages: newest first with cursors, unread badges, read receipts, first response is recorded once', async () => {
    const coach = await coachOf(); const s = await student();
    const t = (await start(s, { coachId: coach.coachId }).expect(201)).body;
    for (const b of ['one', 'two', 'three']) await say(s, t.id, { body: b }).expect(201);
    const thread = () => ctx.prisma.chat_threads.findUniqueOrThrow({ where: { id: t.id } });
    expect((await thread()).first_response_at).toBeNull();
    const l0 = await ctx.http().get('/v1/chat/threads').set(coach.auth).expect(200);
    expectContract(l0, '/chat/threads', 'get');
    expect(l0.body.items[0]).toMatchObject({ id: t.id, unread: 3, lastMessage: 'three', counterpart: { name: 'Sneha Menon', role: 'STUDENT' } });
    await say(coach, t.id, { body: 'Hello Sneha' }).expect(201);
    const fr = (await thread()).first_response_at; expect(fr).not.toBeNull();
    await say(coach, t.id, { body: 'See you' }).expect(201);
    expect((await thread()).first_response_at!.getTime()).toBe(fr!.getTime());
    const p1 = await ctx.http().get(`/v1/chat/threads/${t.id}/messages?limit=2`).set(s.auth).expect(200);
    expectContract(p1, '/chat/threads/{threadId}/messages', 'get');
    expect(p1.body.items.map((m: any) => [m.body, m.mine])).toEqual([['See you', false], ['Hello Sneha', false]]);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await ctx.http().get(`/v1/chat/threads/${t.id}/messages?limit=10&cursor=${p1.body.nextCursor}`).set(s.auth).expect(200);
    expect(p2.body.items.map((m: any) => m.body)).toEqual(['three', 'two', 'one']);
    expect(p2.body.nextCursor).toBeNull();
    expect((await ctx.http().get('/v1/chat/threads').set(s.auth)).body.items.find((x: any) => x.id === t.id).unread).toBe(2);
    await ctx.http().post(`/v1/chat/threads/${t.id}/read`).set(s.auth).expect(204);
    expect((await ctx.http().get('/v1/chat/threads').set(s.auth)).body.items.find((x: any) => x.id === t.id).unread).toBe(0);
    const seen = (await ctx.http().get(`/v1/chat/threads/${t.id}/messages`).set(coach.auth)).body.items;
    expect(seen.find((m: any) => m.body === 'See you').readAt).not.toBeNull(); // the student read the coach's messages
    expect(seen.find((m: any) => m.body === 'one').readAt).toBeNull(); // the coach has not opened the thread's read endpoint
    expectProblem(await ctx.http().get(`/v1/chat/threads/${t.id}/messages`).set((await student('Zed')).auth), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().post(`/v1/chat/threads/${t.id}/read`).set((await coachOf()).auth), 404, 'NOT_FOUND');
    const lim = await ctx.http().get('/v1/chat/threads?limit=1').set(s.auth).expect(200);
    expect(lim.body.items).toHaveLength(1);
  });

  it('BR-03/BR-42: a coach may only open a chat with the parent of a related child; the child has no chat', async () => {
    const coach = await coachOf(); const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    await ctx.http().patch('/v1/me').set(parent.auth).send({ name: 'Priya Sharma' });
    expectProblem(await start(coach, { memberUserId: parent.userId }), 404, 'NOT_FOUND'); // no relationship yet
    await enrol(parent, coach, kid.id);
    const r = await start(coach, { memberUserId: parent.userId }).expect(201);
    expect(r.body.counterpart).toMatchObject({ name: 'Priya Sharma', initials: 'PS', role: 'PARENT' });
    expect(JSON.stringify(r.body)).not.toContain('+91');
    // the thread is the same one the parent would open
    expect((await start(parent, { coachId: coach.coachId }).expect(201)).body.id).toBe(r.body.id);
    // a plain member cannot start with memberUserId
    expectProblem(await start(await student(), { memberUserId: parent.userId }), 403, 'FORBIDDEN');
    expectProblem(await start(coach, { memberUserId: coach.userId }), 404, 'NOT_FOUND');
  });

  it('images: only own CHAT_IMAGE jpeg/png uploads; shown as imageUrl', async () => {
    const coach = await coachOf(); const s = await student();
    const t = (await start(s, { coachId: coach.coachId }).expect(201)).body;
    const k = await upload(ctx, s.auth, 'CHAT_IMAGE', 'image/jpeg');
    const ok = await say(s, t.id, { imageKey: k }).expect(201);
    expect(ok.body.imageUrl).toMatch(/^http/); expect(ok.body.body).toBeNull();
    expect((await ctx.http().get('/v1/chat/threads').set(s.auth)).body.items.find((x: any) => x.id === t.id).lastMessage).toBe('[image]');
    expectProblem(await say(s, t.id, { imageKey: 'nope/none.png' }), 422, 'VALIDATION_FAILED');
    expectProblem(await say(s, t.id, { imageKey: await upload(ctx, s.auth, 'AVATAR') }), 422, 'VALIDATION_FAILED'); // wrong purpose
    await ctx.prisma.uploads.create({ data: { key: `chat/pdf-${key()}`, owner_user_id: s.userId, purpose: 'CHAT_IMAGE', content_type: 'application/pdf', size_bytes: 1000 } });
    const pdf = (await ctx.prisma.uploads.findFirstOrThrow({ where: { owner_user_id: s.userId, content_type: 'application/pdf' } })).key;
    expectProblem(await say(s, t.id, { imageKey: pdf }), 422, 'VALIDATION_FAILED');
    expectProblem(await say(coach, t.id, { imageKey: k }), 422, 'VALIDATION_FAILED'); // somebody else's key
    await ctx.prisma.uploads.update({ where: { key: k }, data: { size_bytes: 6 * 1024 * 1024 } });
    expectProblem(await say(s, t.id, { imageKey: k }), 422, 'VALIDATION_FAILED');
  });

  it('report and block: reporting a thread blocks it for both sides; other reports are stored', async () => {
    const coach = await coachOf(); const s = await student();
    const t = (await start(s, { coachId: coach.coachId }).expect(201)).body;
    await say(coach, t.id, { body: 'hello' }).expect(201);
    const outsider = await student('Out');
    expectProblem(await ctx.http().post('/v1/reports').set(outsider.auth).send({ targetType: 'CHAT_THREAD', targetId: t.id, reason: 'spam' }), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().post('/v1/reports').set(s.auth).send({ targetType: 'CHAT_THREAD', targetId: t.id }), 400, 'VALIDATION_FAILED');
    const r = await ctx.http().post('/v1/reports').set(s.auth).send({ targetType: 'CHAT_THREAD', targetId: t.id, reason: 'Abusive language' }).expect(201);
    expectContract(r, '/reports', 'post');
    expect(await ctx.prisma.reports.count({ where: { reporter_user_id: s.userId, target_id: t.id } })).toBe(1);
    expectProblem(await say(coach, t.id, { body: 'still there?' }), 403, 'FORBIDDEN');
    expectProblem(await say(s, t.id, { body: 'hi' }), 403, 'FORBIDDEN');
    expect((await ctx.http().get('/v1/chat/threads').set(coach.auth)).body.items.find((x: any) => x.id === t.id).blocked).toBe(true);
    expect((await ctx.http().get(`/v1/chat/threads/${t.id}/messages`).set(s.auth).expect(200)).body.items).toHaveLength(1); // history stays readable
    await ctx.http().post('/v1/reports').set(s.auth).send({ targetType: 'COACH', targetId: coach.coachId, reason: 'Rude' }).expect(201);
    expectProblem(await ctx.http().post('/v1/reports').set(s.auth).send({ targetType: 'USER', targetId: '0190a000-0000-7000-8000-000000000001', reason: 'Rude' }), 404, 'NOT_FOUND');
  });
});

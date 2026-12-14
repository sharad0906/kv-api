import { createTestApp, login, makeAdmin, makeChild, makeParent, makeVenueCoach, verifyCoach, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { DpdpService } from '../src/modules/dpdp/dpdp.service';
import { TeensService } from '../src/modules/teens/teens.service';

describe('U18 teen logins with parent consent (D-203..D-208)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });
  const S = '/v1';
  const teenDob = () => `${new Date().getUTCFullYear() - 15}-03-10`;
  const consents = { textVersion: '2026-12-teen-1', consents: [{ type: 'DATA_PROCESSING', granted: true }] };

  async function pendingTeen(name = 'Tara') {
    const s = await login(ctx);
    const r = await ctx.http().post(`${S}/me/age-check`).set(s.auth).send({ over18: false, dob: teenDob(), firstName: name }).expect(200);
    return { ...s, userId: r.body.id as string, me: r.body };
  }
  async function invite(teen: { auth: any; phone: string }, parent: { phone: string }) {
    await ctx.http().post(`${S}/me/teen/parent-invite`).set(teen.auth).send({ parentPhone: parent.phone }).expect(201);
    const u = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${teen.phone}` } });
    return (await ctx.prisma.parent_link_invites.findFirstOrThrow({ where: { teen_user_id: u.id, status: 'PENDING' } })).token;
  }
  async function activeTeen(name = 'Tara') {
    const teen = await pendingTeen(name); const parent = await makeParent(ctx);
    const token = await invite(teen, parent);
    await ctx.http().post(`${S}/parents/invites/${token}/approve`).set(parent.auth).send(consents).expect(200);
    return { teen, parent };
  }

  it('age check: adult, mismatch, under 13 stores nothing, 13-17 becomes TEEN_PENDING', async () => {
    const a = await login(ctx);
    expect((await ctx.http().post(`${S}/me/age-check`).set(a.auth).send({ over18: true }).expect(200)).body.ageStatus).toBe('ADULT');
    expectProblem(await ctx.http().post(`${S}/me/age-check`).set(a.auth).send({ over18: true, dob: teenDob() }), 422, 'VALIDATION_FAILED');
    const k = await login(ctx);
    expectProblem(await ctx.http().post(`${S}/me/age-check`).set(k.auth).send({ over18: false, dob: `${new Date().getUTCFullYear() - 11}-01-01`, firstName: 'Kid' }), 422, 'AGE_UNDER_13');
    expect(await ctx.prisma.players.count({ where: { owner_user_id: (await ctx.http().get(`${S}/me`).set(k.auth)).body.id } })).toBe(0);
    const t = await pendingTeen();
    expect(t.me).toMatchObject({ ageStatus: 'TEEN_PENDING', parentLinked: false });
    expectProblem(await ctx.http().post(`${S}/me/age-check`).set(t.auth).send({ over18: true }), 409, 'CONFLICT');
    const adult = await login(ctx);
    expectProblem(await ctx.http().post(`${S}/me/roles`).set(adult.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'T', lastName: 'R', dob: teenDob(), gender: 'MALE' } }), 422, 'AGE_CHECK_REQUIRED');
  });

  it('consent is server-enforced: a pending teen reaches nothing but onboarding', async () => {
    const t = await pendingTeen();
    await ctx.http().get(`${S}/me`).set(t.auth).expect(200);
    expectProblem(await ctx.http().get(`${S}/chat/threads`).set(t.auth), 403, 'CONSENT_REQUIRED');
    expectProblem(await ctx.http().post(`${S}/sessions`).set(t.auth).send({ name: 'x', sportCode: 'BADMINTON' }), 403, 'CONSENT_REQUIRED');
    expectProblem(await ctx.http().post(`${S}/me/roles`).set(t.auth).send({ role: 'COACH' }), 403, 'CONSENT_REQUIRED');
  });

  it('parent approval needs the invited number, KYC and DATA_PROCESSING; expiry; one use', async () => {
    const teen = await pendingTeen(); const parent = await makeParent(ctx);
    const token = await invite(teen, parent);
    const other = await makeParent(ctx);
    expectProblem(await ctx.http().get(`${S}/parents/invites/${token}`).set(other.auth), 404, 'NOT_FOUND');
    const v = await ctx.http().get(`${S}/parents/invites/${token}`).set(parent.auth).expect(200);
    expectContract(v, '/parents/invites/{token}', 'get'); expect(v.body.teen).toMatchObject({ firstName: 'Tara', age: 15 });
    const nokyc = await login(ctx); const t2 = await pendingTeen('Nik'); const tk2 = await invite(t2, nokyc);
    expectProblem(await ctx.http().post(`${S}/parents/invites/${tk2}/approve`).set(nokyc.auth).send(consents), 403, 'KYC_REQUIRED');
    expectProblem(await ctx.http().post(`${S}/parents/invites/${token}/approve`).set(parent.auth).send({ textVersion: 'v', consents: [{ type: 'DATA_PROCESSING', granted: false }] }), 422, 'CONSENT_REQUIRED');
    expect((await ctx.http().get(`${S}/me`).set(teen.auth)).body.ageStatus).toBe('TEEN_PENDING');
    const ok = await ctx.http().post(`${S}/parents/invites/${token}/approve`).set(parent.auth).send(consents).expect(200);
    expectContract(ok, '/parents/invites/{token}/approve', 'post');
    const me = (await ctx.http().get(`${S}/me`).set(teen.auth)).body;
    expect(me).toMatchObject({ ageStatus: 'TEEN_ACTIVE', parentLinked: true });
    await ctx.http().get(`${S}/chat/threads`).set(teen.auth).expect(200);
    expect(await ctx.prisma.consents.count({ where: { player_id: ok.body.playerId, parent_user_id: parent.userId, type: 'DATA_PROCESSING', granted: true } })).toBe(1);
    expectProblem(await ctx.http().post(`${S}/parents/invites/${token}/approve`).set(parent.auth).send(consents), 410, 'INVITE_EXPIRED');
    const teens = await ctx.http().get(`${S}/me/teens`).set(parent.auth).expect(200); expectContract(teens, '/me/teens', 'get');
    expect(teens.body[0]).toMatchObject({ status: 'ACTIVE', ageStatus: 'TEEN_ACTIVE' });
    // expiry by the job
    const t3 = await pendingTeen('Old'); const p3 = await makeParent(ctx); const tk3 = await invite(t3, p3);
    await ctx.prisma.parent_link_invites.update({ where: { token: tk3 }, data: { expires_at: new Date(Date.now() - 1000) } });
    expectProblem(await ctx.http().get(`${S}/parents/invites/${tk3}`).set(p3.auth), 410, 'INVITE_EXPIRED');
    expect(await ctx.app.get(TeensService).expireInvites()).toBeGreaterThanOrEqual(1);
    expect((await ctx.prisma.parent_link_invites.findUniqueOrThrow({ where: { token: tk3 } })).status).toBe('EXPIRED');
  });

  it('teen guards: no payments, no adult sign-ups, no self-reported contact leak in stats', async () => {
    const { teen } = await activeTeen();
    expectProblem(await ctx.http().post(`${S}/payments/orders`).set(teen.auth).send({}), 403, 'TEEN_RESTRICTED');
    expectProblem(await ctx.http().post(`${S}/coach/profile`).set(teen.auth).send({ displayName: 'x' }), 403, 'TEEN_RESTRICTED');
    expectProblem(await ctx.http().post(`${S}/me/roles`).set(teen.auth).send({ role: 'COACH' }), 403, 'TEEN_RESTRICTED');
    const pid = (await ctx.http().get(`${S}/me`).set(teen.auth)).body.players[0].id;
    const c = await ctx.http().get(`${S}/players/${pid}/career?sportCode=BADMINTON`).set(teen.auth).expect(200);
    expect(c.body.userId).toBeNull();
  });

  it('chat with a teen includes the parent; both can read and reply', async () => {
    const { teen, parent } = await activeTeen(); const coach = await makeVenueCoach(ctx); await verifyCoach(ctx, coach.coachId);
    const th = await ctx.http().post(`${S}/chat/threads`).set(teen.auth).send({ coachId: coach.coachId }).expect(201);
    const row = await ctx.prisma.chat_threads.findUniqueOrThrow({ where: { id: th.body.id } });
    expect(row.member_user_id).toBe(parent.userId); expect(row.participant_user_ids).toEqual([teen.userId]);
    await ctx.http().post(`${S}/chat/threads/${th.body.id}/messages`).set(teen.auth).send({ body: 'hello coach' }).expect(201);
    await ctx.http().post(`${S}/chat/threads/${th.body.id}/messages`).set(coach.auth).send({ body: 'hi' }).expect(201);
    expect((await ctx.http().get(`${S}/chat/threads/${th.body.id}/messages`).set(parent.auth).expect(200)).body.items).toHaveLength(2);
    expect((await ctx.http().get(`${S}/chat/threads`).set(teen.auth).expect(200)).body.items.map((x: any) => x.id)).toContain(th.body.id);
    const stranger = await login(ctx);
    await ctx.http().get(`${S}/chat/threads/${th.body.id}/messages`).set(stranger.auth).expect(404);
  });

  it('follow: a teen only by accepted session members; contact requests go to the parent', async () => {
    const { teen, parent } = await activeTeen();
    const adult = await login(ctx);
    const ar = await ctx.http().post(`${S}/me/roles`).set(adult.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Asha', lastName: 'Rao', dob: '1996-02-02', gender: 'FEMALE' } }).expect(201);
    const adultId = ar.body.id as string;
    expectProblem(await ctx.http().post(`${S}/users/${teen.userId}/follow`).set(adult.auth), 404, 'NOT_FOUND');
    const ses = await ctx.http().post(`${S}/sessions`).set(adult.auth).send({ name: 'Sunday', sportCode: 'BADMINTON', venue: 'Court' }).expect(201);
    await ctx.http().post(`${S}/sessions/${ses.body.id}/members`).set(adult.auth).send({ userId: teen.userId }).expect(201);
    await ctx.http().patch(`${S}/sessions/${ses.body.id}/members/${teen.userId}`).set(teen.auth).send({ accept: true }).expect(200);
    await ctx.http().post(`${S}/users/${teen.userId}/follow`).set(adult.auth).expect(201);
    expect(adultId).toBeTruthy();
    // selector request
    const sel = await login(ctx); const admin = await makeAdmin(ctx);
    const ap = await ctx.http().post(`${S}/selector/apply`).set(sel.auth).send({ orgName: 'District' }).expect(201);
    await ctx.http().post(`${S}/admin/selectors/${ap.body.userId}/verify`).set(admin.auth).send({ approve: true }).expect(200);
    const pid = (await ctx.http().get(`${S}/me`).set(teen.auth)).body.players[0].id;
    await ctx.prisma.consents.createMany({ data: [{ id: crypto.randomUUID(), player_id: pid, parent_user_id: parent.userId, type: 'LEADERBOARD_PUBLIC', granted: true, text_version: 'v', method: 'T' }] });
    const r = await ctx.http().post(`${S}/selector/contact-requests`).set(sel.auth).send({ playerId: pid }).expect(201);
    expect((await ctx.http().get(`${S}/me/contact-requests`).set(teen.auth).expect(200)).body).toEqual([]);
    expectProblem(await ctx.http().post(`${S}/contact-requests/${r.body.id}/respond`).set(teen.auth).send({ accept: true }), 403, 'TEEN_RESTRICTED');
    expect((await ctx.http().get(`${S}/me/contact-requests`).set(parent.auth).expect(200)).body).toHaveLength(1);
    await ctx.http().post(`${S}/contact-requests/${r.body.id}/respond`).set(parent.auth).send({ accept: true }).expect(200);
    const mine = await ctx.http().get(`${S}/selector/contact-requests`).set(sel.auth).expect(200);
    expect(mine.body[0].contactPhone).toBe(`+91${parent.phone}`);
  });

  it('revoke freezes the teen at once and purges after 30 days', async () => {
    const { teen, parent } = await activeTeen();
    await ctx.http().delete(`${S}/parents/links/${teen.userId}`).set(parent.auth).expect(204);
    expect((await ctx.http().get(`${S}/me`).set(teen.auth)).body.ageStatus).toBe('TEEN_SUSPENDED');
    expectProblem(await ctx.http().get(`${S}/chat/threads`).set(teen.auth), 403, 'CONSENT_REQUIRED');
    const dpdp = ctx.app.get(DpdpService);
    expect(await dpdp.purgeDue({ userId: teen.userId })).toEqual({ accounts: 0, children: 0 });
    await ctx.prisma.parent_links.updateMany({ where: { teen_user_id: teen.userId }, data: { revoked_at: new Date(Date.now() - 31 * 86_400_000) } });
    expect(await dpdp.purgeDue({ userId: teen.userId })).toEqual({ accounts: 1, children: 1 });
    expect((await ctx.prisma.users.findUniqueOrThrow({ where: { id: teen.userId } })).phone_e164.startsWith('X')).toBe(true);
  });

  it('give-login attaches an existing managed child; 18th birthday converts to adult', async () => {
    const parent = await makeParent(ctx);
    const kid = await makeChild(ctx, parent, { dob: teenDob(), firstName: 'Ishaan' });
    const phone = (await login(ctx)).phone; // a fresh number to use for the teen
    const teen = await login(ctx, phone);
    expectProblem(await ctx.http().post(`${S}/players/${kid.id}/give-login`).set((await login(ctx)).auth).send({ phone }), 404, 'NOT_FOUND');
    const g = await ctx.http().post(`${S}/players/${kid.id}/give-login`).set(parent.auth).send({ phone }).expect(201); expectContract(g, '/players/{playerId}/give-login', 'post');
    const token = (await ctx.prisma.parent_link_invites.findFirstOrThrow({ where: { player_id: kid.id, status: 'PENDING' } })).token;
    const c = await ctx.http().post(`${S}/me/teen/claim-login`).set(teen.auth).send({ token }).expect(200);
    expect(c.body).toMatchObject({ playerId: kid.id, status: 'ACTIVE' });
    const me = (await ctx.http().get(`${S}/me`).set(teen.auth)).body;
    expect(me).toMatchObject({ ageStatus: 'TEEN_ACTIVE', parentLinked: true }); expect(me.players[0].id).toBe(kid.id);
    // birthday
    await ctx.prisma.players.update({ where: { id: kid.id }, data: { dob: new Date(`${new Date().getUTCFullYear() - 19}-01-01T00:00:00Z`) } });
    expect((await ctx.app.get(TeensService).birthdays()).converted).toBeGreaterThanOrEqual(1);
    expect((await ctx.http().get(`${S}/me`).set(teen.auth)).body).toMatchObject({ ageStatus: 'ADULT', parentLinked: false });
    expect((await ctx.prisma.parent_links.findFirstOrThrow({ where: { teen_user_id: me.id } })).status).toBe('ENDED');
  });
});

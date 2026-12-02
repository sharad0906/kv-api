import { batchBody, createTestApp, login, makeChild, makeParent, makeVenueCoach, TestCtx } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { MockPushSender, MockSmsSender, MockWhatsAppSender } from '../src/adapters/mock-senders';
import { NOTIFICATIONS_QUEUE, NotificationsService } from '../src/modules/notifications/notifications.service';

describe('notifications: channels, prefs, quiet hours, inbox, reminders (PRD §10, BE-28)', () => {
  let ctx: TestCtx; let svc: NotificationsService; let push: MockPushSender; let sms: MockSmsSender; let wa: MockWhatsAppSender;
  beforeAll(async () => {
    ctx = await createTestApp();
    svc = ctx.app.get(NotificationsService); push = ctx.app.get(MockPushSender); sms = ctx.app.get(MockSmsSender); wa = ctx.app.get(MockWhatsAppSender);
  });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });

  const noon = () => { const d = new Date(); ctx.clock.freeze(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 6, 30))); }; // 12:00 IST tomorrow
  const night = () => { const d = new Date(); ctx.clock.freeze(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 17, 30))); }; // 23:00 IST tomorrow
  async function userWithDevice() {
    const s = await login(ctx);
    const u = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${s.phone}` } });
    const token = `tok-${u.id}`;
    await ctx.http().post('/v1/me/devices').set(s.auth).send({ platform: 'android', pushToken: token }).expect(204);
    return { ...s, userId: u.id, token };
  }

  it('push + SMS + inbox for a verification decision; WhatsApp only with opt-in', async () => {
    noon();
    const u = await userWithDevice();
    const r = await svc.notify({ userId: u.userId, event: 'COACH_VERIFIED', title: 'You are verified', body: 'Welcome' });
    expect(r.sent.sort()).toEqual(['INBOX', 'PUSH', 'SMS']);
    expect(push.outbox.some((o) => o.tokens.includes(u.token) && o.msg.title === 'You are verified')).toBe(true);
    expect(sms.outbox.some((o) => o.phoneE164 === `+91${u.phone}` && o.templateId === 'KV_COACH_VERIFIED')).toBe(true);
    const wa0 = wa.outbox.length;
    await svc.notify({ userId: u.userId, event: 'RENEWAL_DUE', title: 'Renewal due', body: 'x' });
    expect(wa.outbox.length).toBe(wa0); // not opted in
    await ctx.http().patch('/v1/me').set(u.auth).send({ whatsappOptIn: true }).expect(200);
    await svc.notify({ userId: u.userId, event: 'RENEWAL_DUE', title: 'Renewal due', body: 'x' });
    expect(wa.outbox.length).toBe(wa0 + 1);
  });

  it('inbox: GET /notifications newest first with cursor, unread count, read-all', async () => {
    noon();
    const u = await userWithDevice();
    for (let i = 0; i < 3; i++) { ctx.clock.advance(1000); await svc.notify({ userId: u.userId, event: 'BADGE_EARNED', title: `Badge ${i}`, body: 'b' }); }
    expect((await ctx.http().get('/v1/me').set(u.auth)).body.unreadNotifications).toBe(3);
    const p1 = await ctx.http().get('/v1/notifications?limit=2').set(u.auth).expect(200);
    expectContract(p1, '/notifications', 'get');
    expect(p1.body.items.map((i: any) => i.title)).toEqual(['Badge 2', 'Badge 1']);
    const p2 = await ctx.http().get(`/v1/notifications?limit=2&cursor=${p1.body.nextCursor}`).set(u.auth).expect(200);
    expect(p2.body.items.map((i: any) => i.title)).toEqual(['Badge 0']);
    expect(p2.body.nextCursor).toBeNull();
    await ctx.http().post('/v1/notifications/read-all').set(u.auth).expect(204);
    expect((await ctx.http().get('/v1/me').set(u.auth)).body.unreadNotifications).toBe(0);
    expect((await ctx.http().get('/v1/notifications').set(u.auth)).body.items.every((i: any) => i.readAt)).toBe(true);
    const other = await login(ctx);
    expect((await ctx.http().get('/v1/notifications').set(other.auth)).body.items).toEqual([]);
    expectProblem(await ctx.http().get('/v1/notifications?limit=99').set(u.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get('/v1/notifications'), 401, 'UNAUTHORIZED');
  });

  it('prefs: defaults, update; muted category keeps inbox only; transactional events ignore prefs; marketing is opt-in', async () => {
    noon();
    const u = await userWithDevice();
    const prefs = await ctx.http().get('/v1/me/notification-prefs').set(u.auth).expect(200);
    expectContract(prefs, '/me/notification-prefs', 'get');
    expect(prefs.body).toHaveLength(6);
    expect(prefs.body.find((p: any) => p.category === 'MARKETING').enabled).toBe(false);
    expect(prefs.body.find((p: any) => p.category === 'ATTENDANCE').enabled).toBe(true);
    await ctx.http().put('/v1/me/notification-prefs').set(u.auth).send([{ category: 'PAYMENTS', enabled: false }, { category: 'MARKETING', enabled: true }]).expect(204);
    expectProblem(await ctx.http().put('/v1/me/notification-prefs').set(u.auth).send([{ category: 'NOPE', enabled: true }]), 400, 'VALIDATION_FAILED');
    const after = (await ctx.http().get('/v1/me/notification-prefs').set(u.auth)).body;
    expect(after.find((p: any) => p.category === 'PAYMENTS').enabled).toBe(false);
    const before = push.outbox.length;
    const r = await svc.notify({ userId: u.userId, event: 'PAYMENT_SUCCESS', title: 'Paid', body: 'ok' });
    expect(r.sent).toEqual(['INBOX']);
    expect(push.outbox.length).toBe(before);
    const t = await svc.notify({ userId: u.userId, event: 'COACH_REJECTED', title: 'Rejected', body: 'r' }); // category null: always delivered
    expect(t.sent).toContain('PUSH');
    const off = await login(ctx); // marketing default off -> nothing at all
    const offUser = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${off.phone}` } });
    TEMPLATES_MARKETING();
    const m = await svc.notify({ userId: offUser.id, event: 'PROMO_TEST', title: 'Promo', body: 'p' });
    expect(m.skipped).toBe(true);
    function TEMPLATES_MARKETING() { require('../src/modules/notifications/templates').TEMPLATES.PROMO_TEST = { channels: ['PUSH', 'INBOX'], category: 'MARKETING' }; }
  });

  it('quiet hours: push deferred to 07:30 via a delayed job; SMS and inbox still immediate; OTP-style/same-day cancellations exempt', async () => {
    night();
    const u = await userWithDevice();
    const q = ctx.app.get((await import('../src/jobs/queues')).QueueService).queue(NOTIFICATIONS_QUEUE);
    const before = push.outbox.length;
    const r = await svc.notify({ userId: u.userId, event: 'COACH_VERIFIED', title: 'Verified at night', body: 'b' });
    expect(r.sent.sort()).toEqual(['INBOX', 'SMS']);
    expect(r.deferred).toEqual(['PUSH']);
    expect(push.outbox.length).toBe(before);
    const jobs = await q.getDelayed();
    const job = jobs.find((j) => j.data.userId === u.userId);
    expect(job).toBeTruthy();
    expect(job!.opts.delay).toBeGreaterThan(8 * 3600_000 - 60_000); // 23:00 -> 07:30 = 8.5 h
    expect(job!.opts.delay).toBeLessThan(8.5 * 3600_000 + 60_000);
    await svc.deliver(job!.data); // what the worker does when the delay elapses
    expect(push.outbox.length).toBe(before + 1);
    await job!.remove();
    // same-day cancellation is exempt
    const c = await svc.notify({ userId: u.userId, event: 'SESSION_CANCELLED', title: 'Cancelled today', body: 'b', sameDay: true });
    expect(c.sent).toContain('PUSH');
    expect(c.deferred).toEqual([]);
    const later = await svc.notify({ userId: u.userId, event: 'SESSION_CANCELLED', title: 'Cancelled tomorrow', body: 'b', sameDay: false });
    expect(later.deferred).toEqual(['PUSH']);
    for (const j of await q.getDelayed()) if (j.data.userId === u.userId) await j.remove();
  });

  it('deferred push is dropped when it would arrive after expiresAt', async () => {
    night();
    const u = await userWithDevice();
    const q = ctx.app.get((await import('../src/jobs/queues')).QueueService).queue(NOTIFICATIONS_QUEUE);
    const r = await svc.notify({ userId: u.userId, event: 'ATTENDANCE_MARKED', title: 'x', body: 'y', expiresAt: new Date(ctx.clock.now().getTime() + 3600_000) });
    expect(r.deferred).toEqual([]);
    expect((await q.getDelayed()).some((j) => j.data.userId === u.userId)).toBe(false);
  });

  it('dedupeKey delivers once', async () => {
    noon();
    const u = await userWithDevice();
    const a = await svc.notify({ userId: u.userId, event: 'BADGE_EARNED', title: 'b', body: 'b', dedupeKey: `t:${u.userId}` });
    const b = await svc.notify({ userId: u.userId, event: 'BADGE_EARNED', title: 'b', body: 'b', dedupeKey: `t:${u.userId}` });
    expect(a.skipped).toBe(false);
    expect(b.skipped).toBe(true);
  });

  it('session reminders: 2 h before, once per parent, only upcoming scheduled sessions (job body)', async () => {
    noon();
    const coach = await makeVenueCoach(ctx);
    const parent = await makeParent(ctx);
    await ctx.http().post('/v1/me/devices').set(parent.auth).send({ platform: 'ios', pushToken: `tok-${parent.userId}` }).expect(204);
    const kid1 = await makeChild(ctx, parent); const kid2 = await makeChild(ctx, parent, { firstName: 'Tara' });
    const b = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { startDate: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) }))).body;
    const soon = await ctx.prisma.sessions.findFirstOrThrow({ where: { batch_id: b.id }, orderBy: { starts_at: 'asc' } });
    // move one session to 90 minutes from the frozen "now" and one far away
    const now = ctx.clock.now();
    await ctx.prisma.sessions.update({ where: { id: soon.id }, data: { starts_at: new Date(now.getTime() + 90 * 60_000), ends_at: new Date(now.getTime() + 180 * 60_000) } });
    await ctx.prisma.session_participants.createMany({ data: [{ session_id: soon.id, player_id: kid1.id }, { session_id: soon.id, player_id: kid2.id }] });
    const before = push.outbox.length;
    const r1 = await svc.sendSessionReminders();
    expect(r1.sent).toBe(1); // one parent, two kids
    expect(push.outbox.length).toBe(before + 1);
    expect(push.outbox[push.outbox.length - 1].msg.body).toContain('Evening Advanced');
    const r2 = await svc.sendSessionReminders();
    expect(r2.sent).toBe(0); // idempotent
    // cancelled sessions are not reminded
    await ctx.prisma.sessions.update({ where: { id: soon.id }, data: { status: 'CANCELLED' } });
    await ctx.app.get((await import('../src/common/redis.service')).RedisService).client.del(`notif:dedupe:reminder:${soon.id}:${parent.userId}`);
    expect((await svc.sendSessionReminders()).sent).toBe(0);
  });
});

import { batchBody, createTestApp, login, makeChild, makeParent, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { DpdpService } from '../src/modules/dpdp/dpdp.service';

describe('DPDP: export, deletion request, consent withdrawal and the 30-day purge (BR-40)', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `dp-key-${Date.now()}-${n++}`;
  const dpdp = () => ctx.app.get(DpdpService);

  async function family() {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, feePaise: 0 })).expect(201)).body;
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent);
    const e = (await ctx.http().post('/v1/enrolments').set(parent.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: kid.id, plan: 'MONTHLY' }).expect(201)).body;
    return { coach, batch, parent, kid, enrolment: e };
  }
  const withdraw = (who: any, playerId: string) => ctx.http().post(`/v1/players/${playerId}/consents`).set(who.auth).send({ textVersion: '2026-12-02', consents: [{ type: 'DATA_PROCESSING', granted: false }] });

  it('export returns the caller\'s and their children\'s data only', async () => {
    const f = await family();
    const other = await family();
    const r = await ctx.http().get('/v1/me/data-export').set(f.parent.auth).expect(200);
    expectContract(r, '/me/data-export', 'get');
    expect(r.body.account.id).toBe(f.parent.userId);
    expect(r.body.players.map((p: any) => p.id)).toEqual([f.kid.id]);
    expect(r.body.players[0]).toMatchObject({ firstName: 'Ananya', dob: expect.stringMatching(/^\d{4}-06-15$/) });
    expect(r.body.consents.some((c: any) => c.type === 'DATA_PROCESSING' && c.granted)).toBe(true);
    expect(r.body.enrolments).toHaveLength(1);
    expect(JSON.stringify(r.body)).not.toContain(other.kid.id);
    expectProblem(await ctx.http().get('/v1/me/data-export'), 401, 'UNAUTHORIZED');
  });

  it('withdrawing DATA_PROCESSING ends the enrolment at cycle end and the child is purged after 30 days (unless re-granted)', async () => {
    const f = await family();
    await ctx.prisma.assessments.create({ data: { id: (await import('../src/common/ids')).newId(), player_id: f.kid.id, coach_id: f.coach.coachId, sport_code: 'VOLLEYBALL', period_month: new Date('2026-12-01T00:00:00Z') } });
    await withdraw(f.parent, f.kid.id).expect(201);
    const e = await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: f.enrolment.id } });
    expect(e.status).toBe('ACTIVE'); expect(e.ends_at_cycle_end).toBe(true);
    expect(await ctx.prisma.audit_log.count({ where: { action: 'CHILD_DELETION_SCHEDULED', entity_id: f.kid.id } })).toBe(1);
    expect(await dpdp().purgeDue({ playerId: f.kid.id })).toEqual({ accounts: 0, children: 0 }); // too early
    ctx.clock.freeze(new Date(Date.now() + 31 * 86_400_000));
    try {
      expect(await dpdp().purgeDue({ playerId: f.kid.id })).toEqual({ accounts: 0, children: 1 });
      const p = await ctx.prisma.players.findUniqueOrThrow({ where: { id: f.kid.id } });
      expect(p).toMatchObject({ first_name: 'Deleted', last_name: 'Player' }); expect(p.deleted_at).not.toBeNull();
      expect(await ctx.prisma.assessments.count({ where: { player_id: f.kid.id } })).toBe(0);
      expect(await dpdp().purgeDue({ playerId: f.kid.id })).toEqual({ accounts: 0, children: 0 }); // once
    } finally { ctx.clock.unfreeze(); }
    // re-granted within the window: nothing is deleted
    const g = await family();
    await withdraw(g.parent, g.kid.id).expect(201);
    await ctx.http().post(`/v1/players/${g.kid.id}/consents`).set(g.parent.auth).send({ textVersion: '2026-12-02', consents: [{ type: 'DATA_PROCESSING', granted: true }] }).expect(201);
    ctx.clock.freeze(new Date(Date.now() + 31 * 86_400_000));
    try {
      expect(await dpdp().purgeDue({ playerId: g.kid.id })).toEqual({ accounts: 0, children: 0 });
      expect((await ctx.prisma.players.findUniqueOrThrow({ where: { id: g.kid.id } })).first_name).toBe('Ananya');
    } finally { ctx.clock.unfreeze(); }
  });

  it('DELETE /me stops activity at once and the account is anonymised after 30 days; payments stay', async () => {
    const f = await family();
    await ctx.http().patch('/v1/me').set(f.parent.auth).send({ name: 'Priya Sharma', email: 'priya@example.com' }).expect(200);
    const thread = await ctx.http().post('/v1/chat/threads').set(f.parent.auth).send({ coachId: f.coach.coachId }).expect(201);
    await ctx.http().post(`/v1/chat/threads/${thread.body.id}/messages`).set(f.parent.auth).send({ body: 'Hello coach' }).expect(201);
    await ctx.prisma.devices.create({ data: { id: (await import('../src/common/ids')).newId(), user_id: f.parent.userId, platform: 'android', push_token: `tok-${key()}` } });
    await ctx.http().delete('/v1/me').set(f.parent.auth).expect(202);
    expect((await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: f.enrolment.id } })).ends_at_cycle_end).toBe(true);
    expect(await ctx.prisma.devices.count({ where: { user_id: f.parent.userId } })).toBe(0);
    expect(await dpdp().purgeDue({ userId: f.parent.userId })).toEqual({ accounts: 0, children: 0 });
    ctx.clock.freeze(new Date(Date.now() + 31 * 86_400_000));
    try {
      expect(await dpdp().purgeDue({ userId: f.parent.userId })).toEqual({ accounts: 1, children: 1 });
      const u = await ctx.prisma.users.findUniqueOrThrow({ where: { id: f.parent.userId } });
      expect(u).toMatchObject({ name: null, email: null }); expect(u.phone_e164).toMatch(/^X/);
      expect((await ctx.prisma.players.findUniqueOrThrow({ where: { id: f.kid.id } })).first_name).toBe('Deleted');
      expect((await ctx.prisma.chat_messages.findFirstOrThrow({ where: { sender_user_id: f.parent.userId } })).body).toBe('[message deleted]');
      expect(await ctx.prisma.audit_log.count({ where: { action: 'ACCOUNT_PURGED', entity_id: f.parent.userId } })).toBe(1);
      expect(await dpdp().purgeDue({ userId: f.parent.userId })).toEqual({ accounts: 0, children: 0 });
    } finally { ctx.clock.unfreeze(); }
    // the old number can sign up again as a new account
    const again = await login(ctx, f.parent.phone);
    expect(again.auth.Authorization).toBeTruthy();
  });
});

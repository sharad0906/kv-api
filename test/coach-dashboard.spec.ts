import { batchBody, createTestApp, login, makeChild, makeParent, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('coach dashboard, students, assessments due, earnings, payouts (US-DASH-01/02/03, US-ASSESS-02)', () => {
  let ctx: TestCtx; let n = 0; let skills: { code: string; optional: boolean }[] = [];
  beforeAll(async () => {
    ctx = await createTestApp();
    skills = await ctx.prisma.sport_skills.findMany({ where: { sport_code: 'VOLLEYBALL', active: true }, select: { code: true, optional: true } });
  });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `cd-key-${Date.now()}-${n++}`;
  const istMonth = (d = new Date()) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 7);

  async function setup(extra: any = {}) {
    const coach = await makeVenueCoach(ctx, 'Ravi Kumar');
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, ...extra })).expect(201)).body;
    return { coach, batch };
  }
  async function student(first = 'Sneha') {
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: first, lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    return { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
  }
  const enrol = async (who: any, batchId: string, playerId: string) => (await ctx.http().post('/v1/enrolments').set(who.auth).set('Idempotency-Key', key()).send({ batchId, playerId, plan: 'MONTHLY' }).expect(201)).body;
  async function pay(who: any, batchId: string, playerId: string) {
    const e = await enrol(who, batchId, playerId);
    const o = (await ctx.http().post('/v1/payments/orders').set(who.auth).set('Idempotency-Key', key()).send({ enrolmentId: e.id }).expect(201)).body;
    await ctx.http().post(`/v1/_dev/payments/${o.paymentId}/succeed`).expect(200);
    return { enrolment: e, paymentId: o.paymentId as string };
  }

  it('dashboard: money, change vs last month, occupancy, enquiries, today, next payout', async () => {
    const { coach, batch } = await setup({ capacity: 10 });
    const s = await student(); const p = await pay(s, batch.id, s.playerId);
    // last month: one payment of 100000 (same coach) so this month is +150%
    const prev = new Date(); prev.setUTCMonth(prev.getUTCMonth() - 1, 15);
    await ctx.prisma.payments.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12).padStart(12, '0'), payer_user_id: s.userId, purpose: 'ENROLMENT', enrolment_id: p.enrolment.id, coach_id: coach.coachId, amount_paise: 100000, status: 'CAPTURED', gateway: 'mock', idempotency_key: key(), captured_at: prev } });
    // a chat enquiry and a scheduled payout
    await ctx.http().post('/v1/chat/threads').set(s.auth).send({ coachId: coach.coachId }).expect(201);
    const sched = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    await ctx.prisma.payouts.create({ data: { id: '0190a000-0000-7000-8001-' + String(Date.now()).slice(-12).padStart(12, '0'), coach_id: coach.coachId, period_start: new Date('2026-11-01'), period_end: new Date('2026-11-30'), gross_paise: 1, commission_paise: 0, gst_on_commission_paise: 0, refunds_paise: 0, net_paise: 321000, scheduled_for: new Date(`${sched}T00:00:00Z`) } });
    const first = await ctx.prisma.sessions.findFirstOrThrow({ where: { batch_id: batch.id }, orderBy: { starts_at: 'asc' } });
    ctx.clock.freeze(new Date(first.starts_at.getTime() + 10 * 60_000));
    try {
      await ctx.prisma.attendance.create({ data: { session_id: first.id, player_id: s.playerId, status: 'PRESENT', source: 'QR', marked_at: new Date() } });
      const r = await ctx.http().get('/v1/coach/dashboard').set(coach.auth).expect(200);
      expectContract(r, '/coach/dashboard', 'get');
      expect(r.body).toMatchObject({
        greetingName: 'Ravi', collectedThisMonthPaise: 250000, changeVsLastMonthPct: 150, occupancyPct: 10, newEnquiries7d: 1, coachScore: null, sportCode: 'VOLLEYBALL', assessmentsDue: 0,
        nextPayout: { amountPaise: 321000, date: sched },
      });
      expect(r.body.today).toHaveLength(1);
      expect(r.body.today[0]).toMatchObject({ isLive: true, checkedIn: 1, expected: 1, oneOnOnePlayer: null, isTrial: false, session: { id: first.id, title: 'Evening Advanced' } });
      expect((await ctx.http().get('/v1/coach/dashboard?sportCode=VOLLEYBALL').set(coach.auth).expect(200)).body.sportCode).toBe('VOLLEYBALL');
      expectProblem(await ctx.http().get('/v1/coach/dashboard?sportCode=CRICKET').set(coach.auth), 422, 'VALIDATION_FAILED');
      expectProblem(await ctx.http().get('/v1/coach/dashboard').set(s.auth), 403, 'FORBIDDEN');
    } finally { ctx.clock.unfreeze(); }
  });

  it('earnings: gross, 10% commission (after the free window), GST, refunds, net; payouts list', async () => {
    const { coach, batch } = await setup();
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { first_verified_at: new Date(Date.now() - 120 * 86_400_000) } });
    const s = await student(); const p = await pay(s, batch.id, s.playerId);
    await ctx.prisma.refunds.create({ data: { id: '0190a000-0000-7000-8002-' + String(Date.now()).slice(-12).padStart(12, '0'), payment_id: p.paymentId, computed_paise: 50000, approved_paise: 50000, status: 'PROCESSED' } });
    const r = await ctx.http().get(`/v1/coach/earnings?month=${istMonth()}`).set(coach.auth).expect(200);
    expectContract(r, '/coach/earnings', 'get');
    expect(r.body).toEqual({ month: istMonth(), grossPaise: 250000, commissionPaise: 25000, gstOnCommissionPaise: 4500, refundsPaise: 50000, netPaise: 250000 - 25000 - 4500 - 50000, commissionFreeUntil: null });
    const empty = await ctx.http().get('/v1/coach/earnings?month=2020-01').set(coach.auth).expect(200);
    expect(empty.body).toMatchObject({ grossPaise: 0, netPaise: 0 });
    expectProblem(await ctx.http().get('/v1/coach/earnings?month=2026-13').set(coach.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get('/v1/coach/earnings').set(coach.auth), 400, 'VALIDATION_FAILED');
    // a coach inside the commission-free window pays nothing and sees the end date
    const fresh = await setup(); const s2 = await student('Bina'); await pay(s2, fresh.batch.id, s2.playerId);
    const f = await ctx.http().get(`/v1/coach/earnings?month=${istMonth()}`).set(fresh.coach.auth).expect(200);
    expect(f.body).toMatchObject({ grossPaise: 250000, commissionPaise: 0, gstOnCommissionPaise: 0, netPaise: 250000 });
    expect(f.body.commissionFreeUntil).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // payouts
    const mk = (i: number, status: any, key_: string | null) => ctx.prisma.payouts.create({ data: { id: `0190a000-0000-7000-8003-${String(Date.now() + i).slice(-12).padStart(12, '0')}`, coach_id: coach.coachId, period_start: new Date(`2026-0${i}-01`), period_end: new Date(`2026-0${i}-28`), gross_paise: 100, commission_paise: 10, gst_on_commission_paise: 2, refunds_paise: 0, net_paise: 88 * i, status, statement_key: key_, scheduled_for: new Date(`2026-0${i}-28T00:00:00Z`), paid_at: status === 'PAID' ? new Date(`2026-0${i}-28T05:00:00Z`) : null } });
    await mk(1, 'PAID', 'statements/s1.pdf'); await mk(2, 'PENDING', null);
    const l = await ctx.http().get('/v1/coach/payouts?limit=1').set(coach.auth).expect(200);
    expectContract(l, '/coach/payouts', 'get');
    expect(l.body.items[0]).toMatchObject({ netPaise: 176, status: 'PENDING', scheduledFor: '2026-02-28', statementUrl: null, paidAt: null });
    const l2 = await ctx.http().get(`/v1/coach/payouts?limit=5&cursor=${l.body.nextCursor}`).set(coach.auth).expect(200);
    expect(l2.body.items).toHaveLength(1);
    expect(l2.body.items[0]).toMatchObject({ netPaise: 88, status: 'PAID', periodStart: '2026-01-01' });
    expect(l2.body.items[0].statementUrl).toMatch(/\/v1\/files\/statements\//);
    expect(l2.body.nextCursor).toBeNull();
  });

  it('students: enrolled, lapsed and trial rows with filters, attendance %, last assessment, parent chat flag, paging', async () => {
    const { coach, batch } = await setup({ feePaise: 0 });
    const adult = await student('Sneha'); await enrol(adult, batch.id, adult.playerId);
    const parent = await makeParent(ctx); const kid = await makeChild(ctx, parent); await enrol(parent, batch.id, kid.id);
    // a trial player on a later session
    const t = await student('Tina');
    const sessions = await ctx.prisma.sessions.findMany({ where: { batch_id: batch.id }, orderBy: { starts_at: 'asc' } });
    await ctx.http().post('/v1/bookings').set(t.auth).set('Idempotency-Key', key()).send({ type: 'TRIAL', playerId: t.playerId, sessionId: sessions[1].id }).expect(201);
    // attendance in the past (clock moved ahead): adult 1 present 1 absent = 50%
    ctx.clock.freeze(new Date(sessions[3].ends_at.getTime() + 3_600_000));
    try {
      await ctx.prisma.attendance.createMany({ data: [
        { session_id: sessions[0].id, player_id: adult.playerId, status: 'PRESENT', source: 'COACH', marked_at: new Date() },
        { session_id: sessions[1].id, player_id: adult.playerId, status: 'ABSENT', source: 'COACH', marked_at: new Date() },
      ] });
      const all = await ctx.http().get('/v1/coach/students?limit=2').set(coach.auth).expect(200);
      expectContract(all, '/coach/students', 'get');
      expect(all.body.items).toHaveLength(2); expect(all.body.nextCursor).toBeTruthy();
      const rest = await ctx.http().get(`/v1/coach/students?limit=5&cursor=${all.body.nextCursor}`).set(coach.auth).expect(200);
      const rows = [...all.body.items, ...rest.body.items];
      expect(rows).toHaveLength(3);
      const by = (name: string) => rows.find((x: any) => x.player.displayName.startsWith(name));
      expect(by('Sneha')).toMatchObject({ sportCode: 'VOLLEYBALL', batchTitle: 'Evening Advanced', enrolmentStatus: 'ACTIVE', attendancePct30d: 50, lastAssessmentAt: null, parentChatAvailable: false });
      expect(by('Ananya')).toMatchObject({ enrolmentStatus: 'ACTIVE', attendancePct30d: null, parentChatAvailable: true });
      expect(by('Tina')).toMatchObject({ enrolmentStatus: null, parentChatAvailable: false });
      expect(JSON.stringify(rows)).not.toMatch(/dob|\+91|phone/);
      const trials = (await ctx.http().get('/v1/coach/students?status=TRIAL').set(coach.auth).expect(200)).body.items;
      expect(trials.map((x: any) => x.player.displayName)).toEqual(['Tina M']);
      expect((await ctx.http().get('/v1/coach/students?status=LAPSED').set(coach.auth)).body.items).toHaveLength(0);
      expect((await ctx.http().get(`/v1/coach/students?batchId=${batch.id}&sportCode=VOLLEYBALL&status=ACTIVE`).set(coach.auth)).body.items).toHaveLength(2);
      expect((await ctx.http().get('/v1/coach/students?sportCode=CRICKET').set(coach.auth)).body.items).toHaveLength(0);
      expectProblem(await ctx.http().get('/v1/coach/students?status=WHAT').set(coach.auth), 400, 'VALIDATION_FAILED');
      expectProblem(await ctx.http().get('/v1/coach/students').set(adult.auth), 403, 'FORBIDDEN');
      // assessments due: needs >=4 attended sessions and no assessment this month
      expect((await ctx.http().get('/v1/coach/assessments-due').set(coach.auth).expect(200)).body).toHaveLength(0);
      await ctx.prisma.attendance.createMany({ data: sessions.slice(2, 5).map((x) => ({ session_id: x.id, player_id: adult.playerId, status: 'PRESENT' as const, source: 'COACH' as const, marked_at: new Date() })) });
      const due = await ctx.http().get('/v1/coach/assessments-due').set(coach.auth).expect(200);
      expectContract(due, '/coach/assessments-due', 'get');
      expect(due.body.map((x: any) => x.player.displayName)).toEqual(['Sneha M']);
      expect((await ctx.http().get('/v1/coach/dashboard').set(coach.auth)).body.assessmentsDue).toBe(1);
      await ctx.http().post('/v1/assessments').set(coach.auth).set('Idempotency-Key', key()).send({ playerId: adult.playerId, sportCode: 'VOLLEYBALL', scores: skills.filter((s) => !s.optional).map((s) => ({ skillCode: s.code, score: 6 })) }).expect(201);
      expect((await ctx.http().get('/v1/coach/assessments-due').set(coach.auth)).body).toHaveLength(0);
      expect((await ctx.http().get('/v1/coach/students?status=ACTIVE&limit=50').set(coach.auth)).body.items.find((x: any) => x.player.displayName.startsWith('Sneha')).lastAssessmentAt).not.toBeNull();
    } finally { ctx.clock.unfreeze(); }
  });
});

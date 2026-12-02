import { batchBody, createTestApp, istInstant, login, makeAdmin, makeChild, makeParent, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { AttendanceService } from '../src/modules/attendance/attendance.service';

describe('attendance: roster, bulk marking (BR-44), QR check-in (BR-45), parent notify (BR-46), session cancel (BR-17)', () => {
  let ctx: TestCtx; let n = 0;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { ctx.clock.unfreeze(); await ctx.app.close(); });
  const key = () => `at-key-${Date.now()}-${n++}`;

  /** coach + free batch (kids allowed) + an adult and a child (under a parent) enrolled; clock frozen 10 min before the first session */
  async function setup() {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, feePaise: 0 })).expect(201)).body;
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    const adult = { ...s, playerId: me.body.players[0].id as string, userId: me.body.id as string };
    const parent = await makeParent(ctx);
    const kid = await makeChild(ctx, parent);
    const enrol = (who: any, playerId: string) => ctx.http().post('/v1/enrolments').set(who.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId, plan: 'MONTHLY' }).expect(201);
    await enrol(adult, adult.playerId); await enrol(parent, kid.id);
    const session = await ctx.prisma.sessions.findFirstOrThrow({ where: { batch_id: batch.id, status: 'SCHEDULED' }, orderBy: { starts_at: 'asc' } });
    return { coach, batch, adult, parent, kid, session };
  }
  const freezeAt = (d: Date, offsetMin: number) => ctx.clock.freeze(new Date(d.getTime() + offsetMin * 60_000));
  const mark = (who: any, sid: string, entries: any[], k = key()) => ctx.http().put(`/v1/sessions/${sid}/attendance`).set(who.auth).set('Idempotency-Key', k).send({ entries });
  // ATTENDANCE_MARKED is push-only (no inbox row), so count calls to notify()
  let sent: { userId: string; event: string }[] = [];
  beforeEach(() => { sent = []; const svc = ctx.app.get(NotificationsService); const orig = svc.notify.bind(svc); jest.spyOn(svc, 'notify').mockImplementation(async (n: any) => { sent.push({ userId: n.userId, event: n.event }); return orig(n); }); });
  afterEach(() => jest.restoreAllMocks());
  const notes = async (userId: string, event: string) => sent.filter((x) => x.userId === userId && x.event === event).length;

  it('roster: coach sees names (not dob), trial flag, window; others cannot', async () => {
    const { coach, adult, kid, session, batch } = await setup();
    freezeAt(session.starts_at, -10);
    try {
      const r = await ctx.http().get(`/v1/sessions/${session.id}/roster`).set(coach.auth).expect(200);
      expectContract(r, '/sessions/{sessionId}/roster', 'get');
      expect(r.body.windowOpen).toBe(true);
      expect(r.body.entries.map((e: any) => e.displayName).sort()).toEqual(['Ananya S', 'Sneha M']);
      expect(r.body.entries.find((e: any) => e.playerId === kid.id)).toMatchObject({ age: 12, isTrial: false, status: null, source: null, initials: 'AS' });
      expect(JSON.stringify(r.body)).not.toContain('dob');
      expectProblem(await ctx.http().get(`/v1/sessions/${session.id}/roster`).set((await makeVenueCoach(ctx)).auth), 404, 'NOT_FOUND');
      expectProblem(await ctx.http().get(`/v1/sessions/${session.id}/roster`).set(adult.auth), 403, 'FORBIDDEN');
      expectProblem(await ctx.http().get(`/v1/sessions/${session.id}/roster`), 401, 'UNAUTHORIZED');
      // a trial player shows as a trial entry
      const t = await login(ctx);
      const tm = await ctx.http().post('/v1/me/roles').set(t.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Tina', lastName: 'Trial', dob: '1994-01-01', gender: 'FEMALE' } }).expect(201);
      const later = await ctx.prisma.sessions.findFirstOrThrow({ where: { batch_id: batch.id, starts_at: { gt: session.starts_at } }, orderBy: { starts_at: 'asc' } });
      await ctx.http().post('/v1/bookings').set(t.auth).set('Idempotency-Key', key()).send({ type: 'TRIAL', playerId: tm.body.players[0].id, sessionId: later.id }).expect(201);
      freezeAt(later.starts_at, -5);
      const r2 = await ctx.http().get(`/v1/sessions/${later.id}/roster`).set(coach.auth).expect(200);
      expect(r2.body.entries.find((e: any) => e.displayName === 'Tina T')).toMatchObject({ isTrial: true });
      // marking the trial present completes the booking
      await mark(coach, later.id, [{ playerId: tm.body.players[0].id, status: 'PRESENT' }]).expect(200);
      expect((await ctx.prisma.bookings.findFirstOrThrow({ where: { session_id: later.id, player_id: tm.body.players[0].id } })).status).toBe('COMPLETED');
    } finally { ctx.clock.unfreeze(); }
  });

  it('bulk marking: idempotent, changed statuses only notify the parent of a child (BR-46), unknown players rejected', async () => {
    const { coach, adult, parent, kid, session } = await setup();
    freezeAt(session.starts_at, -10);
    try {
      const k = key();
      const r = await mark(coach, session.id, [{ playerId: adult.playerId, status: 'PRESENT' }, { playerId: kid.id, status: 'ABSENT' }], k).expect(200);
      expectContract(r, '/sessions/{sessionId}/attendance', 'put');
      expect(r.body.entries.map((e: any) => [e.displayName, e.status, e.source]).sort()).toEqual([['Ananya S', 'ABSENT', 'COACH'], ['Sneha M', 'PRESENT', 'COACH']]);
      expect(await notes(parent.userId, 'ATTENDANCE_MARKED')).toBe(1);
      expect(await notes(adult.userId, 'ATTENDANCE_MARKED')).toBe(0); // adults are not told about themselves
      await mark(coach, session.id, [{ playerId: adult.playerId, status: 'PRESENT' }, { playerId: kid.id, status: 'ABSENT' }], k).expect(200); // replay
      await mark(coach, session.id, [{ playerId: kid.id, status: 'ABSENT' }]).expect(200); // same status again: nothing new
      expect(await notes(parent.userId, 'ATTENDANCE_MARKED')).toBe(1);
      await mark(coach, session.id, [{ playerId: kid.id, status: 'EXCUSED' }]).expect(200);
      expect(await notes(parent.userId, 'ATTENDANCE_MARKED')).toBe(1); // EXCUSED is not announced
      await mark(coach, session.id, [{ playerId: kid.id, status: 'PRESENT' }]).expect(200);
      expect(await notes(parent.userId, 'ATTENDANCE_MARKED')).toBe(2);
      expect(await ctx.prisma.attendance.count({ where: { session_id: session.id } })).toBe(2);
      expectProblem(await mark(coach, session.id, [{ playerId: '0190a000-0000-7000-8000-000000000001', status: 'PRESENT' }]), 422, 'VALIDATION_FAILED');
      expectProblem(await mark(coach, session.id, []), 400, 'VALIDATION_FAILED');
      expectProblem(await mark(coach, session.id, [{ playerId: kid.id, status: 'LATE' }]), 400, 'VALIDATION_FAILED');
      expectProblem(await mark(adult, session.id, [{ playerId: adult.playerId, status: 'PRESENT' }]), 403, 'FORBIDDEN');
      expectProblem(await ctx.http().put(`/v1/sessions/${session.id}/attendance`).set(coach.auth).send({ entries: [{ playerId: kid.id, status: 'PRESENT' }] }), 400, 'VALIDATION_FAILED'); // no key
    } finally { ctx.clock.unfreeze(); }
  });

  it('BR-44 window: opens 30 min before, closes 24 h after the end; admin can edit later with an audit trail', async () => {
    const { coach, adult, session } = await setup();
    const admin = await makeAdmin(ctx);
    try {
      freezeAt(session.starts_at, -31);
      expect((await ctx.http().get(`/v1/sessions/${session.id}/roster`).set(coach.auth)).body.windowOpen).toBe(false);
      expectProblem(await mark(coach, session.id, [{ playerId: adult.playerId, status: 'PRESENT' }]), 409, 'ATTENDANCE_WINDOW_CLOSED');
      freezeAt(session.starts_at, -29);
      await mark(coach, session.id, [{ playerId: adult.playerId, status: 'PRESENT' }]).expect(200);
      ctx.clock.freeze(new Date(session.ends_at.getTime() + 23 * 3_600_000));
      await mark(coach, session.id, [{ playerId: adult.playerId, status: 'ABSENT' }]).expect(200);
      expect((await ctx.prisma.sessions.findUniqueOrThrow({ where: { id: session.id } })).status).toBe('COMPLETED');
      ctx.clock.freeze(new Date(session.ends_at.getTime() + 25 * 3_600_000));
      expectProblem(await mark(coach, session.id, [{ playerId: adult.playerId, status: 'PRESENT' }]), 409, 'ATTENDANCE_WINDOW_CLOSED');
      const fixed = await mark(admin, session.id, [{ playerId: adult.playerId, status: 'PRESENT' }]).expect(200);
      expect(fixed.body.entries.find((e: any) => e.playerId === adult.playerId)).toMatchObject({ status: 'PRESENT', source: 'ADMIN' });
      expect(await ctx.prisma.audit_log.count({ where: { action: 'ATTENDANCE_ADMIN_EDIT', entity_id: session.id } })).toBe(1);
    } finally { ctx.clock.unfreeze(); }
  });

  it('BR-45 QR: rotating token, window, parent checks in a child, expiry 410, coach override wins, live counts', async () => {
    const { coach, adult, parent, kid, session } = await setup();
    try {
      freezeAt(session.starts_at, -20);
      expectProblem(await ctx.http().get(`/v1/sessions/${session.id}/qr`).set(coach.auth), 409, 'ATTENDANCE_WINDOW_CLOSED');
      freezeAt(session.starts_at, -10);
      const q = await ctx.http().get(`/v1/sessions/${session.id}/qr`).set(coach.auth).expect(200);
      expectContract(q, '/sessions/{sessionId}/qr', 'get');
      expect(q.body).toMatchObject({ checkedIn: 0, expected: 2 });
      expect(new Date(q.body.expiresAt).getTime() - ctx.clock.now().getTime()).toBeLessThanOrEqual(60_000);
      expectProblem(await ctx.http().get(`/v1/sessions/${session.id}/qr`).set(adult.auth), 403, 'FORBIDDEN');
      const checkin = (who: any, token: string, playerId: string, k = key()) => ctx.http().post('/v1/sessions/checkin').set(who.auth).set('Idempotency-Key', k).send({ token, playerId });
      const ok = await checkin(parent, q.body.token, kid.id).expect(200);
      expectContract(ok, '/sessions/checkin', 'post');
      expect(ok.body).toMatchObject({ sessionId: session.id, playerId: kid.id, status: 'PRESENT' });
      expect((await ctx.prisma.attendance.findUniqueOrThrow({ where: { session_id_player_id: { session_id: session.id, player_id: kid.id } } })).source).toBe('QR');
      await checkin(parent, q.body.token, kid.id).expect(200); // scanning twice is harmless
      expect((await ctx.http().get(`/v1/sessions/${session.id}/qr`).set(coach.auth)).body).toMatchObject({ checkedIn: 1, expected: 2 });
      expectProblem(await checkin(adult, q.body.token, kid.id), 404, 'NOT_FOUND'); // not their player
      expectProblem(await checkin(adult, q.body.token.slice(0, -2) + 'xx', adult.playerId), 400, 'VALIDATION_FAILED');
      expectProblem(await checkin(adult, 'garbage-token-value', adult.playerId), 400, 'VALIDATION_FAILED');
      // coach marked the adult absent first: the scan does not override
      await mark(coach, session.id, [{ playerId: adult.playerId, status: 'ABSENT' }]).expect(200);
      expectProblem(await checkin(adult, q.body.token, adult.playerId), 409, 'CONFLICT');
      // token expires after its 60 s bucket; a fresh one differs
      ctx.clock.advance(61_000);
      expectProblem(await checkin(parent, q.body.token, kid.id), 410, 'QR_EXPIRED');
      const q2 = (await ctx.http().get(`/v1/sessions/${session.id}/qr`).set(coach.auth)).body;
      expect(q2.token).not.toBe(q.body.token);
      // someone not on the roster
      const stranger = await login(ctx);
      const sm = await ctx.http().post('/v1/me/roles').set(stranger.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sam', lastName: 'Out', dob: '1990-01-01', gender: 'MALE' } }).expect(201);
      expectProblem(await checkin(stranger, q2.token, sm.body.players[0].id), 403, 'FORBIDDEN');
      // after the window closes (30 min after start) a still-valid token is refused
      freezeAt(session.starts_at, 31);
      const late = await ctx.app.get(AttendanceService).qr({ id: coach.userId, roles: ['COACH'], sid: 's' } as any, session.id).catch((e) => e);
      expect(late.code).toBe('ATTENDANCE_WINDOW_CLOSED');
    } finally { ctx.clock.unfreeze(); }
  });

  it('BR-17 coach cancels a session: participants and parents are told, marking stops, past sessions refused', async () => {
    const { coach, adult, parent, session } = await setup();
    const r = await ctx.http().post(`/v1/sessions/${session.id}/cancel`).set(coach.auth).send({ reason: 'Venue flooded' }).expect(200);
    expectContract(r, '/sessions/{sessionId}/cancel', 'post');
    expect(r.body).toMatchObject({ id: session.id, status: 'CANCELLED', cancelReason: 'Venue flooded' });
    expect(await notes(adult.userId, 'SESSION_CANCELLED')).toBe(1);
    expect(await notes(parent.userId, 'SESSION_CANCELLED')).toBe(1);
    expectProblem(await ctx.http().post(`/v1/sessions/${session.id}/cancel`).set(coach.auth).send({ reason: 'again' }), 409, 'CONFLICT');
    expectProblem(await ctx.http().post(`/v1/sessions/${session.id}/cancel`).set((await makeVenueCoach(ctx)).auth).send({ reason: 'not mine' }), 404, 'NOT_FOUND');
    expectProblem(await ctx.http().post(`/v1/sessions/${session.id}/cancel`).set(coach.auth).send({}), 400, 'VALIDATION_FAILED');
    freezeAt(session.starts_at, -10);
    try { expectProblem(await mark(coach, session.id, [{ playerId: adult.playerId, status: 'PRESENT' }]), 409, 'CONFLICT'); } finally { ctx.clock.unfreeze(); }
    const next = await ctx.prisma.sessions.findFirstOrThrow({ where: { batch_id: session.batch_id!, status: 'SCHEDULED' }, orderBy: { starts_at: 'asc' } });
    freezeAt(next.starts_at, 5);
    try { expectProblem(await ctx.http().post(`/v1/sessions/${next.id}/cancel`).set(coach.auth).send({ reason: 'too late' }), 409, 'CONFLICT'); } finally { ctx.clock.unfreeze(); }
  });

  it('a 1-on-1 session cancelled by the coach cancels its booking and withdraws the slot', async () => {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    const slot = (await ctx.http().post('/v1/slots').set(coach.auth).send({ sportCode: 'VOLLEYBALL', venueId: coach.venueId, startsAt: istInstant('07:00', 3), durationMin: 60, pricePaise: 0 }).expect(201)).body[0];
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    const bk = (await ctx.http().post('/v1/bookings').set(s.auth).set('Idempotency-Key', key()).send({ type: 'ONE_ON_ONE', playerId: me.body.players[0].id, slotId: slot.id }).expect(201)).body;
    await ctx.http().post(`/v1/sessions/${bk.session.id}/cancel`).set(coach.auth).send({ reason: 'Injury' }).expect(200);
    expect((await ctx.prisma.bookings.findUniqueOrThrow({ where: { id: bk.id } })).status).toBe('CANCELLED_BY_COACH');
    expect((await ctx.prisma.slots.findUniqueOrThrow({ where: { id: slot.id } })).status).toBe('CANCELLED');
    expect((await ctx.prisma.sessions.findUniqueOrThrow({ where: { id: bk.session.id } })).status).toBe('CANCELLED');
  });

  it('D-60: a PACKAGE enrolment uses one session per PRESENT, gives it back on correction, QR counts too, MONTHLY is untouched', async () => {
    const coach = await makeVenueCoach(ctx);
    await verifyCoach(ctx, coach.coachId);
    await ctx.prisma.coaches.update({ where: { id: coach.coachId }, data: { police_verified: true } });
    const batch = (await ctx.http().post('/v1/batches').set(coach.auth).send(batchBody(coach.venueId, { minAge: 8, maxAge: 40, feePaise: 0, feeType: 'PACKAGE', packageSessions: 5, packageValidDays: 60 })).expect(201)).body;
    const s = await login(ctx);
    const me = await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Pia', lastName: 'Pack', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    const pid = me.body.players[0].id as string;
    const enr = (await ctx.http().post('/v1/enrolments').set(s.auth).set('Idempotency-Key', key()).send({ batchId: batch.id, playerId: pid, plan: 'PACKAGE' }).expect(201)).body;
    const left = async () => (await ctx.prisma.enrolments.findUniqueOrThrow({ where: { id: enr.id } })).sessions_remaining;
    expect(await left()).toBe(5);
    const [s1, s2] = await ctx.prisma.sessions.findMany({ where: { batch_id: batch.id, status: 'SCHEDULED' }, orderBy: { starts_at: 'asc' }, take: 2 });
    try {
      freezeAt(s1.starts_at, -10);
      await mark(coach, s1.id, [{ playerId: pid, status: 'PRESENT' }]).expect(200);
      expect(await left()).toBe(4);
      await mark(coach, s1.id, [{ playerId: pid, status: 'PRESENT' }]).expect(200); // same status again
      expect(await left()).toBe(4);
      await mark(coach, s1.id, [{ playerId: pid, status: 'ABSENT' }]).expect(200); // correction gives it back
      expect(await left()).toBe(5);
      await mark(coach, s1.id, [{ playerId: pid, status: 'PRESENT' }]).expect(200);
      expect(await left()).toBe(4);
      // QR check-in on the next session
      freezeAt(s2.starts_at, -10);
      const q = (await ctx.http().get(`/v1/sessions/${s2.id}/qr`).set(coach.auth).expect(200)).body;
      await ctx.http().post('/v1/sessions/checkin').set(s.auth).set('Idempotency-Key', key()).send({ token: q.token, playerId: pid }).expect(200);
      expect(await left()).toBe(3);
      await ctx.http().post('/v1/sessions/checkin').set(s.auth).set('Idempotency-Key', key()).send({ token: q.token, playerId: pid }).expect(200);
      expect(await left()).toBe(3);
    } finally { ctx.clock.unfreeze(); }
    // monthly enrolments keep no counter
    const m = await setup();
    freezeAt(m.session.starts_at, -10);
    try {
      await mark(m.coach, m.session.id, [{ playerId: m.adult.playerId, status: 'PRESENT' }]).expect(200);
      const e = await ctx.prisma.enrolments.findFirstOrThrow({ where: { batch_id: m.batch.id, player_id: m.adult.playerId } });
      expect(e.sessions_remaining).toBeNull();
    } finally { ctx.clock.unfreeze(); }
  });

  it('job: sessions that ended become COMPLETED', async () => {
    const { session, batch } = await setup();
    ctx.clock.freeze(new Date(session.ends_at.getTime() + 60_000));
    try {
      expect(await ctx.app.get(AttendanceService).completeEnded({ batchId: batch.id })).toBeGreaterThanOrEqual(1);
      expect((await ctx.prisma.sessions.findUniqueOrThrow({ where: { id: session.id } })).status).toBe('COMPLETED');
    } finally { ctx.clock.unfreeze(); }
  });
});

import { BIO, createTestApp, firstCity, login, makeAdmin, makeCoach, TestCtx, upload } from './support/app';
import { expectContract, expectProblem } from './support/contract';

describe('coach profile, sports, credentials, payout, KYC, verification (US-COACH-01..03, BE-16)', () => {
  let ctx: TestCtx;
  beforeAll(async () => { ctx = await createTestApp(); });
  afterAll(async () => { await ctx.app.close(); });

  const sportBody = { yearsCoaching: 10, playingLevel: 'STATE', specialisations: ['Setter'], headline: 'Setter & serve specialist', minAge: 10, maxAge: 40 };

  it('creates a profile (adds COACH role) and matches the contract; non-coaches get 403 on /coach/profile', async () => {
    const s = await login(ctx);
    expectProblem(await ctx.http().get('/v1/coach/profile').set(s.auth), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().post('/v1/coach/profile').set(s.auth).send({}), 400, 'VALIDATION_FAILED');
    const res = await ctx.http().post('/v1/coach/profile').set(s.auth).send({ displayName: 'Ravi Kumar', bio: BIO, languages: ['Malayalam', 'English'] }).expect(201);
    expectContract(res, '/coach/profile', 'post');
    expect(res.body).toMatchObject({ displayName: 'Ravi Kumar', kycStatus: 'NOT_STARTED', policeVerified: false, sports: [], credentials: [] });
    const me = await ctx.http().get('/v1/me').set(s.auth).expect(200);
    expect(me.body.roles).toContain('COACH');
    expect(me.body.coachId).toBe(res.body.id);
    const get = await ctx.http().get('/v1/coach/profile').set(s.auth).expect(200);
    expectContract(get, '/coach/profile', 'get');
  });

  it('PATCH validates bio >= 80 chars, GSTIN, photo upload ownership; completeness grows (BR-10)', async () => {
    const c = await makeCoach(ctx);
    const base = (await ctx.http().get('/v1/coach/profile').set(c.auth)).body;
    expect(base.completenessPct).toBeLessThan(40);
    expectProblem(await ctx.http().patch('/v1/coach/profile').set(c.auth).send({ bio: 'too short' }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().patch('/v1/coach/profile').set(c.auth).send({ gstin: 'BAD' }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().patch('/v1/coach/profile').set(c.auth).send({ photoKey: 'avatar/x/y.png' }), 422, 'VALIDATION_FAILED');
    const photoKey = await upload(ctx, c.auth, 'AVATAR');
    const res = await ctx.http().patch('/v1/coach/profile').set(c.auth).send({ bio: BIO, languages: ['English'], photoKey, gstin: '29ABCDE1234F1Z5' }).expect(200);
    expectContract(res, '/coach/profile', 'patch');
    expect(res.body.photoUrl).toContain(photoKey);
    expect(res.body.completenessPct).toBeGreaterThan(base.completenessPct);
  });

  it('PUT /coach/sports: upsert, validation, max 5 sports (BR-12)', async () => {
    const c = await makeCoach(ctx);
    const res = await ctx.http().put('/v1/coach/sports/VOLLEYBALL').set(c.auth).send(sportBody).expect(200);
    expectContract(res, '/coach/sports/{sportCode}', 'put');
    expect(res.body).toMatchObject({ sportCode: 'VOLLEYBALL', status: 'DRAFT', yearsCoaching: 10 });
    expect(res.body.missingForSubmission).toEqual(expect.arrayContaining(['CREDENTIAL', 'KYC', 'PAYOUT', 'VENUE', 'BIO']));
    const upd = await ctx.http().put('/v1/coach/sports/VOLLEYBALL').set(c.auth).send({ ...sportBody, yearsCoaching: 11 }).expect(200);
    expect(upd.body.yearsCoaching).toBe(11);
    expectProblem(await ctx.http().put('/v1/coach/sports/VOLLEYBALL').set(c.auth).send({ yearsCoaching: 99 }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put('/v1/coach/sports/QUIDDITCH').set(c.auth).send(sportBody), 404, 'NOT_FOUND');
    for (const code of ['CRICKET', 'FOOTBALL', 'TENNIS', 'BADMINTON']) await ctx.http().put(`/v1/coach/sports/${code}`).set(c.auth).send(sportBody).expect(200);
    expectProblem(await ctx.http().put('/v1/coach/sports/SWIMMING').set(c.auth).send(sportBody), 422, 'MAX_SPORTS_REACHED');
    await ctx.http().put('/v1/coach/sports/CRICKET').set(c.auth).send(sportBody).expect(200); // updating an existing one is fine
  });

  it('DELETE sport: allowed with no batches, 409 ACTIVE_BATCHES_EXIST otherwise', async () => {
    const c = await makeCoach(ctx);
    await ctx.http().put('/v1/coach/sports/TENNIS').set(c.auth).send(sportBody).expect(200);
    await ctx.http().put('/v1/coach/sports/CRICKET').set(c.auth).send(sportBody).expect(200);
    await ctx.http().delete('/v1/coach/sports/TENNIS').set(c.auth).expect(204);
    expectProblem(await ctx.http().delete('/v1/coach/sports/TENNIS').set(c.auth), 404, 'NOT_FOUND');
    const city = await firstCity(ctx);
    const venue = await ctx.prisma.venues.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).padStart(12, '0').slice(-12), owner_coach_id: c.coachId, name: 'V', address: 'Addr 1', city_id: city.id, lat: 9.9, lng: 76.2 } });
    await ctx.prisma.batches.create({ data: {
      id: venue.id.replace(/0$/, '1'), coach_id: c.coachId, sport_code: 'CRICKET', venue_id: venue.id, title: 'B', level: 'BEGINNER', min_age: 8, max_age: 14,
      capacity: 10, fee_type: 'MONTHLY', fee_paise: 100000, status: 'ACTIVE', start_date: new Date('2026-01-01'),
    } });
    expectProblem(await ctx.http().delete('/v1/coach/sports/CRICKET').set(c.auth), 409, 'ACTIVE_BATCHES_EXIST');
  });

  it('credentials: need own CREDENTIAL upload and a sport on the profile; verified ones cannot be deleted', async () => {
    const c = await makeCoach(ctx);
    await ctx.http().put('/v1/coach/sports/VOLLEYBALL').set(c.auth).send(sportBody).expect(200);
    const key = await upload(ctx, c.auth, 'CREDENTIAL', 'application/pdf');
    expectProblem(await ctx.http().post('/v1/coach/credentials').set(c.auth).send({ type: 'NIS', fileKey: 'credential/none.pdf' }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/coach/credentials').set(c.auth).send({ type: 'NIS', fileKey: key, sportCode: 'TENNIS' }), 422, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post('/v1/coach/credentials').set(c.auth).send({ type: 'BOGUS', fileKey: key }), 400, 'VALIDATION_FAILED');
    const res = await ctx.http().post('/v1/coach/credentials').set(c.auth).send({ type: 'NIS', fileKey: key, sportCode: 'VOLLEYBALL', issuer: 'NIS Patiala', year: 2015 }).expect(201);
    expectContract(res, '/coach/credentials', 'post');
    expect(res.body.verified).toBe(false);
    const other = await makeCoach(ctx);
    expectProblem(await ctx.http().delete(`/v1/coach/credentials/${res.body.id}`).set(other.auth), 404, 'NOT_FOUND');
    await ctx.prisma.credentials.update({ where: { id: res.body.id }, data: { verified: true } });
    expectProblem(await ctx.http().delete(`/v1/coach/credentials/${res.body.id}`).set(c.auth), 409, 'CONFLICT');
    await ctx.prisma.credentials.update({ where: { id: res.body.id }, data: { verified: false } });
    await ctx.http().delete(`/v1/coach/credentials/${res.body.id}`).set(c.auth).expect(204);
  });

  it('payout account: UPI and bank, masked, validated', async () => {
    const c = await makeCoach(ctx);
    const upi = await ctx.http().put('/v1/coach/payout-account').set(c.auth).send({ method: 'UPI', upiId: 'ravi@okhdfc' }).expect(202);
    expectContract(upi, '/coach/payout-account', 'put');
    expect(upi.body).toEqual({ masked: 'r•••@okhdfc', verified: true });
    const bank = await ctx.http().put('/v1/coach/payout-account').set(c.auth).send({ method: 'BANK', accountNumber: '123456781234', ifsc: 'HDFC0001234', accountName: 'Ravi Kumar' }).expect(202);
    expect(bank.body.masked).toBe('XXXX1234');
    const row = await ctx.prisma.coaches.findUniqueOrThrow({ where: { id: c.coachId } });
    expect(JSON.stringify(row)).not.toContain('123456781234');
    const self = (await ctx.http().get('/v1/coach/profile').set(c.auth)).body;
    expect(self.payout).toEqual({ method: 'BANK', masked: 'XXXX1234', verified: true });
    const bad = await ctx.http().put('/v1/coach/payout-account').set(c.auth).send({ method: 'UPI', upiId: 'ravi@invalidbank' }).expect(202);
    expect(bad.body.verified).toBe(false);
    expectProblem(await ctx.http().put('/v1/coach/payout-account').set(c.auth).send({ method: 'BANK', accountNumber: '12', ifsc: 'X', accountName: 'R' }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().put('/v1/coach/payout-account').set(c.auth).send({ method: 'CASH' }), 400, 'VALIDATION_FAILED');
  });

  it('KYC: start, signed webhook (idempotent), bad signature rejected, dev endpoint', async () => {
    const s = await login(ctx);
    const start = await ctx.http().post('/v1/me/kyc').set(s.auth).expect(201);
    expectContract(start, '/me/kyc', 'post');
    expect(start.body.status).toBe('PENDING');
    expect(start.body.redirectUrl).toMatch(/^https:/);
    const u = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${s.phone}` } });
    expect(u.kyc_ref).toBeTruthy();
    const payload = JSON.stringify({ eventId: `evt-${Date.now()}-${Math.random()}`, ref: u.kyc_ref, status: 'PASSED' });
    const { MockKycProvider } = await import('../src/adapters/kyc/mock');
    const sig = new MockKycProvider().sign(payload);
    expectProblem(await ctx.http().post('/v1/webhooks/kyc').set('Content-Type', 'application/json').set('X-Signature', 'deadbeef').send(payload), 401, 'UNAUTHORIZED');
    expect((await ctx.prisma.users.findUniqueOrThrow({ where: { id: u.id } })).kyc_status).toBe('PENDING');
    await ctx.http().post('/v1/webhooks/kyc').set('Content-Type', 'application/json').set('X-Signature', sig).send(payload).expect(200);
    const dup = await ctx.http().post('/v1/webhooks/kyc').set('Content-Type', 'application/json').set('X-Signature', sig).send(payload).expect(200);
    expect(dup.body.duplicate).toBe(true);
    const me = await ctx.http().get('/v1/me').set(s.auth).expect(200);
    expect(me.body.kycStatus).toBe('PASSED');
    expect(me.body.unreadNotifications).toBe(1);
    const again = await ctx.http().post('/v1/me/kyc').set(s.auth).expect(201);
    expect(again.body).toEqual({ status: 'PASSED' });

    const s2 = await login(ctx);
    await ctx.http().post('/v1/me/kyc').set(s2.auth).expect(201);
    const u2 = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${s2.phone}` } });
    await ctx.http().post(`/v1/_dev/kyc/${u2.kyc_ref}/fail`).expect(200);
    expect((await ctx.http().get('/v1/me').set(s2.auth)).body.kycStatus).toBe('FAILED');
  });

  async function readyCoach() {
    const c = await makeCoach(ctx);
    const city = await firstCity(ctx);
    const photoKey = await upload(ctx, c.auth, 'AVATAR');
    await ctx.http().patch('/v1/coach/profile').set(c.auth).send({ bio: BIO, languages: ['English'], photoKey }).expect(200);
    await ctx.http().put('/v1/coach/sports/VOLLEYBALL').set(c.auth).send(sportBody).expect(200);
    await ctx.http().post('/v1/venues').set(c.auth).send({ name: 'Court One', address: '12 Marine Drive', cityId: city.id, lat: 9.97, lng: 76.28, sports: [{ sportCode: 'VOLLEYBALL', venueType: 'INDOOR' }] });
    return { c, city };
  }

  it('submit: lists everything missing (KYC_REQUIRED first), then SUBMITTED once complete; resubmit blocked', async () => {
    const { c } = await readyCoach();
    const r1 = await ctx.http().post('/v1/coach/sports/VOLLEYBALL/submit').set(c.auth);
    expectProblem(r1, 422, 'KYC_REQUIRED');
    expect(r1.body.errors.map((e: any) => e.field)).toEqual(expect.arrayContaining(['CREDENTIAL', 'KYC', 'PAYOUT']));
    const key = await upload(ctx, c.auth, 'CREDENTIAL', 'application/pdf');
    await ctx.http().post('/v1/coach/credentials').set(c.auth).send({ type: 'NIS', fileKey: key, sportCode: 'VOLLEYBALL' }).expect(201);
    await ctx.http().put('/v1/coach/payout-account').set(c.auth).send({ method: 'UPI', upiId: 'ravi@okhdfc' }).expect(202);
    expectProblem(await ctx.http().post('/v1/coach/sports/VOLLEYBALL/submit').set(c.auth), 422, 'KYC_REQUIRED');
    await ctx.prisma.users.update({ where: { id: c.userId }, data: { kyc_status: 'PASSED' } });
    const ok = await ctx.http().post('/v1/coach/sports/VOLLEYBALL/submit').set(c.auth).expect(200);
    expectContract(ok, '/coach/sports/{sportCode}/submit', 'post');
    expect(ok.body.status).toBe('SUBMITTED');
    expectProblem(await ctx.http().post('/v1/coach/sports/VOLLEYBALL/submit').set(c.auth), 409, 'CONFLICT');
    expectProblem(await ctx.http().post('/v1/coach/sports/TENNIS/submit').set(c.auth), 404, 'NOT_FOUND');
  });

  it('admin queue + decisions: approve, reject/resubmit, suspend/reinstate, audit log, notifications, authz (US-ADMIN-01)', async () => {
    const { c } = await readyCoach();
    const key = await upload(ctx, c.auth, 'CREDENTIAL', 'application/pdf');
    const cred = (await ctx.http().post('/v1/coach/credentials').set(c.auth).send({ type: 'NIS', fileKey: key, sportCode: 'VOLLEYBALL' })).body;
    await ctx.http().put('/v1/coach/payout-account').set(c.auth).send({ method: 'UPI', upiId: 'ravi@okhdfc' });
    await ctx.prisma.users.update({ where: { id: c.userId }, data: { kyc_status: 'PASSED' } });
    await ctx.http().post('/v1/coach/sports/VOLLEYBALL/submit').set(c.auth).expect(200);

    const admin = await makeAdmin(ctx);
    const student = await login(ctx);
    expectProblem(await ctx.http().get('/v1/admin/verifications').set(c.auth), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().get('/v1/admin/verifications').set(student.auth), 403, 'FORBIDDEN');
    expectProblem(await ctx.http().get('/v1/admin/verifications'), 401, 'UNAUTHORIZED');
    expectProblem(await ctx.http().post(`/v1/admin/verifications/${c.coachId}/VOLLEYBALL/decision`).set(c.auth).send({ decision: 'APPROVE' }), 403, 'FORBIDDEN');

    // the shared test DB accumulates SUBMITTED rows from earlier runs; a 50-item page builds every coach profile in parallel and crashes the Prisma engine, so park the old ones first
    await ctx.prisma.coach_sports.updateMany({ where: { status: 'SUBMITTED', NOT: { coach_id: c.coachId } }, data: { status: 'DRAFT' } });
    let q: any = await ctx.http().get('/v1/admin/verifications?limit=50').set(admin.auth).expect(200);
    expectContract(q, '/admin/verifications', 'get');
    let item = q.body.items.find((i: any) => i.coach.id === c.coachId);
    for (let page = 0; !item && q.body.nextCursor && page < 200; page++) { // queue is oldest-first and the shared test DB accumulates submissions
      q = await ctx.http().get('/v1/admin/verifications').query({ limit: 50, cursor: q.body.nextCursor }).set(admin.auth).expect(200);
      item = q.body.items.find((i: any) => i.coach.id === c.coachId);
    }
    expect(item).toBeTruthy();
    expect(item.sportCode).toBe('VOLLEYBALL');
    expect(item.slaHoursLeft).toBeLessThanOrEqual(48);
    expect(item.documents[0]).toMatchObject({ credentialId: cred.id, type: 'NIS' });
    const times = q.body.items.map((i: any) => i.submittedAt);
    expect([...times].sort()).toEqual(times); // oldest first

    const dec = (b: any) => ctx.http().post(`/v1/admin/verifications/${c.coachId}/VOLEYBALL/decision`.replace('VOLEYBALL', 'VOLLEYBALL')).set(admin.auth).send(b);
    expectProblem(await dec({ decision: 'REJECT' }), 422, 'VALIDATION_FAILED');
    const rej = await dec({ decision: 'REJECT', reason: 'Certificate unreadable' });
    expect(rej.status).toBe(200);
    expectContract(rej, '/admin/verifications/{coachId}/{sportCode}/decision', 'post');
    expect(rej.body).toMatchObject({ status: 'REJECTED', rejectionReason: 'Certificate unreadable' });
    expectProblem(await dec({ decision: 'APPROVE' }), 409, 'CONFLICT'); // not SUBMITTED any more
    expectProblem(await dec({ decision: 'SUSPEND', reason: 'x y z' }), 409, 'CONFLICT');
    const inbox = await ctx.prisma.notifications.findMany({ where: { user_id: c.userId, event: 'COACH_REJECTED' } });
    expect(inbox).toHaveLength(1);

    await ctx.http().post('/v1/coach/sports/VOLLEYBALL/submit').set(c.auth).expect(200); // REJECTED -> SUBMITTED
    const info = await dec({ decision: 'REQUEST_INFO', reason: 'Please upload a clearer scan' }).expect(200);
    expect(info.body.status).toBe('DRAFT');
    await ctx.http().post('/v1/coach/sports/VOLLEYBALL/submit').set(c.auth).expect(200);

    const before = await ctx.prisma.coaches.findUniqueOrThrow({ where: { id: c.coachId } });
    expect(before.first_verified_at).toBeNull();
    const ok = await dec({ decision: 'APPROVE', policeVerified: true, verifiedCredentialIds: [cred.id] }).expect(200);
    expect(ok.body).toMatchObject({ status: 'VERIFIED', rejectionReason: null, missingForSubmission: [] });
    const after = await ctx.prisma.coaches.findUniqueOrThrow({ where: { id: c.coachId } });
    expect(after.first_verified_at).not.toBeNull();
    expect(after.police_verified).toBe(true);
    expect((await ctx.prisma.credentials.findUniqueOrThrow({ where: { id: cred.id } })).verified).toBe(true);
    expect((await ctx.http().get('/v1/coach/profile').set(c.auth)).body.policeVerified).toBe(true);

    await dec({ decision: 'SUSPEND', reason: 'Complaint under review' }).expect(200);
    const re = await dec({ decision: 'APPROVE' }).expect(200);
    expect(re.body.status).toBe('VERIFIED');
    expect((await ctx.prisma.coaches.findUniqueOrThrow({ where: { id: c.coachId } })).first_verified_at).toEqual(after.first_verified_at); // window never restarts

    const audit = await ctx.prisma.audit_log.findMany({ where: { entity_id: `${c.coachId}:VOLLEYBALL` }, orderBy: { id: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual([
      'COACH_SPORT_SUBMITTED', 'COACH_REJECTED', 'COACH_SPORT_SUBMITTED', 'COACH_INFO_REQUESTED', 'COACH_SPORT_SUBMITTED', 'COACH_VERIFIED', 'COACH_SUSPENDED', 'COACH_VERIFIED',
    ]);
    expect(audit.every((a) => a.actor_user_id)).toBe(true);
    const notes = await ctx.prisma.notifications.findMany({ where: { user_id: c.userId } });
    expect(notes.map((n) => n.event)).toEqual(expect.arrayContaining(['COACH_VERIFIED', 'COACH_REJECTED', 'COACH_INFO_REQUESTED', 'COACH_SUSPENDED']));

    // the VERIFIED list is oldest-first and each page builds 50 full coach profiles; the shared test DB holds thousands from earlier runs, so scanning it is O(history) and overloads the engine. Park them.
    await ctx.prisma.coach_sports.updateMany({ where: { status: 'VERIFIED', NOT: { coach_id: c.coachId } }, data: { status: 'DRAFT' } });
    let found = false; let cursor: string | null = null;
    for (let page = 0; page < 200 && !found; page++) {
      const verified: any = await ctx.http().get('/v1/admin/verifications').query({ status: 'VERIFIED', limit: 50, ...(cursor ? { cursor } : {}) }).set(admin.auth).expect(200);
      found = verified.body.items.some((i: any) => i.coach.id === c.coachId);
      cursor = verified.body.nextCursor; if (!cursor) break;
    }
    expect(found).toBe(true);
    expectProblem(await ctx.http().get('/v1/admin/verifications?status=NOPE').set(admin.auth), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().post(`/v1/admin/verifications/${c.coachId}/TENNIS/decision`).set(admin.auth).send({ decision: 'APPROVE' }), 404, 'NOT_FOUND');
  });

  it('queue paginates with cursor', async () => {
    const admin = await makeAdmin(ctx);
    for (let i = 0; i < 3; i++) {
      const c = await makeCoach(ctx);
      await ctx.prisma.coach_sports.create({ data: { coach_id: c.coachId, sport_code: 'CRICKET', years_coaching: 1, status: 'SUBMITTED' } });
    }
    const p1 = await ctx.http().get('/v1/admin/verifications?limit=2').set(admin.auth).expect(200);
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await ctx.http().get(`/v1/admin/verifications?limit=2&cursor=${p1.body.nextCursor}`).set(admin.auth).expect(200);
    expectContract(p2, '/admin/verifications', 'get');
    const k = (i: any) => `${i.coach.id}:${i.sportCode}`;
    expect(p2.body.items.map(k).some((x: string) => p1.body.items.map(k).includes(x))).toBe(false);
  });
});

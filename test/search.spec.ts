import { batchBody, createTestApp, istInstant, login, makeVenueCoach, TestCtx, verifyCoach } from './support/app';
import { expectContract, expectProblem } from './support/contract';
import { cityId } from '../seed/lib/ref';

describe('discovery: coach search (BR-55, BR-01) and public profile (US-DISC-01, US-COACH-04)', () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await createTestApp();
    // park venues left by earlier runs far away so the random test spots stay isolated
    await ctx.prisma.$executeRaw`UPDATE venues SET lat = 0, lng = 0 WHERE lat >= 20`;
  });
  afterAll(async () => { await ctx.app.close(); });

  // a private patch of central India, >60 km from every launch city (so BR-01 does not apply), unique per test
  const spot = () => ({ lat: 21 + Math.random() * 2, lng: 79 + Math.random() * 2 });
  const off = (g: { lat: number; lng: number }, km: number) => ({ lat: g.lat + km / 111, lng: g.lng });

  async function coachAt(g: { lat: number; lng: number }, name = 'Ravi Kumar', o: { verified?: boolean; batch?: any | null; score?: number | null } = {}) {
    const c = await makeVenueCoach(ctx, name, { ...g, area: 'Kadavanthra' });
    if (o.verified !== false) await verifyCoach(ctx, c.coachId);
    let batch: any = null;
    if (o.batch !== null) batch = (await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, o.batch ?? {})).expect(201)).body;
    if (o.score != null) await ctx.prisma.coach_scores.create({ data: { coach_id: c.coachId, sport_code: 'VOLLEYBALL', score: o.score, r_reviews: 0.5, r_retention: 0.5, r_improvement: 0.5, r_verification: 1, r_responsiveness: 0.5, review_count: 0, active_students: 0 } });
    return { ...c, batch };
  }
  const search = (who: { auth: any }, g: { lat: number; lng: number }, q: Record<string, any> = {}) =>
    ctx.http().get('/v1/search/coaches').query({ lat: g.lat, lng: g.lng, sportCode: 'VOLLEYBALL', ...q }).set(who.auth);
  const ids = (r: any) => r.body.items.map((i: any) => i.coachId);

  it('returns verified coaches with a bookable offering inside the radius, card fields per the contract', async () => {
    const g = spot(); const viewer = await login(ctx);
    const a = await coachAt(g, 'Ravi Kumar', { batch: { feePaise: 250000, capacity: 12 }, score: 862 });
    await coachAt(g, 'Unverified Una', { verified: false });
    await coachAt(g, 'No Offering', { batch: null });
    await coachAt(off(g, 15), 'Far Farhan');
    const res = await search(viewer, g, { radiusKm: 10 }).expect(200);
    expectContract(res, '/search/coaches', 'get');
    expect(ids(res)).toEqual([a.coachId]);
    expect(res.body.items[0]).toMatchObject({
      displayName: 'Ravi Kumar', initials: 'RK', verified: true, sportCode: 'VOLLEYBALL', yearsCoaching: 10, area: expect.stringContaining('Kadavanthra'),
      ratingAvg: null, reviewCount: 0, coachScore: 862, fromFeePaise: 250000, feeUnit: 'MONTH', availabilityLine: '12 seats left in Evening Advanced', availabilityTone: 'success',
    });
    expect(res.body.items[0].distanceKm).toBeLessThan(0.2);
    expect(res.body.items[0].venuePins).toHaveLength(1);
    const wide = await search(viewer, g, { radiusKm: 20 }).expect(200);
    expect(ids(wide)).toHaveLength(2); // the far coach (15 km) is inside 20 km
    expectProblem(await ctx.http().get('/v1/search/coaches').set(viewer.auth), 400, 'VALIDATION_FAILED'); // lat/lng required
    expectProblem(await search(viewer, g, { radiusKm: 7 }), 400, 'VALIDATION_FAILED');
    expectProblem(await ctx.http().get('/v1/search/coaches').query({ lat: g.lat, lng: g.lng }), 401, 'UNAUTHORIZED');
  });

  it('filters: level, age, gender, time of day, weekdays/weekend, venue type, fee, trial, mode, rating, text', async () => {
    const g = spot(); const v = await login(ctx);
    const adv = await coachAt(g, 'Alpha Advanced', { batch: { level: 'ADVANCED', minAge: 18, maxAge: 30, gender: 'WOMEN', feePaise: 300000, trialAllowed: false, schedule: [{ weekday: 6, startTime: '07:00', durationMin: 60 }] } });
    const beg = await coachAt(g, 'Beta Beginner', { batch: { level: 'BEGINNER', minAge: 18, maxAge: 60, gender: 'OPEN', feePaise: 100000, trialAllowed: true, schedule: [{ weekday: 1, startTime: '18:00', durationMin: 60 }] } });
    const q = async (f: any) => ids(await search(v, g, f).expect(200)).sort();
    const both = [adv.coachId, beg.coachId].sort();
    expect(await q({})).toEqual(both);
    expect(await q({ level: 'ADVANCED' })).toEqual([adv.coachId]);
    expect(await q({ age: 40 })).toEqual([beg.coachId]);
    expect(await q({ age: 25 })).toEqual(both);
    expect(await q({ gender: 'WOMEN' })).toEqual([adv.coachId]);
    expect(await q({ timeOfDay: 'MORNING' })).toEqual([adv.coachId]);
    expect(await q({ timeOfDay: 'EVENING' })).toEqual([beg.coachId]);
    expect(await q({ timeOfDay: 'AFTERNOON' })).toEqual([]);
    expect(await q({ days: 'WEEKEND' })).toEqual([adv.coachId]);
    expect(await q({ days: 'WEEKDAYS' })).toEqual([beg.coachId]);
    expect(await q({ venueType: 'INDOOR' })).toEqual(both);
    expect(await q({ venueType: 'SAND' })).toEqual([]);
    expect(await q({ feeMaxPaise: 150000 })).toEqual([beg.coachId]);
    expect(await q({ trialOnly: true })).toEqual([beg.coachId]);
    expect(await q({ mode: 'BATCH' })).toEqual(both);
    expect(await q({ mode: 'ONE_ON_ONE' })).toEqual([]); // no slots yet
    expect(await q({ q: 'alpha' })).toEqual([adv.coachId]);
    expect(await q({ q: 'nobody' })).toEqual([]);
    // rating filter from published reviews only
    const p = await ctx.prisma.players.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), owner_user_id: adv.userId, is_self: true, first_name: 'R', last_name: 'V', dob: new Date('1990-01-01'), gender: 'MALE' } });
    const enrol = await ctx.prisma.enrolments.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-11) + '2', batch_id: beg.batch.id, player_id: p.id, enrolled_by_user_id: adv.userId, status: 'ACTIVE', plan: 'MONTHLY' } });
    await ctx.prisma.reviews.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-11) + '3', coach_id: beg.coachId, sport_code: 'VOLLEYBALL', player_id: p.id, author_user_id: adv.userId, enrolment_id: enrol.id, stars: 5, tags: ['PUNCTUAL'], editable_until: new Date(Date.now() + 86_400_000) } });
    expect(await q({ minRating: 4 })).toEqual([beg.coachId]);
    const card = (await search(v, g).expect(200)).body.items.find((i: any) => i.coachId === beg.coachId);
    expect(card).toMatchObject({ ratingAvg: 5, reviewCount: 1 });
  });

  it('1-on-1: slots qualify a coach (not for batch-only filters); availability lines for full / slots-only', async () => {
    const g = spot(); const v = await login(ctx);
    const full = await coachAt(g, 'Full Fiona', { batch: { capacity: 1 } });
    const slotsOnly = await coachAt(g, 'Slot Sam', { batch: null });
    await ctx.http().post('/v1/slots').set(slotsOnly.auth).send({ sportCode: 'VOLLEYBALL', venueId: slotsOnly.venueId, startsAt: istInstant('07:00', 2), durationMin: 60, pricePaise: 80000 }).expect(201);
    await ctx.http().post('/v1/slots').set(slotsOnly.auth).send({ sportCode: 'VOLLEYBALL', venueId: slotsOnly.venueId, startsAt: istInstant('08:30', 2), durationMin: 60, pricePaise: 60000 }).expect(201);
    const p = await ctx.prisma.players.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), owner_user_id: full.userId, is_self: true, first_name: 'F', last_name: 'F', dob: new Date('1990-01-01'), gender: 'FEMALE' } });
    await ctx.prisma.enrolments.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-11) + '4', batch_id: full.batch.id, player_id: p.id, enrolled_by_user_id: full.userId, status: 'ACTIVE', plan: 'MONTHLY' } });
    const all = (await search(v, g).expect(200)).body.items;
    const f = all.find((i: any) => i.coachId === full.coachId); const s = all.find((i: any) => i.coachId === slotsOnly.coachId);
    expect(f).toMatchObject({ availabilityLine: 'Full · join waitlist for Evening Advanced', availabilityTone: 'info' });
    expect(s).toMatchObject({ availabilityLine: '2 1-on-1 slots this week', availabilityTone: 'success', fromFeePaise: 60000, feeUnit: 'SESSION' });
    const ono = (await search(v, g, { mode: 'ONE_ON_ONE' }).expect(200)).body.items;
    expect(ono.map((i: any) => i.coachId)).toEqual([slotsOnly.coachId]);
    expect(ids(await search(v, g, { mode: 'ONE_ON_ONE', feeMaxPaise: 50000 }))).toEqual([]);
    expect(ids(await search(v, g, { mode: 'ONE_ON_ONE', timeOfDay: 'EVENING' }))).toEqual([]);
    expect(ids(await search(v, g, { mode: 'ONE_ON_ONE', timeOfDay: 'MORNING' }))).toEqual([slotsOnly.coachId]);
    expect(ids(await search(v, g, { level: 'ADVANCED' }))).toEqual([full.coachId]); // batch-only filter ignores slots-only coaches
    // few seats left -> amber
    const low = await coachAt(g, 'Low Lena', { batch: { capacity: 3 } });
    const line = (await search(v, g).expect(200)).body.items.find((i: any) => i.coachId === low.coachId);
    expect(line).toMatchObject({ availabilityLine: '3 seats left in Evening Advanced', availabilityTone: 'warning' });
  });

  it('BR-55 ranking, other sorts, and cursor pagination', async () => {
    const g = spot(); const v = await login(ctx);
    const star = await coachAt(off(g, 6), 'Star Far', { score: 950, batch: { feePaise: 400000 } });   // 0.475 + 0.21 + 0.2 = 0.885
    const near = await coachAt(off(g, 1), 'Near Newbie', { score: null, batch: { feePaise: 100000 } }); // 0 + 0.285 + 0.2 = 0.485
    const mid = await coachAt(off(g, 3), 'Mid Mia', { score: 700, batch: { feePaise: 200000 } });       // 0.35 + 0.255 + 0.2 = 0.805
    expect(ids(await search(v, g, { radiusKm: 10 }).expect(200))).toEqual([star.coachId, mid.coachId, near.coachId]);
    expect(ids(await search(v, g, { sort: 'DISTANCE' }))).toEqual([near.coachId, mid.coachId, star.coachId]);
    expect(ids(await search(v, g, { sort: 'FEE_ASC' }))).toEqual([near.coachId, mid.coachId, star.coachId]);
    expect(ids(await search(v, g, { sort: 'RATING' })).length).toBe(3);
    const p1 = await search(v, g, { limit: 2 }).expect(200);
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await search(v, g, { limit: 2, cursor: p1.body.nextCursor }).expect(200);
    expectContract(p2, '/search/coaches', 'get');
    expect([...ids(p1), ...ids(p2)]).toEqual([star.coachId, mid.coachId, near.coachId]);
    expect(p2.body.nextCursor).toBeNull();
    expectProblem(await search(v, g, { cursor: '!!!' }), 400, 'VALIDATION_FAILED');
  });

  it('BR-01: a sport that is not live in the city is hidden until the threshold or a force-enable', async () => {
    const pune = { lat: 18.5204 + (Math.random() - 0.5) * 0.24, lng: 73.8567 + (Math.random() - 0.5) * 0.24 }; // wide jitter: earlier runs leave coaches in the shared test DB
    const v = await login(ctx);
    const c = await coachAt(pune, 'Pune Pia');
    await ctx.prisma.sport_city_overrides.deleteMany({ where: { sport_code: 'VOLLEYBALL', city_id: cityId('Pune') } });
    expect(ids(await search(v, pune).expect(200))).not.toContain(c.coachId);
    expect((await search(v, pune).expect(200)).body.items).toEqual([]);
    await ctx.prisma.sport_city_overrides.upsert({ where: { sport_code_city_id: { sport_code: 'VOLLEYBALL', city_id: cityId('Pune') } }, update: { force_enabled: true }, create: { sport_code: 'VOLLEYBALL', city_id: cityId('Pune'), force_enabled: true } });
    try { expect(ids(await search(v, pune, { radiusKm: 2 }).expect(200))).toContain(c.coachId); }
    finally { await ctx.prisma.sport_city_overrides.deleteMany({ where: { sport_code: 'VOLLEYBALL', city_id: cityId('Pune') } }); }
  });

  it('public profile: stats per sport, verified flags, credentials, one-on-one offer, favourite and trial-used flags', async () => {
    const g = spot(); const v = await login(ctx);
    const c = await coachAt(g, 'Ravi Kumar', { score: 862 });
    await ctx.prisma.coaches.update({ where: { id: c.coachId }, data: { police_verified: true, bio: 'Setter specialist with a decade of coaching.', languages: ['English', 'Malayalam'] } });
    await ctx.prisma.credentials.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), coach_id: c.coachId, sport_code: 'VOLLEYBALL', type: 'NIS', file_key: 'credential/x.pdf', verified: true } });
    await ctx.prisma.credentials.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-11) + '5', coach_id: c.coachId, sport_code: 'VOLLEYBALL', type: 'FIRST_AID', file_key: 'credential/y.pdf', verified: false } });
    await ctx.http().post('/v1/slots').set(c.auth).send({ sportCode: 'VOLLEYBALL', venueId: c.venueId, startsAt: istInstant('07:00', 2), durationMin: 60, pricePaise: 80000 }).expect(201);
    const res = await ctx.http().get(`/v1/coaches/${c.coachId}`).set(v.auth).expect(200);
    expectContract(res, '/coaches/{coachId}', 'get');
    expect(res.body).toMatchObject({ displayName: 'Ravi Kumar', initials: 'RK', trialAvailable: true, isFavourite: false, trialUsedByPlayerIds: [], oneOnOne: { fromPricePaise: 80000, slotsThisWeek: 1 }, languages: ['English', 'Malayalam'] });
    expect(res.body.credentialsSummary).toEqual([{ label: 'NIS Diploma', tone: 'blue' }, { label: 'Police verified', tone: 'green' }]); // unverified credential hidden
    expect(res.body.sports[0]).toMatchObject({ sportCode: 'VOLLEYBALL', verified: true, coachScore: 862, cityRank: null, reviewCount: 0, activeStudents: 0 });
    expect(res.body.venues).toHaveLength(1);
    // favourite + trial used flags for the caller
    const u = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${v.phone}` } });
    await ctx.prisma.favourites.create({ data: { user_id: u.id, coach_id: c.coachId } });
    const me = await ctx.http().post('/v1/me/roles').set(v.auth).send({ role: 'STUDENT', selfPlayer: { firstName: 'Sneha', lastName: 'Menon', dob: '1995-04-04', gender: 'FEMALE' } }).expect(201);
    const sessions = (await ctx.http().get(`/v1/batches/${c.batch.id}/sessions`).set(c.auth)).body;
    await ctx.http().post('/v1/bookings').set(v.auth).set('Idempotency-Key', `prof-${Date.now()}`).send({ type: 'TRIAL', playerId: me.body.players[0].id, sessionId: sessions[0].id }).expect(201);
    const again = await ctx.http().get(`/v1/coaches/${c.coachId}`).set(v.auth).expect(200);
    expect(again.body.isFavourite).toBe(true);
    expect(again.body.trialUsedByPlayerIds).toEqual([me.body.players[0].id]);
    expectProblem(await ctx.http().get('/v1/coaches/0190a000-0000-7000-8000-000000000000').set(v.auth), 404, 'NOT_FOUND');
  });

  it('unverified coach is reachable by link and labelled; city rank counts better coaches in the city', async () => {
    const v = await login(ctx);
    const unv = await coachAt(spot(), 'Una Unverified', { verified: false });
    const res = await ctx.http().get(`/v1/coaches/${unv.coachId}`).set(v.auth).expect(200);
    expect(res.body.sports[0].verified).toBe(false);
    expect(res.body.credentialsSummary).toContainEqual({ label: 'Unverified', tone: 'orange' });
    expect(res.body.trialAvailable).toBe(false);
    // rank: two verified coaches in the same city, scores 900 and 800
    const city = (await ctx.http().get('/v1/cities')).body.find((x: any) => x.name === 'Bengaluru').id;
    const hi = await coachAt(spot(), 'Hi Score', { score: 900 }); const lo = await coachAt(spot(), 'Lo Score', { score: 800 });
    for (const c of [hi, lo]) await ctx.prisma.users.update({ where: { id: c.userId }, data: { city_id: city } });
    const rank = async (c: any) => (await ctx.http().get(`/v1/coaches/${c.coachId}`).set(v.auth).expect(200)).body.sports[0].cityRank as number;
    const rh = await rank(hi); const rl = await rank(lo);
    expect(rl).toBeGreaterThan(rh); // strictly worse score ranks lower (other runs' coaches may sit in between)
  });

  it('GET /coaches/{id}/batches, /slots, /reviews', async () => {
    const g = spot(); const v = await login(ctx);
    const c = await coachAt(g, 'Ravi Kumar');
    await ctx.http().post('/v1/batches').set(c.auth).send(batchBody(c.venueId, { status: 'DRAFT', title: 'Hidden draft', schedule: [{ weekday: 2, startTime: '06:00', durationMin: 60 }] })).expect(201);
    const batches = await ctx.http().get(`/v1/coaches/${c.coachId}/batches?sportCode=VOLLEYBALL`).set(v.auth).expect(200);
    expectContract(batches, '/coaches/{coachId}/batches', 'get');
    expect(batches.body.map((b: any) => b.title)).toEqual(['Evening Advanced']); // drafts are not public
    for (const [h, d] of [['07:00', 2], ['07:00', 20]] as const) {
      await ctx.http().post('/v1/slots').set(c.auth).send({ sportCode: 'VOLLEYBALL', venueId: c.venueId, startsAt: istInstant(h, d), durationMin: 60, pricePaise: 80000 }).expect(201);
    }
    const slots = await ctx.http().get(`/v1/coaches/${c.coachId}/slots?sportCode=VOLLEYBALL`).set(v.auth).expect(200);
    expectContract(slots, '/coaches/{coachId}/slots', 'get');
    expect(slots.body).toHaveLength(1); // default window is 14 days
    const wide = await ctx.http().get(`/v1/coaches/${c.coachId}/slots?sportCode=VOLLEYBALL&from=${istInstant('00:00', 0).slice(0, 10)}&to=${istInstant('00:00', 25).slice(0, 10)}`).set(v.auth).expect(200);
    expect(wide.body).toHaveLength(2);
    expectProblem(await ctx.http().get(`/v1/coaches/${c.coachId}/slots`).set(v.auth), 400, 'VALIDATION_FAILED'); // sportCode required
    expectProblem(await ctx.http().get(`/v1/coaches/${c.coachId}/slots?sportCode=VOLLEYBALL&from=2026-01-01&to=2026-06-01`).set(v.auth), 400, 'VALIDATION_FAILED');
    // reviews: published only, newest first, cursor
    const p = await ctx.prisma.players.create({ data: { id: '0190a000-0000-7000-8000-' + String(Date.now()).slice(-12), owner_user_id: c.userId, is_self: true, first_name: 'Ananya', last_name: 'Sharma', dob: new Date('2012-01-01'), gender: 'FEMALE' } });
    const mk = async (i: number, status: 'PUBLISHED' | 'HIDDEN') => {
      const b = await ctx.prisma.bookings.create({ data: { id: `0190a000-0000-7000-8000-${String(Date.now()).slice(-9)}${String(i).padStart(3, '0')}`, type: 'TRIAL', player_id: p.id, booked_by_user_id: c.userId, coach_id: c.coachId, sport_code: 'VOLLEYBALL', slot_id: slots.body[0].id, status: 'COMPLETED' } }).catch(() => null);
      void b;
      await ctx.prisma.reviews.create({ data: { id: `0190a000-0000-7000-8001-${String(Date.now()).slice(-9)}${String(i).padStart(3, '0')}`, coach_id: c.coachId, sport_code: 'VOLLEYBALL', player_id: p.id, author_user_id: c.userId, booking_id: b?.id ?? null, enrolment_id: b ? null : undefined, stars: 5 - i, tags: ['PUNCTUAL'], body: `Review ${i}`, status, created_at: new Date(Date.now() - i * 60_000), editable_until: new Date(Date.now() + 86_400_000) } });
    };
    void mk;
    // reviews need a booking or enrolment each; build them through enrolments in separate batches for brevity
    const e = [] as string[];
    for (let i = 0; i < 3; i++) {
      const bt = await ctx.prisma.batches.findFirstOrThrow({ where: { coach_id: c.coachId, status: 'ACTIVE' } });
      const pl = await ctx.prisma.players.create({ data: { id: `0190a000-0000-7000-8002-${String(Date.now()).slice(-9)}${String(i).padStart(3, '0')}`, owner_user_id: c.userId, is_self: false, first_name: `Kid${i}`, last_name: 'Z', dob: new Date('2012-01-01'), gender: 'FEMALE' } });
      const en = await ctx.prisma.enrolments.create({ data: { id: `0190a000-0000-7000-8003-${String(Date.now()).slice(-9)}${String(i).padStart(3, '0')}`, batch_id: bt.id, player_id: pl.id, enrolled_by_user_id: c.userId, status: 'ACTIVE', plan: 'MONTHLY' } });
      await ctx.prisma.reviews.create({ data: { id: `0190a000-0000-7000-8004-${String(Date.now()).slice(-9)}${String(i).padStart(3, '0')}`, coach_id: c.coachId, sport_code: 'VOLLEYBALL', player_id: pl.id, author_user_id: c.userId, enrolment_id: en.id, stars: 5 - i, tags: ['PUNCTUAL', 'SAFE'], body: `Review ${i}`, status: i === 2 ? 'HIDDEN' : 'PUBLISHED', created_at: new Date(Date.now() - i * 60_000), editable_until: new Date(Date.now() + 86_400_000) } });
      e.push(en.id);
    }
    const r1 = await ctx.http().get(`/v1/coaches/${c.coachId}/reviews?limit=1`).set(v.auth).expect(200);
    expectContract(r1, '/coaches/{coachId}/reviews', 'get');
    expect(r1.body.items[0]).toMatchObject({ stars: 5, body: 'Review 0', authorLabel: 'Kid0 Z · verified student', coachReply: null });
    const r2 = await ctx.http().get(`/v1/coaches/${c.coachId}/reviews?limit=5&cursor=${r1.body.nextCursor}`).set(v.auth).expect(200);
    expect(r2.body.items.map((x: any) => x.body)).toEqual(['Review 1']); // HIDDEN excluded
    expect(r2.body.nextCursor).toBeNull();
  });
});

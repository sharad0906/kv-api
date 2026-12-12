import { PrismaClient } from '@prisma/client';
import { uuidV5 } from '../../src/common/ids';
import { coachScore, playerRating } from '../../src/domain/scores';
import { addDays, addMonths, istDateOf, isoWeekday, istToUtc } from '../../src/domain/time';
import sportsJson from '../data/sports.json';
import { seedAcademyOwner } from './academy-demo';
import { seedAdmin } from './admin';
import { CITIES, cityId, seedReference } from './ref';

/** PRD section 16 demo data. Deterministic (fixed PRNG seed, derived ids); dates are relative to "now". Run once per database. */
const NS = '3d8f2b7a-1c64-4e0a-9d2e-5a7b6c8d9e01';
const id = (k: string) => uuidV5(`demo:${k}`, NS);
export const DEMO_LOGINS = { student: '9000000001', parent: '9000000002', coach: '9000000003', freshStudent: '9000000004', freshCoach: '9000000005', academyOwner: '9000000006', admin: '9000000009' };

function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = rng(20261201);
const pick = <T>(a: readonly T[]): T => a[Math.floor(rand() * a.length)];
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const chance = (p: number) => rand() < p;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const D = (date: string) => new Date(`${date}T00:00:00Z`);

const FIRST_F = ['Meera', 'Anjali', 'Divya', 'Lakshmi', 'Priya', 'Neha', 'Kavya', 'Isha', 'Sana', 'Aditi', 'Radhika', 'Nisha', 'Pooja', 'Fatima', 'Shreya', 'Tara', 'Maya', 'Rhea', 'Ishita', 'Leena'];
const FIRST_M = ['Arun', 'Vikram', 'Rohan', 'Nikhil', 'Sanjay', 'Deepak', 'Manoj', 'Rahul', 'Aman', 'Faisal', 'Gautham', 'Harish', 'Jacob', 'Kiran', 'Mohan', 'Naveen', 'Omar', 'Pranav', 'Sameer', 'Varun'];
const LAST = ['Nair', 'Pillai', 'Menon', 'Iyer', 'Reddy', 'Shetty', 'Kulkarni', 'Patil', 'Joshi', 'Deshmukh', 'Varghese', 'Mathew', 'Thomas', 'George', 'Rao', 'Gowda', 'Kamath', 'Bhat', 'Khan', 'Singh'];
const VOLLEY_COACHES = ['Ravi Kumar', 'Prakash K', 'Meera Nair', 'Dinesh Pillai', 'Anjali Thomas', 'Suresh Babu'];
const REVIEW_TEXT: Record<number, string[]> = {
  5: ['Excellent coach, my game improved a lot in two months.', 'Very punctual and patient. Highly recommended.', 'Great drills and clear feedback after every session.'],
  4: ['Good sessions, would like a bit more match practice.', 'Solid coaching and a friendly batch.', 'Helpful and professional.'],
  3: ['Decent coaching but the batch is crowded.', 'Okay overall, timing changes were a little frequent.'],
  2: ['Sessions often start late.'], 1: ['Did not meet expectations.'],
};
const TAGS = ['PUNCTUAL', 'TECHNICAL', 'MOTIVATING', 'SAFE', 'GOOD_WITH_KIDS', 'VALUE_FOR_MONEY'];
const REPLIES = ['Thank you! See you on court.', 'Glad you are enjoying the sessions.', 'Appreciate the feedback, will work on it.'];

async function chunked(rows: any[], fn: (c: any[]) => Promise<unknown>, size = 1500) { for (let i = 0; i < rows.length; i += size) await fn(rows.slice(i, i + size)); }

export async function seedDemo(prisma: PrismaClient, log: (m: string) => void = () => undefined) {
  await seedReference(prisma);
  const adminId = await seedAdmin(prisma);
  await seedFreshLogins(prisma);
  await seedAcademyOwner(prisma, DEMO_LOGINS.academyOwner, log);
  if (await prisma.users.findUnique({ where: { phone_e164: `+91${DEMO_LOGINS.coach}` } })) { log('demo data already present: nothing to do (reset the database to reseed)'); return { skipped: true }; }

  const now = new Date();
  const today = istDateOf(now);
  const sports = (sportsJson.sports as any[]).map((s) => ({ code: s.code as string, venueTypes: s.venueTypes.map((v: any) => v.code as string) }));
  const skillRows = await prisma.sport_skills.findMany({ where: { active: true } });
  const skillsOf = (code: string) => skillRows.filter((k) => k.sport_code === code).map((k) => k.code);
  const cityNames = CITIES.map((c) => c.name);
  const cityPoint = (name: string) => { const c = CITIES.find((x) => x.name === name)!; return { lat: c.lat + (rand() - 0.5) * 0.12, lng: c.lng + (rand() - 0.5) * 0.12 }; };
  const AREAS: Record<string, string[]> = { Kochi: ['Kadavanthra', 'Edappally', 'Panampilly Nagar', 'Fort Kochi', 'Vyttila'], Bengaluru: ['Indiranagar', 'Koramangala', 'Whitefield', 'HSR Layout', 'Jayanagar'], Pune: ['Kothrud', 'Baner', 'Viman Nagar', 'Aundh', 'Hadapsar'] };

  // ---------- reference overrides: every sport is live in every launch city (BR-01) ----------
  await prisma.sport_city_overrides.createMany({ data: sports.flatMap((s) => cityNames.map((c) => ({ sport_code: s.code, city_id: cityId(c), force_enabled: true }))), skipDuplicates: true });

  // ---------- users ----------
  const users: any[] = []; const roles: any[] = [];
  const addUser = (key: string, phone: string, name: string, role: string, city: string, extra: any = {}) => {
    const uid = id(`user:${key}`);
    users.push({ id: uid, phone_e164: `+91${phone}`, name, city_id: cityId(city), last_active_role: role, kyc_status: role === 'STUDENT' ? 'NOT_STARTED' : 'PASSED', created_at: new Date(now.getTime() - 120 * 86_400_000), updated_at: now, ...extra });
    roles.push({ user_id: uid, role });
    return uid;
  };

  // ---------- coaches (6 per sport), academy, venues ----------
  const academyAdmin = addUser('academy-admin', '9100000000', 'Joseph Mathew', 'ACADEMY_ADMIN', 'Kochi');
  const academyId = id('academy:kochi');
  const coaches: any[] = []; const coachSports: any[] = []; const venues: any[] = []; const venueSports: any[] = []; const creds: any[] = []; const audits: any[] = [];
  type CoachRec = { id: string; userId: string; sport: string; k: number; city: string; verified: boolean; police: boolean; venueId: string; name: string; firstVerified: Date | null; academy: boolean; nis: boolean };
  const coachRecs: CoachRec[] = [];
  const nameUsed = new Set<string>(VOLLEY_COACHES);
  sports.forEach((s, si) => {
    for (let k = 0; k < 6; k++) {
      const n = si * 6 + k;
      const volleyball = s.code === 'VOLLEYBALL';
      let name = volleyball ? VOLLEY_COACHES[k] : '';
      while (!name) { const c = `${chance(0.5) ? pick(FIRST_M) : pick(FIRST_F)} ${pick(LAST)}`; if (!nameUsed.has(c)) { nameUsed.add(c); name = c; } }
      const academy = (s.code === 'CRICKET' || s.code === 'FOOTBALL') && k < 2;
      const city = academy ? 'Kochi' : (['Kochi', 'Kochi', 'Bengaluru', 'Bengaluru', 'Pune', 'Pune'][k]);
      const phone = volleyball && k === 0 ? DEMO_LOGINS.coach : `91000${String(n + 1).padStart(5, '0')}`;
      const uid = addUser(`coach:${n}`, phone, name, 'COACH', city);
      const cid = id(`coach:${n}`);
      const verified = k < 5; const police = k < 3 || k === 4 || volleyball && k === 0;
      const firstVerified = verified ? new Date(now.getTime() - (k === 0 ? 400 : k === 1 ? 20 : int(30, 300)) * 86_400_000) : null;
      const vid = id(`venue:${n}`);
      coaches.push({
        id: cid, user_id: uid, display_name: name, bio: `${name} has coached ${s.code.toLowerCase().replace('_', ' ')} for ${int(4, 18)} years across school and club teams in ${city}.`.padEnd(120, ' '),
        languages: ['English', city === 'Kochi' ? 'Malayalam' : city === 'Bengaluru' ? 'Kannada' : 'Marathi'], police_verified: police, first_verified_at: firstVerified,
        academy_id: academy ? academyId : null, payout_method: verified ? 'UPI' : null, payout_masked: verified ? `${name[0].toLowerCase()}•••@okhdfc` : null, payout_ref: verified ? `fa_demo_${n}` : null, payout_verified: verified,
        created_at: new Date(now.getTime() - 150 * 86_400_000), updated_at: now,
      });
      const nis = k < 3;
      coachSports.push({
        coach_id: cid, sport_code: s.code, years_coaching: volleyball && k === 0 ? 12 : int(3, 20), playing_level: pick(['CLUB', 'DISTRICT', 'STATE', 'NATIONAL']),
        specialisations: volleyball && k === 0 ? ['Setting', 'Serving'] : [], headline: volleyball && k === 0 ? 'Setter & serve specialist' : null,
        status: verified ? 'VERIFIED' : 'SUBMITTED', verified_at: firstVerified, created_at: new Date(now.getTime() - 140 * 86_400_000),
      });
      creds.push({ id: id(`cred:${n}`), coach_id: cid, sport_code: s.code, type: nis ? 'NIS' : k === 4 ? 'FEDERATION_LICENCE' : 'PLAYING_CERTIFICATE', issuer: nis ? 'NIS Patiala' : 'State association', year: int(2008, 2022), file_key: `demo/credentials/${n}.pdf`, verified });
      if (verified) audits.push({ actor_user_id: adminId, action: 'COACH_VERIFIED', entity_type: 'coach_sport', entity_id: `${cid}:${s.code}`, after: { status: 'VERIFIED' }, created_at: firstVerified });
      if (!academy) {
        const p = cityPoint(city);
        venues.push({ id: vid, owner_coach_id: cid, academy_id: null, name: volleyball && k === 0 ? 'Marine Drive Courts' : `${pick(AREAS[city])} ${pick(['Sports Hub', 'Arena', 'Courts', 'Ground'])} ${n}`, address: `${int(1, 99)} Main Road, ${city}`, area: pick(AREAS[city]), city_id: cityId(city), pincode: city === 'Kochi' ? '682020' : city === 'Bengaluru' ? '560038' : '411038', lat: p.lat.toFixed(6), lng: p.lng.toFixed(6), facilities: ['Parking', 'Drinking water'], created_at: now });
        venueSports.push({ venue_id: vid, sport_code: s.code, venue_type: s.venueTypes[0] });
      }
      coachRecs.push({ id: cid, userId: uid, sport: s.code, k, city, verified, police, venueId: vid, name, firstVerified, academy, nis });
    }
  });
  // academy venues (3) shared by the four academy coaches
  const academyVenues = [0, 1, 2].map((i) => { const p = cityPoint('Kochi'); return { id: id(`venue:academy:${i}`), owner_coach_id: null, academy_id: academyId, name: `Kochi Sports Academy ${['Main Ground', 'Indoor Hall', 'Turf'][i]}`, address: `${int(1, 40)} Marine Drive, Kochi`, area: pick(AREAS.Kochi), city_id: cityId('Kochi'), pincode: '682031', lat: p.lat.toFixed(6), lng: p.lng.toFixed(6), facilities: ['Changing rooms', 'Floodlights'], created_at: now }; });
  venues.push(...academyVenues);
  academyVenues.forEach((v) => { venueSports.push({ venue_id: v.id, sport_code: 'CRICKET', venue_type: 'NETS' }, { venue_id: v.id, sport_code: 'FOOTBALL', venue_type: 'TURF' }); });
  coachRecs.filter((c) => c.academy).forEach((c, i) => (c.venueId = academyVenues[i % 3].id));

  // ---------- players: 260 adults (own accounts) + 40 children under 8 parents ----------
  const players: any[] = []; const playerSports: any[] = []; const consents: any[] = [];
  type PRec = { id: string; userId: string; city: string; age: number; gender: string; sport: string; name: string; child: boolean; prop: number };
  const pRecs: PRec[] = [];
  const dobFor = (age: number) => { const d = new Date(now); d.setUTCFullYear(d.getUTCFullYear() - age); d.setUTCDate(d.getUTCDate() - int(0, 300)); return d; };
  const mkPlayer = (key: string, owner: string, self: boolean, first: string, last: string, age: number, gender: string, city: string, sport: string, child: boolean) => {
    const pid = id(`player:${key}`);
    players.push({ id: pid, owner_user_id: owner, is_self: self, first_name: first, last_name: last, dob: dobFor(age), gender, city_id: cityId(city), created_at: new Date(now.getTime() - 110 * 86_400_000), updated_at: now });
    playerSports.push({ player_id: pid, sport_code: sport, level: pick(['BEGINNER', 'INTERMEDIATE', 'ADVANCED']), attributes: {} });
    pRecs.push({ id: pid, userId: owner, city, age, gender, sport, name: `${first} ${last}`, child, prop: 0.55 + rand() * 0.43 });
    return pid;
  };
  const adultNames: [string, string, string][] = [['Sneha', 'Menon', 'FEMALE'], ['Arjun', 'Joseph', 'MALE'], ['Thomas', 'V', 'MALE']];
  for (let i = 0; i < 260; i++) {
    const [first, last, gender] = adultNames[i] ?? (chance(0.5) ? [pick(FIRST_F), pick(LAST), 'FEMALE'] : [pick(FIRST_M), pick(LAST), 'MALE']);
    const volleyKochi = i < 15; // fills Ravi's evening batch (12 seats) and its waitlist
    const city = volleyKochi ? 'Kochi' : pick(['Kochi', 'Kochi', 'Bengaluru', 'Pune']);
    const phone = i === 0 ? DEMO_LOGINS.student : `92000${String(i + 1).padStart(5, '0')}`;
    const uid = addUser(`adult:${i}`, phone, `${first} ${last}`, 'STUDENT', city);
    mkPlayer(`adult:${i}`, uid, true, first, last, volleyKochi ? int(20, 36) : int(18, 45), gender, city, volleyKochi ? 'VOLLEYBALL' : pick(sports).code, false);
  }
  const parents = [DEMO_LOGINS.parent, ...Array.from({ length: 7 }, (_, i) => `93000${String(i + 1).padStart(5, '0')}`)];
  const childCounts = [2, 6, 6, 6, 6, 6, 6, 2];
  let childIdx = 0;
  parents.forEach((phone, pi) => {
    const city = pi === 0 ? 'Kochi' : pick(cityNames);
    const lastName = pi === 0 ? 'S' : pick(LAST);
    const uid = addUser(`parent:${pi}`, phone, pi === 0 ? 'Lakshmi S' : `${pick(FIRST_F)} ${lastName}`, 'PARENT', city);
    for (let c = 0; c < childCounts[pi]; c++) {
      const first = pi === 0 && c === 0 ? 'Ananya' : pi === 0 && c === 1 ? 'Kabir' : chance(0.5) ? pick(FIRST_F) : pick(FIRST_M);
      const gender = pi === 0 && c === 0 ? 'FEMALE' : pi === 0 && c === 1 ? 'MALE' : FIRST_F.includes(first) ? 'FEMALE' : 'MALE';
      const sport = pi === 0 ? (c === 0 ? 'VOLLEYBALL' : 'FOOTBALL') : pick(sports).code;
      const pid = mkPlayer(`child:${childIdx++}`, uid, false, first, lastName, pi === 0 && c === 0 ? 12 : int(8, 16), gender, city, sport, true);
      consents.push({ id: id(`consent:${pid}:dp`), player_id: pid, parent_user_id: uid, type: 'DATA_PROCESSING', granted: true, text_version: '2026-12-01', method: 'IN_APP_CHECKBOX_AFTER_KYC', created_at: new Date(now.getTime() - 100 * 86_400_000) });
      if (chance(0.5) || pi === 0) consents.push({ id: id(`consent:${pid}:lb`), player_id: pid, parent_user_id: uid, type: 'LEADERBOARD_PUBLIC', granted: true, text_version: '2026-12-01', method: 'IN_APP_CHECKBOX_AFTER_KYC', created_at: new Date(now.getTime() - 100 * 86_400_000) });
    }
  });

  // ---------- batches (80) ----------
  const batches: any[] = []; const schedules: any[] = [];
  type BRec = { id: string; coachId: string; coachUser: string; sport: string; city: string; venueId: string; minAge: number; maxAge: number; gender: string; cap: number; fee: number; feeType: string; title: string; schedule: { weekday: number; start: string; dur: number }[]; verified: boolean; taken: number; waitlist: number; kids: boolean };
  const bRecs: BRec[] = [];
  const PATTERNS = [[1, 3], [2, 4], [6, 7], [5], [1, 3, 5], [2, 4, 6]];
  const TIMES = ['06:00', '07:00', '17:00', '18:00', '19:00'];
  const batchStart = addDays(today, -100);
  const mkBatch = (key: string, c: CoachRec, o: Partial<BRec> & { title: string }) => {
    const bid = id(`batch:${key}`);
    const feeType = o.feeType ?? 'MONTHLY';
    const schedule = o.schedule ?? PATTERNS[int(0, PATTERNS.length - 1)].map((w) => ({ weekday: w, start: pick(TIMES), dur: pick([60, 90]) }));
    const rec: BRec = { id: bid, coachId: c.id, coachUser: c.userId, sport: c.sport, city: c.city, venueId: c.venueId, minAge: o.minAge ?? 16, maxAge: o.maxAge ?? 50, gender: o.gender ?? 'OPEN', cap: o.cap ?? int(10, 20), fee: o.fee ?? pick([150000, 200000, 250000, 300000, 350000, 450000]), feeType, title: o.title, schedule, verified: c.verified, taken: 0, waitlist: 0, kids: (o.maxAge ?? 50) <= 17 };
    bRecs.push(rec);
    batches.push({
      id: bid, coach_id: c.id, sport_code: c.sport, venue_id: c.venueId, title: rec.title, level: o.title.includes('Advanced') ? 'ADVANCED' : pick(['BEGINNER', 'INTERMEDIATE', 'ADVANCED']), min_age: rec.minAge, max_age: rec.maxAge, gender: rec.gender,
      capacity: rec.cap, fee_type: feeType, fee_paise: feeType === 'PER_SESSION' ? 60000 : rec.fee, package_sessions: feeType === 'PACKAGE' ? 10 : null, package_valid_days: feeType === 'PACKAGE' ? 60 : null,
      quarterly_enabled: feeType === 'MONTHLY' && key.length % 3 === 0, quarterly_discount_pct: feeType === 'MONTHLY' && key.length % 3 === 0 ? 10 : 0, trial_allowed: true, trial_fee_paise: 0,
      start_date: D(batchStart), status: 'ACTIVE', created_at: D(batchStart), updated_at: now,
    });
    schedule.forEach((s, i) => schedules.push({ id: id(`sched:${key}:${i}`), batch_id: bid, weekday: s.weekday, start_time: new Date(`1970-01-01T${s.start}:00Z`), duration_min: s.dur }));
  };
  const verifiedCoachRecs = coachRecs.filter((c) => c.verified);
  const ravi = coachRecs.find((c) => c.name === 'Ravi Kumar')!;
  verifiedCoachRecs.forEach((c, i) => {
    if (c === ravi) {
      mkBatch('ravi:evening', c, { title: 'Evening Advanced', minAge: 18, maxAge: 40, cap: 12, fee: 250000, schedule: [{ weekday: 1, start: '18:00', dur: 90 }, { weekday: 3, start: '18:00', dur: 90 }] });
      mkBatch('ravi:juniors', c, { title: 'Weekend Juniors', minAge: 8, maxAge: 16, cap: 16, fee: 180000, schedule: [{ weekday: 6, start: '07:00', dur: 60 }, { weekday: 7, start: '07:00', dur: 60 }] });
      return;
    }
    const feeType = i % 10 === 3 ? 'PER_SESSION' : i % 10 === 7 ? 'PACKAGE' : 'MONTHLY';
    const pune = c.city === 'Pune';
    mkBatch(`first:${i}`, c, { title: pune ? 'Open Batch' : feeType === 'MONTHLY' ? pick(['Morning Fitness', 'Evening Batch', 'Skills Lab', 'Weekday Regulars']) : 'Drop-in Practice', feeType, minAge: pune ? 8 : 16, maxAge: pune ? 60 : 50, gender: i % 11 === 5 ? 'WOMEN' : 'OPEN', cap: i === 8 || i === 21 ? 6 : int(10, 20) });
  });
  const seconds = verifiedCoachRecs.filter((c) => c !== ravi && c.k < 3);
  let nSecond = 0;
  for (const c of seconds) { if (batches.length >= 80) break; const kids = c.police; mkBatch(`second:${c.id}`, c, { title: kids ? 'Junior Development' : 'Advanced Training', minAge: kids ? 8 : 16, maxAge: kids ? 16 : 50, cap: int(10, 18), gender: kids && nSecond % 7 === 3 ? 'GIRLS' : 'OPEN' }); nSecond++; }
  while (batches.length < 80) { const c = verifiedCoachRecs[batches.length % verifiedCoachRecs.length]; if (c === ravi) { nSecond++; continue; } mkBatch(`extra:${batches.length}`, c, { title: 'Weekend Batch', minAge: 16, maxAge: 50, cap: int(10, 18), schedule: [{ weekday: 6, start: '16:00', dur: 90 }] }); }

  // ---------- sessions (100 days back, 4 weeks ahead) ----------
  const sessions: any[] = []; const sessByBatch = new Map<string, { id: string; date: string; startsAt: Date; endsAt: Date }[]>();
  for (const b of bRecs) {
    const list: { id: string; date: string; startsAt: Date; endsAt: Date }[] = [];
    for (let d = batchStart; d <= addDays(today, 28); d = addDays(d, 1)) {
      const wd = isoWeekday(d);
      for (const s of b.schedule) {
        if (s.weekday !== wd) continue;
        const startsAt = istToUtc(d, s.start); const endsAt = new Date(startsAt.getTime() + s.dur * 60_000);
        const sid = id(`session:${b.id}:${startsAt.toISOString()}`);
        list.push({ id: sid, date: d, startsAt, endsAt });
        sessions.push({ id: sid, kind: 'BATCH', batch_id: b.id, coach_id: b.coachId, sport_code: b.sport, venue_id: b.venueId, starts_at: startsAt, ends_at: endsAt, status: endsAt < now ? 'COMPLETED' : 'SCHEDULED', created_at: D(batchStart) });
      }
    }
    sessByBatch.set(b.id, list);
  }

  // ---------- enrolments, participants, attendance, payments ----------
  const enrolments: any[] = []; const participants: any[] = []; const attendance: any[] = []; const payments: any[] = []; const invoices: any[] = [];
  type ERec = { id: string; player: PRec; batch: BRec; status: string; firstStart: string; cycleEnd: string | null; attended: number; attendedLast60: number; expectedLast60: number; attendedLast30: boolean; userId: string };
  const eRecs: ERec[] = [];
  const invCounter = new Map<string, number>(); let payN = 0;
  const fyOf = (d: string) => { const y = Number(d.slice(0, 4)); const s = d.slice(5) >= '04-01' ? y : y - 1; return `${s}-${String(s + 1).slice(2)}`; };
  const eligible = (p: PRec, b: BRec) => p.age >= b.minAge && p.age <= b.maxAge && (b.gender === 'OPEN' || (['WOMEN', 'GIRLS'].includes(b.gender) ? p.gender === 'FEMALE' : p.gender === 'MALE')) && (!p.child || b.verified);
  const enrol = (p: PRec, b: BRec, status: string) => {
    const eid = id(`enrol:${b.id}:${p.id}`);
    const paid = status !== 'WAITLISTED' && status !== 'PENDING_PAYMENT';
    const planned = b.feeType === 'MONTHLY' ? 'MONTHLY' : b.feeType;
    let cycleStart: string | null = null; let cycleEnd: string | null = null; let firstStart = addDays(today, -int(20, 90)); let remaining: number | null = null;
    if (planned === 'MONTHLY') {
      if (status === 'RENEWAL_DUE') { cycleEnd = addDays(today, int(1, 2)); cycleStart = addMonths(addDays(cycleEnd, 1), -1); firstStart = addMonths(cycleStart, -int(1, 2)); }
      else if (status === 'LAPSED') { cycleEnd = addDays(today, -int(4, 20)); cycleStart = addMonths(addDays(cycleEnd, 1), -1); firstStart = addMonths(cycleStart, -int(0, 2)); }
      else { cycleStart = firstStart; while (addDays(addMonths(cycleStart, 1), -1) < today) cycleStart = addMonths(cycleStart, 1); cycleEnd = addDays(addMonths(cycleStart, 1), -1); }
    } else if (planned === 'PACKAGE') { firstStart = addDays(today, -int(5, 40)); cycleStart = firstStart; cycleEnd = addDays(firstStart, 59); remaining = int(3, 8); }
    else { firstStart = addDays(today, -int(1, 20)); cycleStart = firstStart; remaining = 1; }
    if (p.userId === id('user:adult:0') && status === 'ACTIVE') firstStart = addDays(today, -80); // demo student: long history so Home shows rating and rank
    if (firstStart < batchStart) firstStart = batchStart;
    const prop = p.userId === id('user:adult:0') ? 0.95 : p.prop;
    enrolments.push({
      id: eid, batch_id: b.id, player_id: p.id, enrolled_by_user_id: p.userId, status, plan: planned,
      cycle_start: cycleStart ? D(cycleStart) : null, cycle_end: cycleEnd ? D(cycleEnd) : null, sessions_remaining: remaining, waitlist_position: status === 'WAITLISTED' ? ++b.waitlist : null,
      created_at: D(firstStart), updated_at: now, ends_at_cycle_end: status === 'CANCELLED',
    });
    const rec: ERec = { id: eid, player: p, batch: b, status, firstStart, cycleEnd, attended: 0, attendedLast60: 0, expectedLast60: 0, attendedLast30: false, userId: p.userId };
    if (paid && ['ACTIVE', 'RENEWAL_DUE', 'LAPSED', 'CANCELLED'].includes(status)) {
      const list = sessByBatch.get(b.id) ?? [];
      let n = 0;
      for (const s of list) {
        if (s.date < firstStart) continue;
        if (cycleEnd && s.date > cycleEnd) continue;
        if (planned === 'PER_SESSION' && n >= 1) break; if (planned === 'PACKAGE' && n >= (remaining ?? 0) + 4) break;
        n++;
        participants.push({ session_id: s.id, player_id: p.id, enrolment_id: eid, is_trial: false });
        if (s.endsAt < now) {
          const present = chance(prop);
          attendance.push({ session_id: s.id, player_id: p.id, status: present ? 'PRESENT' : chance(0.3) ? 'EXCUSED' : 'ABSENT', source: 'COACH', marked_by_user_id: b.coachUser, marked_at: s.endsAt });
          const ageDays = (now.getTime() - s.startsAt.getTime()) / 86_400_000;
          if (ageDays <= 60) { rec.expectedLast60++; if (present) rec.attendedLast60++; }
          if (present) { rec.attended++; if (ageDays <= 30) rec.attendedLast30 = true; }
        }
      }
      // one captured payment per cycle since the first purchase
      let cs = firstStart; const lastStart = cycleStart ?? firstStart; const guard = planned === 'MONTHLY' ? 4 : 1;
      for (let g = 0; g < guard && cs <= lastStart; g++) {
        payN++;
        const capturedAt = istToUtc(cs, '10:15'); const amount = b.feeType === 'PER_SESSION' ? 60000 : b.feeType === 'PACKAGE' ? 400000 : b.fee;
        const coach = coachRecs.find((c) => c.id === b.coachId)!;
        const free = coach.firstVerified && capturedAt.getTime() - coach.firstVerified.getTime() < 90 * 86_400_000;
        const pid = id(`pay:${eid}:${g}`);
        payments.push({ id: pid, payer_user_id: p.userId, purpose: g === 0 ? 'ENROLMENT' : 'RENEWAL', enrolment_id: eid, coach_id: b.coachId, amount_paise: amount, commission_paise: free ? 0 : Math.round(amount * 0.1), status: 'CAPTURED', gateway: 'razorpay', gateway_order_id: `order_demo_${payN}`, gateway_payment_id: `pay_demo_${payN}`, method: pick(['upi', 'upi', 'card']), idempotency_key: `demo-${payN}`, captured_at: capturedAt, created_at: capturedAt, updated_at: capturedAt });
        const fy = fyOf(cs); const seq = (invCounter.get(fy) ?? 0) + 1; invCounter.set(fy, seq);
        invoices.push({ id: id(`inv:${pid}`), payment_id: pid, number: `KV/${fy}/${String(seq).padStart(6, '0')}`, coach_gstin: null, amount_paise: amount, issued_at: capturedAt });
        cs = addMonths(cs, 1);
      }
    }
    eRecs.push(rec);
    return rec;
  };

  // Ravi's evening batch: first 12 players are enrolled, the next 3 wait (Sneha is first in line to be ACTIVE)
  const raviEvening = bRecs.find((b) => b.title === 'Evening Advanced' && b.coachId === ravi.id)!;
  const raviJuniors = bRecs.find((b) => b.title === 'Weekend Juniors' && b.coachId === ravi.id)!;
  pRecs.slice(0, 15).forEach((p, i) => { raviEvening.taken += i < 12 ? 1 : 0; enrol(p, raviEvening, i < 12 ? 'ACTIVE' : 'WAITLISTED'); });
  const ananya = pRecs.find((p) => p.name === 'Ananya S')!;
  enrol(ananya, raviJuniors, 'ACTIVE'); raviJuniors.taken++;
  const chosen = new Set(eRecs.map((e) => e.player.id));
  for (const p of pRecs) {
    if (chosen.has(p.id)) continue;
    const opts = bRecs.filter((b) => b.sport === p.sport && b.city === p.city && eligible(p, b) && b.taken < b.cap && b.id !== raviEvening.id);
    let b = opts.length ? pick(opts) : bRecs.filter((x) => x.city === p.city && eligible(p, x) && x.taken < x.cap && x.sport === p.sport)[0]; // same city only: a demo user never sees another city's batch
    if (!b && p.child) { // no eligible batch at home: the child stays with relatives where one exists, so the player's own city moves with the enrolment
      b = bRecs.filter((x) => eligible(p, x) && x.taken < x.cap && x.sport === p.sport)[0];
      if (b) { p.city = b.city; const row = players.find((r) => r.id === p.id); if (row) row.city_id = cityId(b.city); }
    }
    if (!b) continue;
    const roll = rand();
    const status = roll < 0.86 ? 'ACTIVE' : roll < 0.9 ? 'RENEWAL_DUE' : roll < 0.94 ? 'LAPSED' : roll < 0.97 ? 'CANCELLED' : 'ACTIVE';
    if (status === 'ACTIVE' || status === 'RENEWAL_DUE') b.taken++;
    enrol(p, b, status);
  }
  // a few waitlisted players on the two small batches
  for (const b of bRecs.filter((x) => x.cap <= 6)) for (const p of pRecs.filter((q) => q.sport === b.sport && q.city === b.city && eligible(q, b) && !eRecs.some((e) => e.player.id === q.id && e.batch.id === b.id)).slice(0, 2)) enrol(p, b, 'WAITLISTED');

  // ---------- one-on-one slots and a few completed bookings (Ravi) ----------
  const slots: any[] = []; const bookings: any[] = []; const oneOnOneSessions: any[] = []; const oneOnOneParts: any[] = []; const oneOnOneAtt: any[] = [];
  for (let d = 1; d <= 12; d++) for (const t of ['06:30', '07:45']) {
    if (isoWeekday(addDays(today, d)) > 5 && t === '07:45') continue;
    slots.push({ id: id(`slot:open:${d}:${t}`), coach_id: ravi.id, sport_code: 'VOLLEYBALL', venue_id: ravi.venueId, starts_at: istToUtc(addDays(today, d), t), duration_min: 60, buffer_min: 0, price_paise: 80000, status: 'OPEN', created_at: now });
  }
  [3, 9, 17].forEach((back, i) => {
    const p = pRecs[i]; const startsAt = istToUtc(addDays(today, -back), '07:00'); const sl = id(`slot:past:${i}`); const bk = id(`booking:past:${i}`); const ss = id(`session:1on1:${i}`);
    slots.push({ id: sl, coach_id: ravi.id, sport_code: 'VOLLEYBALL', venue_id: ravi.venueId, starts_at: startsAt, duration_min: 60, buffer_min: 0, price_paise: 80000, status: 'BOOKED', created_at: now });
    bookings.push({ id: bk, type: 'ONE_ON_ONE', player_id: p.id, booked_by_user_id: p.userId, coach_id: ravi.id, sport_code: 'VOLLEYBALL', session_id: ss, slot_id: sl, price_paise: 80000, status: 'COMPLETED', created_at: addDaysDate(startsAt, -2) });
    oneOnOneSessions.push({ id: ss, kind: 'ONE_ON_ONE', batch_id: null, coach_id: ravi.id, sport_code: 'VOLLEYBALL', venue_id: ravi.venueId, starts_at: startsAt, ends_at: new Date(startsAt.getTime() + 3_600_000), status: 'COMPLETED', created_at: startsAt });
    oneOnOneParts.push({ session_id: ss, player_id: p.id, booking_id: bk, is_trial: false });
    oneOnOneAtt.push({ session_id: ss, player_id: p.id, status: 'PRESENT', source: 'COACH', marked_by_user_id: ravi.userId, marked_at: new Date(startsAt.getTime() + 3_600_000) });
  });

  // ---------- reviews ----------
  const reviews: any[] = [];
  const stars = () => { const r = rand(); return r < 0.5 ? 5 : r < 0.82 ? 4 : r < 0.94 ? 3 : r < 0.98 ? 2 : 1; };
  for (const e of eRecs) {
    if (!['ACTIVE', 'RENEWAL_DUE', 'LAPSED'].includes(e.status) || e.attended < 4 || !chance(0.5)) continue;
    const st = stars(); const created = new Date(now.getTime() - int(1, 55) * 86_400_000);
    reviews.push({
      id: id(`review:${e.id}`), coach_id: e.batch.coachId, sport_code: e.batch.sport, player_id: e.player.id, author_user_id: e.userId, enrolment_id: e.id, stars: st,
      tags: [...new Set([pick(TAGS), pick(TAGS)])].slice(0, int(1, 2)), body: pick(REVIEW_TEXT[st]), coach_reply: st >= 4 && chance(0.3) ? pick(REPLIES) : null, status: 'PUBLISHED', editable_until: new Date(created.getTime() + 7 * 86_400_000), created_at: created,
    });
  }

  // ---------- assessments (two months) ----------
  const assessments: any[] = []; const assessScores: any[] = [];
  const thisMonth = `${today.slice(0, 7)}-01`; const lastMonth = addMonths(thisMonth, -1);
  const meanByPlayerSport = new Map<string, { first: number; last: number }>();
  for (const e of eRecs) {
    if (!['ACTIVE', 'RENEWAL_DUE'].includes(e.status) || e.attended < 8) continue;
    const skills = skillsOf(e.batch.sport); if (!skills.length) continue;
    const ability = int(3, 7); const prev: number[] = []; const cur: number[] = [];
    const a1 = id(`assess:${e.id}:1`); const a2 = id(`assess:${e.id}:2`);
    for (const [aid, month, arr] of [[a1, lastMonth, prev], [a2, thisMonth, cur]] as [string, string, number[]][]) {
      skills.forEach((sk, i) => { const base = ability + (i % 3) - 1 + (arr === cur ? int(0, 2) : 0); const sc = clamp(base, 1, 10); arr.push(sc); assessScores.push({ assessment_id: aid, skill_code: sk, is_custom: false, score: sc }); });
      const created = month === thisMonth ? new Date(Math.min(now.getTime(), istToUtc(addDays(thisMonth, 2), '20:00').getTime())) : istToUtc(addDays(month, 24), '20:00');
      assessments.push({ id: aid, player_id: e.player.id, coach_id: e.batch.coachId, sport_code: e.batch.sport, batch_id: e.batch.id, period_month: D(month), note: month === thisMonth ? 'Good progress this month, keep working on consistency.' : 'Solid base. Focus on footwork and timing.', created_at: created, updated_at: created });
    }
    const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
    meanByPlayerSport.set(`${e.player.id}|${e.batch.sport}|${e.batch.coachId}`, { first: mean(prev), last: mean(cur) });
  }

  // ---------- player ratings (BR-22) and coach scores (BR-20) from the data above ----------
  const ratings: any[] = [];
  for (const [key, m] of meanByPlayerSport) {
    const [pid, sport, coachId] = key.split('|');
    const es = eRecs.filter((e) => e.player.id === pid && e.batch.sport === sport);
    const att = es.reduce((s, e) => s + e.attended, 0); if (att < 4) continue;
    const exp = es.reduce((s, e) => s + e.expectedLast60, 0); const rate = exp ? es.reduce((s, e) => s + e.attendedLast60, 0) / exp : 1;
    const verified = coachRecs.find((c) => c.id === coachId)!.verified;
    const r = playerRating({ templateScores: Array(8).fill(m.last), coachVerified: verified, attendanceRate60d: rate });
    ratings.push({ player_id: pid, sport_code: sport, rating: playerRating({ templateScores: [m.last], coachVerified: verified, attendanceRate60d: rate }).rating, mean_skill: m.last.toFixed(2), verified_factor: r.v.toFixed(2), attendance_factor: r.a.toFixed(2), computed_at: now });
  }
  const scores: any[] = [];
  for (const c of coachRecs.filter((x) => x.verified)) {
    const rv = reviews.filter((r) => r.coach_id === c.id); const n = rv.length; const sum = rv.reduce((s, r) => s + r.stars, 0);
    const es = eRecs.filter((e) => e.batch.coachId === c.id && ['ACTIVE', 'RENEWAL_DUE'].includes(e.status));
    const old = eRecs.filter((e) => e.batch.coachId === c.id && e.firstStart <= addDays(today, -60) && e.status !== 'WAITLISTED');
    const retention = old.length >= 5 ? old.filter((e) => e.attendedLast30).length / old.length : null;
    const deltas = [...meanByPlayerSport.entries()].filter(([k]) => k.endsWith(`|${c.id}`)).map(([, m]) => m.last - m.first);
    const imp = deltas.length >= 3 ? deltas.reduce((s, x) => s + x, 0) / deltas.length : null;
    const res = coachScore({ reviewCount: n, sumStars: sum, retention, meanSkillDelta: imp, verification: { verified: true, policeVerified: c.police, nisOrSaiOrFederation: true }, medianFirstResponseHours: null });
    scores.push({ coach_id: c.id, sport_code: c.sport, score: res.score, r_reviews: res.R.toFixed(4), r_retention: res.RET.toFixed(4), r_improvement: res.IMP.toFixed(4), r_verification: res.VER.toFixed(4), r_responsiveness: res.RESP.toFixed(4), review_count: n, review_avg: n ? (sum / n).toFixed(2) : null, active_students: es.length, retention_pct: retention == null ? null : Math.round(retention * 100), computed_at: now });
  }

  // ---------- write everything ----------
  log(`writing ${users.length} users, ${coaches.length} coaches, ${venues.length} venues, ${batches.length} batches, ${players.length} players, ${enrolments.length} enrolments, ${sessions.length} sessions`);
  // users first (academy needs its admin); academy row is created after users
  await chunked(users, (c) => prisma.users.createMany({ data: c, skipDuplicates: true }));
  await chunked(roles, (c) => prisma.user_roles.createMany({ data: c, skipDuplicates: true }));
  await prisma.academies.upsert({ where: { id: academyId }, update: {}, create: { id: academyId, name: 'Kochi Sports Academy', admin_user_id: academyAdmin, city_id: cityId('Kochi'), created_at: now } });
  await chunked(coaches, (c) => prisma.coaches.createMany({ data: c, skipDuplicates: true }));
  await chunked(coachSports, (c) => prisma.coach_sports.createMany({ data: c, skipDuplicates: true }));
  await chunked(creds, (c) => prisma.credentials.createMany({ data: c, skipDuplicates: true }));
  await chunked(audits, (c) => prisma.audit_log.createMany({ data: c }));
  await chunked(venues, (c) => prisma.venues.createMany({ data: c, skipDuplicates: true }));
  await chunked(venueSports, (c) => prisma.venue_sports.createMany({ data: c, skipDuplicates: true }));
  await chunked(players, (c) => prisma.players.createMany({ data: c, skipDuplicates: true }));
  await chunked(playerSports, (c) => prisma.player_sports.createMany({ data: c, skipDuplicates: true }));
  const userSportKeys = new Set<string>();
  const userSports = pRecs.filter((r) => { const k = `${r.userId}|${r.sport}`; if (userSportKeys.has(k)) return false; userSportKeys.add(k); return true; }).map((r) => ({ user_id: r.userId, sport_code: r.sport }));
  await chunked(userSports, (c) => prisma.user_sports.createMany({ data: c, skipDuplicates: true }));
  await chunked(consents, (c) => prisma.consents.createMany({ data: c, skipDuplicates: true }));
  await chunked(batches, (c) => prisma.batches.createMany({ data: c, skipDuplicates: true }));
  await chunked(schedules, (c) => prisma.batch_schedule.createMany({ data: c, skipDuplicates: true }));
  await chunked([...sessions, ...oneOnOneSessions], (c) => prisma.sessions.createMany({ data: c, skipDuplicates: true }));
  await chunked(slots, (c) => prisma.slots.createMany({ data: c, skipDuplicates: true }));
  await chunked(enrolments, (c) => prisma.enrolments.createMany({ data: c, skipDuplicates: true }));
  await chunked(bookings, (c) => prisma.bookings.createMany({ data: c, skipDuplicates: true }));
  await chunked([...participants, ...oneOnOneParts], (c) => prisma.session_participants.createMany({ data: c, skipDuplicates: true }));
  await chunked([...attendance, ...oneOnOneAtt], (c) => prisma.attendance.createMany({ data: c, skipDuplicates: true }));
  await chunked(payments, (c) => prisma.payments.createMany({ data: c, skipDuplicates: true }));
  await chunked(invoices, (c) => prisma.invoices.createMany({ data: c, skipDuplicates: true }));
  await chunked(reviews, (c) => prisma.reviews.createMany({ data: c, skipDuplicates: true }));
  await chunked(assessments, (c) => prisma.assessments.createMany({ data: c, skipDuplicates: true }));
  await chunked(assessScores, (c) => prisma.assessment_scores.createMany({ data: c, skipDuplicates: true }));
  await chunked(ratings, (c) => prisma.player_ratings.createMany({ data: c, skipDuplicates: true }));
  await chunked(scores, (c) => prisma.coach_scores.createMany({ data: c, skipDuplicates: true }));
  const sneha = id('user:adult:0');
  await prisma.favourites.createMany({ data: [ravi.id, coachRecs.find((c) => c.name === 'Prakash K')!.id].map((coach_id) => ({ user_id: sneha, coach_id, created_at: now })), skipDuplicates: true });
  return {
    skipped: false, users: users.length, coaches: coaches.length, venues: venues.length, batches: batches.length, players: players.length, children: pRecs.filter((p) => p.child).length,
    enrolments: enrolments.length, sessions: sessions.length, attendance: attendance.length, payments: payments.length, reviews: reviews.length, assessments: assessments.length, coachScores: scores.length, playerRatings: ratings.length,
  };
}

function addDaysDate(d: Date, n: number) { return new Date(d.getTime() + n * 86_400_000); }

/** Idempotent extras (also applied to existing DBs): a brand-new student and a not-yet-verified coach with no activity. */
export async function seedFreshLogins(prisma: PrismaClient) {
  const now = new Date();
  const city = cityId('Kochi');
  const mkUser = async (phone: string, name: string, role: 'STUDENT' | 'COACH', kyc: 'NOT_STARTED' | 'PASSED') => {
    const uid = uuidV5(`demo:user:fresh:${phone}`, NS);
    const u = await prisma.users.upsert({
      where: { phone_e164: `+91${phone}` }, update: { deleted_at: null, is_suspended: false },
      create: { id: uid, phone_e164: `+91${phone}`, name, city_id: city, last_active_role: role, kyc_status: kyc, created_at: now, updated_at: now },
    });
    await prisma.user_roles.upsert({ where: { user_id_role: { user_id: u.id, role } }, update: {}, create: { user_id: u.id, role } });
    await prisma.user_sports.upsert({ where: { user_id_sport_code: { user_id: u.id, sport_code: 'BADMINTON' } }, update: {}, create: { user_id: u.id, sport_code: 'BADMINTON' } });
    return u.id;
  };
  const sid = await mkUser(DEMO_LOGINS.freshStudent, 'Nisha Pillai', 'STUDENT', 'NOT_STARTED');
  const pid = uuidV5('demo:player:fresh:student', NS);
  const dob = new Date(now); dob.setUTCFullYear(dob.getUTCFullYear() - 24);
  await prisma.players.upsert({ where: { id: pid }, update: {}, create: { id: pid, owner_user_id: sid, is_self: true, first_name: 'Nisha', last_name: 'Pillai', dob, gender: 'FEMALE', city_id: city, created_at: now, updated_at: now } });
  await prisma.player_sports.upsert({ where: { player_id_sport_code: { player_id: pid, sport_code: 'BADMINTON' } }, update: {}, create: { player_id: pid, sport_code: 'BADMINTON', level: 'BEGINNER', attributes: {} } });
  const cuid = await mkUser(DEMO_LOGINS.freshCoach, 'Meera Nair', 'COACH', 'NOT_STARTED');
  const cid = uuidV5('demo:coach:fresh', NS);
  await prisma.coaches.upsert({
    where: { user_id: cuid }, update: {},
    create: { id: cid, user_id: cuid, display_name: 'Meera Nair', bio: 'Meera Nair has coached badminton for six years across school and club teams in Kochi, working with beginners and juniors.'.padEnd(120, ' '), languages: ['English', 'Malayalam'], created_at: now, updated_at: now },
  });
  await prisma.coach_sports.upsert({ where: { coach_id_sport_code: { coach_id: cid, sport_code: 'BADMINTON' } }, update: {}, create: { coach_id: cid, sport_code: 'BADMINTON', years_coaching: 6, playing_level: 'DISTRICT', specialisations: [], status: 'DRAFT' } });
}

import { SessionsService as BatchSessionsService } from '../../src/modules/batches/sessions.service';
import { INestApplicationContext } from '@nestjs/common';
import { AuthUser } from '../../src/common/auth';
import { newId, uuidV5 } from '../../src/common/ids';
import { PrismaService } from '../../src/common/prisma.service';
import { CompetitionsService } from '../../src/modules/matches/competitions.service';
import { MatchesService } from '../../src/modules/matches/matches.service';
import { RalliesService } from '../../src/modules/matches/rallies.service';
import { SessionsService } from '../../src/modules/matches/sessions.service';
import { SelectorService } from '../../src/modules/matches/selector.service';
import { SettleService } from '../../src/modules/matches/settle.service';
import { LeaderboardsService } from '../../src/modules/scores/leaderboards.service';

const NS = '3d8f2b7a-1c64-4e0a-9d2e-5a7b6c8d9e01';
const uid = (k: string) => uuidV5(`phase2:user:${k}`, NS);
const pid = (k: string) => uuidV5(`phase2:player:${k}`, NS);
export const PHASE2_LOGINS = {playerOnly: '9000000010', studentOnly: '9000000004',  student: '9000000001', coach: '9000000003', admin: '9000000009', selector: '9000000007', scorer: '9000000008' };
const SPORT = 'BADMINTON';

function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = rng(20261212);
const pick = <T>(a: readonly T[]): T => a[Math.floor(rand() * a.length)];
/** interleaved so neither side runs away early; the leader scores last */
const alt = (a: number, b: number): (1 | 2)[] => { const o: (1 | 2)[] = []; let x = a; let y = b; while (x || y) { if (x) { o.push(1); x--; } if (y) { o.push(2); y--; } } return o; };

interface Person { key: string; userId: string; playerId: string; name: string; phone: string; strength: number }
const CAST = [
  { key: 'arjun', first: 'Arjun', last: 'Nair', gender: 'MALE', dob: '1999-03-14', phone: '9400000101', strength: 9 },
  { key: 'rohit', first: 'Rohit', last: 'Menon', gender: 'MALE', dob: '2001-07-22', phone: '9400000102', strength: 7 },
  { key: 'divya', first: 'Divya', last: 'Shenoy', gender: 'FEMALE', dob: '2000-11-05', phone: '9400000103', strength: 7.5 },
  { key: 'kiran', first: 'Kiran', last: 'Thomas', gender: 'MALE', dob: '1997-01-30', phone: '9400000104', strength: 6 },
  { key: 'vishnu', first: 'Vishnu', last: 'Kurup', gender: 'MALE', dob: '2002-09-09', phone: '9400000105', strength: 5.5 },
  { key: 'meera', first: 'Meera', last: 'Pillai', gender: 'FEMALE', dob: '2003-04-18', phone: '9400000106', strength: 5 },
  { key: 'anjali', first: 'Anjali', last: 'Das', gender: 'FEMALE', dob: '1998-12-02', phone: '9400000107', strength: 3.5 },
];

export async function seedPhase2(app: INestApplicationContext, log: (m: string) => void = () => undefined) {
  const prisma = app.get(PrismaService);
  const matches = app.get(MatchesService); const rallies = app.get(RalliesService); const settle = app.get(SettleService);
  const comps = app.get(CompetitionsService); const selector = app.get(SelectorService);
  const as = (userId: string, ...roles: any[]): AuthUser => ({ id: userId, roles: roles.length ? roles : ['STUDENT'], sid: 'seed-phase2' });

  const sel = await prisma.users.findUnique({ where: { phone_e164: `+91${PHASE2_LOGINS.selector}` } });
  if (sel) await prisma.user_roles.deleteMany({ where: { user_id: sel.id, role: { not: 'SELECTOR' } } }); // the demo selector is a SELECTOR only
  if (sel && (await prisma.selector_profiles.findUnique({ where: { user_id: sel.id } }))) { log('phase 2 demo data already present: nothing to do (reset the database to reseed)'); return { skipped: true }; }

  const kochi = await prisma.cities.findFirst({ where: { name: 'Kochi' } });
  if (!kochi) throw new Error('Kochi is missing: run seed:ref / seed:demo first');
  const sneha = await prisma.users.findUnique({ where: { phone_e164: `+91${PHASE2_LOGINS.student}` }, include: { players: true } });
  const coach = await prisma.users.findUnique({ where: { phone_e164: `+91${PHASE2_LOGINS.coach}` } });
  const admin = await prisma.users.findUnique({ where: { phone_e164: `+91${PHASE2_LOGINS.admin}` } });
  const snehaPlayer = sneha?.players.find((p) => p.is_self);
  if (!sneha || !snehaPlayer || !coach || !admin) throw new Error('Run seed:demo first (demo student, coach and admin are missing)');

  // ---------- people ----------
  const mkPerson = async (key: string, first: string, last: string, gender: any, dob: string, phone: string, strength: number): Promise<Person> => {
    const userId = uid(key); const playerId = pid(key);
    await prisma.users.upsert({ where: { phone_e164: `+91${phone}` }, update: {}, create: { id: userId, phone_e164: `+91${phone}`, name: `${first} ${last}`, city_id: kochi.id, kyc_status: 'PASSED' } });
    const u = await prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${phone}` } });
    if (!(await prisma.user_roles.count({ where: { user_id: u.id, role: 'STUDENT' } }))) await prisma.user_roles.create({ data: { user_id: u.id, role: 'STUDENT' } });
    const p = (await prisma.players.findFirst({ where: { owner_user_id: u.id, is_self: true } })) ?? (await prisma.players.create({ data: { id: playerId, owner_user_id: u.id, is_self: true, first_name: first, last_name: last, dob: new Date(dob), gender, city_id: kochi.id } }));
    await prisma.player_sports.upsert({ where: { player_id_sport_code: { player_id: p.id, sport_code: SPORT } }, update: {}, create: { player_id: p.id, sport_code: SPORT, level: 'INTERMEDIATE' } });
    return { key, userId: u.id, playerId: p.id, name: `${first} ${last}`, phone, strength };
  };
  const cast: Person[] = [];
  for (const c of CAST) cast.push(await mkPerson(c.key, c.first, c.last, c.gender, c.dob, c.phone, c.strength));
  await prisma.player_sports.upsert({ where: { player_id_sport_code: { player_id: snehaPlayer.id, sport_code: SPORT } }, update: {}, create: { player_id: snehaPlayer.id, sport_code: SPORT, level: 'INTERMEDIATE' } });
  const S: Person = { key: 'sneha', userId: sneha.id, playerId: snehaPlayer.id, name: 'Sneha', phone: PHASE2_LOGINS.student, strength: 6.5 };
  const everyone = [S, ...cast];
  const P = (k: string) => everyone.find((x) => x.key === k)!;
  const scorer = await mkPerson('suresh', 'Suresh', 'Scorer', 'MALE', '1985-05-05', PHASE2_LOGINS.scorer, 1);
  log(`people: ${everyone.length} players in Kochi + scorer`);

  // ---------- match helpers (real services, so ratings, stats and commentary are genuine) ----------
  const byPlayer = new Map(everyone.concat(scorer).map((p) => [p.playerId, p]));
  type Games = [number, number][];
  const sideSeq = (games: Games) => games.flatMap(([a, b]) => alt(a, b));
  async function postRallies(who: AuthUser, matchId: string, seq: (1 | 2)[], layout: { 1: string[]; 2: string[] }) {
    for (const w of seq) {
      const roll = rand(); const body: any = { pointWinnerSide: w };
      if (roll < 0.55) Object.assign(body, { lastHitterPlayerId: pick(layout[w]), result: 'WINNER', shotType: pick(['SMASH', 'SMASH', 'CLEAR', 'DROP', 'NET', 'DRIVE']), zoneRow: pick(['FRONT', 'MID', 'BACK']), zoneCol: pick(['LEFT', 'CENTRE', 'RIGHT']) });
      else if (roll < 0.7) Object.assign(body, { lastHitterPlayerId: pick(layout[w === 1 ? 2 : 1]), result: 'UNFORCED_ERROR' });
      await rallies.add(who, matchId, body);
    }
  }
  const layoutOf = (m: any) => ({ 1: m.slots.filter((s: any) => s.sideNo === 1).map((s: any) => s.playerId), 2: m.slots.filter((s: any) => s.sideNo === 2).map((s: any) => s.playerId) });
  /** a plays side 1. until: how far to take the match */
  async function playMatch(a: Person, b: Person, games: Games, until: 'LIVE' | 'SUBMITTED' | 'DISPUTED' | 'CONFIRMED', opts: { scorerUserId?: string; fun?: boolean } = {}) {
    const m = await matches.create(as(a.userId), { sportCode: SPORT, category: 'SINGLES', format: 'BEST_OF_3', pointsPerGame: 21, deuce: true, funCommentary: opts.fun ?? true, scoringMode: 'DETAILED', visibility: 'PUBLIC', myPlayerId: a.playerId, players: [{ playerId: b.playerId }], scorerMode: opts.scorerUserId ? 'USER' : 'SELF', scorerUserId: opts.scorerUserId, court: `Court ${1 + Math.floor(rand() * 4)}` });
    await matches.accept(as(b.userId), m.id, {});
    const who = as(opts.scorerUserId ?? a.userId);
    await matches.start(who, m.id);
    await postRallies(who, m.id, sideSeq(games), layoutOf(m));
    if (until === 'LIVE') return m.id as string;
    await settle.submit(who, m.id, {});
    if (until === 'SUBMITTED') return m.id as string;
    if (until === 'DISPUTED') { await settle.dispute(as(b.userId), m.id, { reason: 'I think game 2 ended 21-23, not 23-21' }); return m.id as string; }
    if (opts.scorerUserId) await settle.confirm(as(a.userId), m.id);
    await settle.confirm(as(b.userId), m.id);
    return m.id as string;
  }
  const result = (winner: Person, loser: Person): Games => {
    const three = rand() < 0.25; const lo = () => 11 + Math.floor(rand() * 9);
    const w1: [number, number] = [21, lo()]; const w2: [number, number] = [21, lo()];
    return three ? [w1, [lo(), 21], w2] : [w1, w2];
  };

  // ---------- rated history: everyone plays everyone once (strength decides) ----------
  let played = 0;
  for (let i = 0; i < everyone.length; i++) for (let j = i + 1; j < everyone.length; j++) {
    const a = everyone[i]; const b = everyone[j];
    const aWins = rand() < a.strength / (a.strength + b.strength);
    const g = result(aWins ? a : b, aWins ? b : a);
    await playMatch(a, b, aWins ? g : g.map(([x, y]) => [y, x] as [number, number]), 'CONFIRMED');
    played++;
  }
  log(`rated matches played: ${played}`);

  // ---------- scenario matches ----------
  const live = await playMatch(P('arjun'), P('rohit'), [[21, 17], [12, 9]], 'LIVE', { scorerUserId: scorer.userId });
  log(`LIVE match ${live} (scorer 9000000008)`);
  const awaiting = await playMatch(P('vishnu'), S, [[21, 18], [19, 21], [21, 17]], 'SUBMITTED');
  log(`SUBMITTED match ${awaiting} awaiting Sneha's confirmation`);
  const disputed = await playMatch(P('meera'), P('divya'), [[21, 19], [23, 21]], 'DISPUTED');
  log(`DISPUTED match ${disputed} (admin resolves)`);

  // ---------- tournaments ----------
  const coachAuth = as(coach.id, 'COACH');
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const cat = (category: string, fixtureType = 'KNOCKOUT', format = 'BEST_OF_3') => ({ category, fixtureType, format, pointsPerGame: 21, deuce: true });
  const open = await comps.create(coachAuth, { name: 'Kochi Open Badminton', description: 'Open singles and doubles at Kadavanthra. No entry fee.', sportCode: SPORT, cityId: kochi.id, venueName: 'Kadavanthra Indoor Stadium', startsOn: day(14), endsOn: day(15), categories: [cat('SINGLES'), cat('DOUBLES')] });
  await comps.patch(coachAuth, open.id, { status: 'ENTRIES_OPEN' });
  for (const k of ['arjun', 'meera', 'rohit', 'anjali', 'kiran']) await comps.enter(as(P(k).userId), open.id, { category: 'SINGLES', playerId: P(k).playerId });
  await comps.enter(as(P('meera').userId), open.id, { category: 'DOUBLES', playerId: P('meera').playerId, partnerPlayerId: P('anjali').playerId }); // PENDING_PARTNER
  log(`open tournament ${open.id}: 5 singles entries, 1 doubles pairing pending`);

  const ko = await comps.create(coachAuth, { name: 'Kochi Club Knockout', description: 'Club semi-finals in progress.', sportCode: SPORT, cityId: kochi.id, venueName: 'Edappally Shuttle Club', startsOn: day(0), endsOn: day(1), categories: [cat('SINGLES', 'KNOCKOUT', 'SINGLE_GAME')] });
  await comps.patch(coachAuth, ko.id, { status: 'ENTRIES_OPEN', scorerUserIds: [scorer.userId] });
  for (const k of ['arjun', 'rohit', 'kiran', 'vishnu']) await comps.enter(as(P(k).userId), ko.id, { category: 'SINGLES', playerId: P(k).playerId });
  const fx = await comps.generate(coachAuth, ko.id, { category: 'SINGLES' });
  const semi = fx.rounds[0].matches[0];
  const sc = as(scorer.userId);
  await matches.start(sc, semi.id);
  const sl = layoutOf(semi);
  await postRallies(sc, semi.id, alt(21, 16), sl);
  await settle.submit(sc, semi.id, {});
  for (const s of [1, 2]) await settle.confirm(as(byPlayer.get(sl[s as 1 | 2][0])!.userId), semi.id);
  log(`knockout ${ko.id}: semi 1 confirmed, winner in the final, semi 2 ready to score (scorer 9000000008)`);

  // ---------- selector ----------
  const selUser = await prisma.users.upsert({ where: { phone_e164: `+91${PHASE2_LOGINS.selector}` }, update: {}, create: { id: uid('selector'), phone_e164: `+91${PHASE2_LOGINS.selector}`, name: 'Anil Selector', city_id: kochi.id } });
  if (!(await prisma.user_roles.count({ where: { user_id: selUser.id, role: 'SELECTOR' } }))) await prisma.user_roles.create({ data: { user_id: selUser.id, role: 'SELECTOR' } });
  await prisma.selector_profiles.upsert({ where: { user_id: selUser.id }, update: {}, create: { user_id: selUser.id, org_name: 'Kerala State Badminton Association', status: 'VERIFIED', verified_by: admin.id, verified_at: new Date() } });
  await selector.requestContact(as(selUser.id, 'SELECTOR'), { playerId: snehaPlayer.id, message: 'We are picking the Kochi district squad. Would you like to be considered?' });
  await selector.createList(as(selUser.id, 'SELECTOR'), { name: 'District squad 2027', note: 'Trials in January' }).then((l) => selector.addPlayer(as(selUser.id, 'SELECTOR'), l.id, { playerId: P('arjun').playerId, note: 'Strong smash, good under pressure' }));

  const snaps = await app.get(LeaderboardsService).snapshotAll({ sportCode: SPORT });
  log(`leaderboard snapshots: ${snaps}`);
  void newId;
  return { skipped: false, played, live, awaiting, disputed, openTournament: open.id, knockout: ko.id };
}

/** One demo play session: creator Sneha (9000000001), 4 accepted members, 2 queued matches (one with a member scorer), 1 follower. Idempotent. */
export async function seedSessionDemo(app: INestApplicationContext, log: (m: string) => void = () => undefined) {
  const prisma = app.get(PrismaService);
  const sessions = app.get(SessionsService); const matches = app.get(MatchesService);
  const user = async (phone: string) => prisma.users.findUnique({ where: { phone_e164: `+91${phone}` }, include: { players: { where: { is_self: true } } } });
  const sneha = await user(PHASE2_LOGINS.student);
  if (!sneha?.players[0]) throw new Error('Run seed:demo and seed:phase2 first');
  const NAME = 'Sunday Smash Session';
  if (await prisma.play_sessions.findFirst({ where: { creator_id: sneha.id, name: NAME } })) { log('demo play session already present'); return { skipped: true }; }
  const as = (id: string): AuthUser => ({ id, roles: ['STUDENT'], sid: 'seed-phase2' });
  const people = Object.fromEntries(await Promise.all(['9400000101', '9400000102', '9400000103', '9400000104', '9400000105', '9400000106', '9400000107'].map(async (ph, i) => [['arjun', 'rohit', 'divya', 'kiran', 'vishnu', 'meera', 'anjali'][i], await user(ph)]))) as Record<string, any>;
  for (const k of ['arjun', 'rohit', 'divya', 'kiran', 'vishnu', 'meera', 'anjali']) if (!people[k]) throw new Error(`Run seed:phase2 first (${k} missing)`);
  const me = as(sneha.id);
  const s = await sessions.create(me, { name: NAME, sportCode: SPORT, venue: 'Kadavanthra Indoor Stadium', startsAt: new Date(Date.now() + 86_400_000).toISOString(), visibility: 'PUBLIC' });
  for (const k of ['arjun', 'rohit', 'divya', 'kiran']) { await sessions.invite(me, s.id, { userId: people[k].id }); await sessions.respond(as(people[k].id), s.id, people[k].id, { accept: true }); }
  const q = { category: 'SINGLES', format: 'BEST_OF_3', pointsPerGame: 21, deuce: true, funCommentary: true, scoringMode: 'DETAILED', visibility: 'PUBLIC', myPlayerId: sneha.players[0].id };
  const m1 = await sessions.queue(me, s.id, { ...q, players: [{ playerId: people.meera.players[0].id }], scorerMode: 'USER', scorerUserId: people.arjun.id, court: 'Court 1' });
  await matches.accept(as(people.meera.id), m1.id, {});
  const m2 = await sessions.queue(me, s.id, { ...q, players: [{ playerId: people.anjali.players[0].id }], court: 'Court 2' });
  await matches.accept(as(people.anjali.id), m2.id, {});
  await sessions.followSession(as(people.vishnu.id), s.id);
  log(`play session ${s.id}: 4 members, queue [${m1.id}, ${m2.id}], 1 follower (Vishnu 9400000105)`);
  return { skipped: false, sessionId: s.id, matches: [m1.id, m2.id] };
}

/** CC-21 persona demo logins. Student only: Nisha 9000000004 (one Kochi enrolment). Player only: 9000000010 (rated badminton). Idempotent. */
export async function seedPersonaDemo(app: INestApplicationContext, log: (m: string) => void = () => undefined) {
  const prisma = app.get(PrismaService); const matches = app.get(MatchesService); const settle = app.get(SettleService); const rallies = app.get(RalliesService);
  const as = (id: string): AuthUser => ({ id, roles: ['STUDENT'], sid: 'seed-phase2' });
  const kochi = await prisma.cities.findFirst({ where: { name: 'Kochi' } });
  const nisha = await prisma.users.findUnique({ where: { phone_e164: '+919000000004' }, include: { players: { where: { is_self: true } } } });
  if (!kochi || !nisha?.players[0]) throw new Error('Run seed:demo first');
  if (!(await prisma.enrolments.count({ where: { player_id: nisha.players[0].id } }))) {
    const batch = await prisma.batches.findFirst({ where: { status: 'ACTIVE', sport_code: SPORT, venues: { city_id: kochi.id } }, orderBy: { id: 'asc' } });
    if (!batch) throw new Error('No active Kochi badminton batch to enrol Nisha');
    const now = new Date(); const end = new Date(now.getTime() + 30 * 86_400_000);
    await prisma.enrolments.create({ data: { id: uid('enrol:nisha'), batch_id: batch.id, player_id: nisha.players[0].id, enrolled_by_user_id: nisha.id, status: 'ACTIVE', plan: 'MONTHLY', cycle_start: now, cycle_end: end } });
    await prisma.user_sports.upsert({ where: { user_id_sport_code: { user_id: nisha.id, sport_code: SPORT } }, update: {}, create: { user_id: nisha.id, sport_code: SPORT } });
    log('Nisha 9000000004: 1 Kochi enrolment (student only)');
  }
  // upcoming sessions for every ACTIVE batch (what the nightly job does), and Nisha on them
  const gen = app.get(BatchSessionsService);
  const g = await gen.generateAll();
  for (const e of await prisma.enrolments.findMany({ where: { player_id: nisha.players[0].id, status: 'ACTIVE' } })) await gen.syncParticipants(e.batch_id, e.id);
  log(`sessions generated for ${g.batches} active batches (+${g.created}); Nisha attached to her upcoming sessions`);
  const phone = '9000000010';
  if (await prisma.users.findUnique({ where: { phone_e164: `+91${phone}` } })) { log('player-only demo user already present'); return { skipped: true }; }
  const userId = uid('ravi'); const playerId = pid('ravi');
  await prisma.users.create({ data: { id: userId, phone_e164: `+91${phone}`, name: 'Ravi Menon', city_id: kochi.id, kyc_status: 'PASSED', player_only: true, last_active_role: 'STUDENT' } });
  await prisma.user_roles.create({ data: { user_id: userId, role: 'STUDENT' } });
  await prisma.players.create({ data: { id: playerId, owner_user_id: userId, is_self: true, first_name: 'Ravi', last_name: 'Menon', dob: new Date('1996-03-14T00:00:00Z'), gender: 'MALE', city_id: kochi.id } });
  await prisma.player_sports.create({ data: { player_id: playerId, sport_code: SPORT, level: 'INTERMEDIATE' } });
  const opp = await Promise.all(['9400000101', '9400000102', '9400000103'].map((ph) => prisma.users.findUnique({ where: { phone_e164: `+91${ph}` }, include: { players: { where: { is_self: true } } } })));
  if (opp.some((o) => !o?.players[0])) throw new Error('Run seed:phase2 first');
  const results: [number, number][][] = [[[21, 15], [21, 17]], [[18, 21], [21, 19], [21, 16]], [[21, 12], [21, 14]]];
  for (const [i, o] of opp.entries()) {
    const m = await matches.create(as(userId), { sportCode: SPORT, category: 'SINGLES', format: 'BEST_OF_3', pointsPerGame: 21, deuce: true, funCommentary: true, scoringMode: 'DETAILED', visibility: 'PUBLIC', myPlayerId: playerId, players: [{ playerId: o!.players[0].id }] });
    await matches.accept(as(o!.id), m.id, {});
    await matches.start(as(userId), m.id);
    for (const [a, b] of results[i]) for (const w of alt(a, b)) await rallies.add(as(userId), m.id, { pointWinnerSide: w });
    await settle.submit(as(userId), m.id, {});
    await settle.confirm(as(o!.id), m.id);
  }
  log('player-only Ravi Menon 9000000010: 3 rated badminton matches');
  return { skipped: false };
}

/** Keeps the demo's "confirm this result" card alive for Sneha 9000000001 (a SUBMITTED match from Vishnu): journeys confirm it, so the cleaner restores it. */
export async function ensureAwaitingConfirm(app: INestApplicationContext, log: (m: string) => void = () => undefined) {
  const prisma = app.get(PrismaService); const matches = app.get(MatchesService); const settle = app.get(SettleService); const rallies = app.get(RalliesService);
  const as = (id: string): AuthUser => ({ id, roles: ['STUDENT'], sid: 'seed-phase2' });
  const sneha = await prisma.users.findUnique({ where: { phone_e164: `+91${PHASE2_LOGINS.student}` }, include: { players: { where: { is_self: true } } } });
  const vishnu = await prisma.users.findUnique({ where: { phone_e164: '+919400000105' }, include: { players: { where: { is_self: true } } } });
  if (!sneha?.players[0] || !vishnu?.players[0]) { log('awaiting-confirm demo skipped (run seed:phase2 first)'); return { skipped: true }; }
  const pending = await prisma.matches.count({ where: { status: 'SUBMITTED', match_side_players: { some: { player_id: sneha.players[0].id } } } });
  if (pending) { log('awaiting-confirm demo already present'); return { skipped: true }; }
  const m = await matches.create(as(vishnu.id), { sportCode: SPORT, category: 'SINGLES', format: 'BEST_OF_3', pointsPerGame: 21, deuce: true, funCommentary: true, scoringMode: 'DETAILED', visibility: 'PUBLIC', myPlayerId: vishnu.players[0].id, players: [{ playerId: sneha.players[0].id }] });
  await matches.accept(as(sneha.id), m.id, {});
  await matches.start(as(vishnu.id), m.id);
  for (const [a, b] of [[21, 18], [19, 21], [21, 17]] as [number, number][]) for (const w of alt(a, b)) await rallies.add(as(vishnu.id), m.id, { pointWinnerSide: w });
  await settle.submit(as(vishnu.id), m.id, {});
  log(`restored: SUBMITTED match ${m.id} waiting for Sneha to confirm`);
  return { skipped: false, matchId: m.id };
}

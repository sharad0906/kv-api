import { INestApplicationContext } from '@nestjs/common';
import { AuthUser } from '../../src/common/auth';
import { newId, uuidV5 } from '../../src/common/ids';
import { PrismaService } from '../../src/common/prisma.service';
import { CompetitionsService } from '../../src/modules/matches/competitions.service';
import { MatchesService } from '../../src/modules/matches/matches.service';
import { RalliesService } from '../../src/modules/matches/rallies.service';
import { SettleService } from '../../src/modules/matches/settle.service';
import { TeamsService } from '../../src/modules/matches/teams.service';
import { VolleyballService } from '../../src/modules/matches/volleyball.service';
import { LeaderboardsService } from '../../src/modules/scores/leaderboards.service';

/** VB-BE-32 (D-187). Everything goes through the real services, so stats, awards, ratings and commentary are genuine. */
const NS = '5b1e7c42-9a3d-4f08-b6e1-2c4d8a9f3e17';
export const VB_LOGINS = { player: '9000000001', organiser: '9000000003', scorer: '9000000008' };
export const VB_TOURNAMENT = 'Kochi Volleyball League';
const SPORT = 'VOLLEYBALL';

function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = rng(20261213);
/** interleaved so neither side runs away; the leader scores last */
const alt = (a: number, b: number): (1 | 2)[] => { const o: (1 | 2)[] = []; let x = a; let y = b; while (x || y) { if (x) { o.push(1); x--; } if (y) { o.push(2); y--; } } return o; };

const TEAMS = [
  { key: 'kings', name: 'Kochi Kings', strength: 9, names: ['Sneha', 'Arjun Nair', 'Rohit Menon', 'Kiran Thomas', 'Vishnu Kurup', 'Anand Pillai'] },
  { key: 'spikers', name: 'Marine Drive Spikers', strength: 7, names: ['Divya Shenoy', 'Meera Pillai', 'Anjali Das', 'Nikhil Raj', 'Sandeep Varma', 'Ajay Krishnan'] },
  { key: 'falcons', name: 'Fort Kochi Falcons', strength: 6, names: ['Tom Jose', 'Rahul Menon', 'Basil Joseph', 'Alan Mathew', 'Jithin Paul', 'Sijo George'] },
  { key: 'eagles', name: 'Edappally Eagles', strength: 5.5, names: ['Hari Prasad', 'Midhun Das', 'Akhil Raj', 'Sreejith Nair', 'Vivek Menon', 'Ashwin Kumar'] },
  { key: 'blockers', name: 'Kakkanad Blockers', strength: 4.5, names: ['Jacob Varghese', 'Eldho Paul', 'Renjith Kumar', 'Shibu Thomas', 'Anoop Mohan', 'Gokul Raj'] },
  { key: 'smashers', name: 'Aluva Smashers', strength: 3.5, names: ['Febin Joy', 'Arun Babu', 'Sarath Kumar', 'Dinesh Pillai', 'Joel Antony', 'Mithun Das'] },
];
const EXTRAS = ['Libero Nikhil', 'Libero Sachin', 'Bench Amal'];
interface Person { userId: string; playerId: string; name: string }

export async function seedVolleyball(app: INestApplicationContext, log: (m: string) => void = () => undefined) {
  const prisma = app.get(PrismaService);
  const matches = app.get(MatchesService); const rallies = app.get(RalliesService); const settle = app.get(SettleService);
  const comps = app.get(CompetitionsService); const teams = app.get(TeamsService); const vb = app.get(VolleyballService);
  const as = (userId: string, ...roles: any[]): AuthUser => ({ id: userId, roles: roles.length ? roles : ['STUDENT'], sid: 'seed-volleyball' });

  if (await prisma.competitions.findFirst({ where: { name: VB_TOURNAMENT, sport_code: SPORT } })) { const fixed = await repairVolleyball(app, log); log('volleyball demo data already present: nothing more to do'); return { skipped: true, repaired: fixed }; }
  const kochi = await prisma.cities.findFirst({ where: { name: 'Kochi' } });
  const sneha = await prisma.users.findUnique({ where: { phone_e164: `+91${VB_LOGINS.player}` }, include: { players: { where: { is_self: true } } } });
  const coach = await prisma.users.findUnique({ where: { phone_e164: `+91${VB_LOGINS.organiser}` } });
  if (!kochi || !sneha?.players[0] || !coach) throw new Error('Run seed:demo first (Kochi, the demo student 9000000001 and the demo coach 9000000003 are missing)');

  // ---------- people: the scorer 9000000008 (made by seed:phase2, created here if missing) and 36 + 3 volleyball players ----------
  const mkUser = async (key: string, name: string, phone: string): Promise<Person> => {
    const [first, ...rest] = name.split(' '); const last = rest.join(' ') || 'Kumar';
    const u = await prisma.users.upsert({ where: { phone_e164: `+91${phone}` }, update: {}, create: { id: uuidV5(`vb:user:${key}`, NS), phone_e164: `+91${phone}`, name, city_id: kochi.id, kyc_status: 'PASSED' } });
    if (!(await prisma.user_roles.count({ where: { user_id: u.id, role: 'STUDENT' } }))) await prisma.user_roles.create({ data: { user_id: u.id, role: 'STUDENT' } });
    const p = (await prisma.players.findFirst({ where: { owner_user_id: u.id, is_self: true } })) ?? (await prisma.players.create({ data: { id: uuidV5(`vb:player:${key}`, NS), owner_user_id: u.id, is_self: true, first_name: first, last_name: last, dob: new Date('1998-06-15'), gender: 'MALE', city_id: kochi.id } }));
    return { userId: u.id, playerId: p.id, name };
  };
  const scorer = await mkUser('scorer', 'Suresh Scorer', VB_LOGINS.scorer);
  const S: Person = { userId: sneha.id, playerId: sneha.players[0].id, name: 'Sneha' };
  const cast = new Map<string, Person[]>(); let n = 0;
  for (const t of TEAMS) {
    const ps: Person[] = [];
    for (const nm of t.names) { ps.push(nm === 'Sneha' ? S : await mkUser(`${t.key}:${nm}`, nm, `94000${String(2000 + n)}`)); n++; }
    cast.set(t.key, ps);
  }
  const [libK, libS, benchK] = await Promise.all(EXTRAS.map((nm, i) => mkUser(`extra:${nm}`, nm, `94000${String(2100 + i)}`)));
  for (const p of [...[...cast.values()].flat(), libK, libS, benchK]) await prisma.player_sports.upsert({ where: { player_id_sport_code: { player_id: p.playerId, sport_code: SPORT } }, update: {}, create: { player_id: p.playerId, sport_code: SPORT, level: 'INTERMEDIATE' } });
  log(`people: ${n} volleyball players + 3 extras in Kochi (Sneha 9000000001 plays for Kochi Kings), scorer 9000000008`);

  // ---------- saved teams: each managed by its first player ----------
  const teamId = new Map<string, string>();
  for (const t of TEAMS) {
    const ps = cast.get(t.key)!;
    const made = await teams.make(as(ps[0].userId), { name: t.name, sportCode: SPORT, members: ps.map((p, i) => ({ playerId: p.playerId, role: 'STARTER' as const, position: (['SETTER', 'OUTSIDE_HITTER', 'MIDDLE_BLOCKER', 'OPPOSITE', 'OUTSIDE_HITTER', 'MIDDLE_BLOCKER'] as const)[i], jerseyNo: i + 1 })) });
    teamId.set(t.key, made.id);
  }
  log(`saved teams: ${TEAMS.map((t) => t.name).join(', ')}`);

  // ---------- rally scripting ----------
  const wt = (side: number) => [3, 1, 2, 1, 2, 1].map((x, i) => x * (0.7 + ((i * 7 + side * 3) % 5) / 5));
  const pickSlot = (live: any, side: 1 | 2, notLibero = true): number => {
    const sd = live.volleyball[`side${side}`]; const slots: number[] = sd.onCourt.filter((s: number) => !(notLibero && s === sd.liberoOnCourt));
    const w = slots.map((s) => wt(side)[(s - 1) % 6]); let r = rand() * w.reduce((a, b) => a + b, 0);
    for (let i = 0; i < slots.length; i++) { r -= w[i]; if (r <= 0) return slots[i]; }
    return slots[0];
  };
  /** scores `seq` point by point with an action mix; chains = also post DIG/SET touches before kills */
  async function score(who: AuthUser, id: string, seq: (1 | 2)[], live: any, chains: boolean) {
    for (const w of seq) {
      const l: 1 | 2 = w === 1 ? 2 : 1; const server = live.volleyball.serving.sideNo as 1 | 2; const r = rand();
      const body: any = { pointWinnerSide: w };
      if (w === server && r < 0.16) body.action = 'ACE';
      else if (w !== server && r < 0.07) body.action = 'SERVICE_ERROR';
      else if (r < 0.52) {
        const actor = pickSlot(live, w); body.action = 'KILL'; body.actorSlotNo = actor;
        const others = live.volleyball[`side${w}`].onCourt.filter((s: number) => s !== actor && s !== live.volleyball[`side${w}`].liberoOnCourt);
        const assist = others[Math.floor(rand() * others.length)];
        const digger = live.volleyball[`side${w}`].onCourt[Math.floor(rand() * 6)];
        if (chains && rand() < 0.7) { await rallies.touch(who, id, { type: 'DIG', sideNo: w, slotNo: digger }); await rallies.touch(who, id, { type: 'SET', sideNo: w, slotNo: assist }); }
        else if (rand() < 0.6) { body.assistSlotNo = assist; if (rand() < 0.5) body.digSlotNo = digger; }
      } else if (r < 0.62) { body.action = 'BLOCK'; body.actorSlotNo = pickSlot(live, w); }
      else if (r < 0.74) { body.action = 'ATTACK_ERROR'; body.actorSlotNo = pickSlot(live, l); }
      else if (r < 0.78) { body.action = 'BALL_HANDLING_ERROR'; body.actorSlotNo = pickSlot(live, l); }
      else if (r < 0.81) { body.action = 'NET_OR_FAULT'; body.actorSlotNo = pickSlot(live, l); }
      if (rand() < 0.4) { const rs = server === 1 ? 2 : 1; body.receiverSlotNo = pickSlot(live, rs, false); body.receptionQuality = (['PERFECT', 'PERFECT', 'OK', 'POOR'] as const)[Math.floor(rand() * 4)]; }
      live = await rallies.add(who, id, body);
    }
    return live;
  }
  type Sets = [number, number][];
  const seqOf = (sets: Sets) => sets.map(([a, b]) => alt(a, b));
  async function playSets(who: AuthUser, id: string, sets: Sets, chains: boolean) {
    let live: any = await rallies.live(who, id);
    for (const s of seqOf(sets)) live = await score(who, id, s, live, chains);
    return live;
  }
  /** strength decides; 2-0 or 2-1 (best of 3, 25/25/15); `first` plays side 1 */
  function sets(strongSide1: boolean): Sets {
    const lo = () => 12 + Math.floor(rand() * 11); const lo3 = () => 6 + Math.floor(rand() * 8);
    const three = rand() < 0.35; const w = (x: [number, number]): [number, number] => (strongSide1 ? x : [x[1], x[0]]);
    return three ? [w([25, lo()]), w([lo(), 25]), w([15, lo3()])] : [w([25, lo()]), w([25, lo()])];
  }
  const mgr = (key: string) => as(cast.get(key)![0].userId);
  const accept = (id: string) => prisma.match_side_players.updateMany({ where: { match_id: id }, data: { status: 'ACCEPTED', parent_approval: 'NOT_REQUIRED', accepted_at: new Date() } });

  // ---------- 1. a finished DETAILED friendly with full rally chains: Kings v Falcons ----------
  const f = await vb.create(as(S.userId), { sportCode: SPORT, scoringMode: 'DETAILED', visibility: 'PUBLIC', funCommentary: true, volleyball: { teamSize: 6, mode: 'ROTATION', setsToWin: 2, liberoEnabled: false }, sides: [{ sideNo: 1, teamId: teamId.get('kings') }, { sideNo: 2, teamId: teamId.get('falcons') }], players: [], myPlayerId: S.playerId, mySideNo: 1 } as any);
  await accept(f.id);
  const sc = as(S.userId);
  await matches.start(sc, f.id);
  await playSets(sc, f.id, sets(true), true);
  await settle.submit(sc, f.id, {}); await settle.confirm(mgr('falcons'), f.id);
  log(`finished DETAILED friendly ${f.id}: Kochi Kings v Fort Kochi Falcons, touch chains, awards, rated`);

  // ---------- 2. a LIVE rotation match on Live now: libero, timeouts used, a substitution, scored by 9000000008 ----------
  const k = cast.get('kings')!; const sp = cast.get('spikers')!;
  const live = await vb.create(as(S.userId), {
    sportCode: SPORT, scoringMode: 'DETAILED', visibility: 'PUBLIC', funCommentary: true, scorerMode: 'USER', scorerUserId: scorer.userId, teamNames: { side1: 'Kochi Kings', side2: 'Marine Drive Spikers' },
    volleyball: { teamSize: 6, mode: 'ROTATION', setsToWin: 2, liberoEnabled: true }, myPlayerId: S.playerId, mySideNo: 1,
    players: [...k.slice(1).map((p) => ({ sideNo: 1, role: 'STARTER', playerId: p.playerId })), { sideNo: 1, role: 'BENCH', playerId: benchK.playerId }, { sideNo: 1, role: 'LIBERO', playerId: libK.playerId },
      ...sp.map((p) => ({ sideNo: 2, role: 'STARTER', playerId: p.playerId })), { sideNo: 2, role: 'LIBERO', playerId: libS.playerId }],
  } as any);
  await accept(live.id);
  const lv = as(scorer.userId); await matches.start(lv, live.id);
  let lstate: any = await playSets(lv, live.id, [[25, 21]], false);
  lstate = await score(lv, live.id, alt(9, 8), lstate, true);
  await rallies.timeout(lv, live.id, { sideNo: 2 }); lstate = await score(lv, live.id, [1, 1, 2, 1], lstate, false);
  await rallies.timeout(lv, live.id, { sideNo: 1 }); await rallies.timeout(lv, live.id, { sideNo: 2 });
  let subbed = false;
  for (const out of [3, 4, 2, 5, 6, 1]) { try { await rallies.substitute(lv, live.id, { sideNo: 1, outSlotNo: out, inSlotNo: 7 }); subbed = true; break; } catch { /* try the next player */ } }
  lstate = await score(lv, live.id, [2, 1, 1, 2, 1], lstate, true);
  log(`LIVE rotation match ${live.id} (libero, timeouts, ${subbed ? 'substitution' : 'no substitution possible'}), scorer 9000000008`);

  // ---------- 3. the tournament: 6 teams, 2 pools of 3, top 2 to the semi-finals ----------
  const co = as(coach.id, 'COACH'); const day = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
  const strength = new Map(TEAMS.map((t) => [t.name, t.strength]));
  const league = await comps.create(co, { name: VB_TOURNAMENT, description: 'Six clubs, two pools, then semi-finals and a final. Best of 3 sets, no entry fee.', sportCode: SPORT, cityId: kochi.id, venueName: 'Maharaja\'s Indoor Courts, Ernakulam', startsOn: day(-3), endsOn: day(-1), categories: [{ category: 'TEAM', maxEntries: 6, fixtureType: 'POOLS_KO', poolCount: 2, advancePerPool: 2, volleyball: { setsToWin: 2, pointsPerSet: 25 } }] });
  await comps.patch(co, league.id, { status: 'ENTRIES_OPEN', scorerUserIds: [scorer.userId] });
  for (const t of TEAMS) await comps.enter(mgr(t.key), league.id, { category: 'TEAM', teamId: teamId.get(t.key) });
  let fx = await comps.generate(co, league.id, { category: 'TEAM' });
  const playMatch = async (m: any) => {
    const s1 = m.volleyball.teamNames.side1 as string; const s2 = m.volleyball.teamNames.side2 as string;
    const sid = (await prisma.matches.findUniqueOrThrow({ where: { id: m.id } })).scorer_user_id ?? scorer.userId; const who = as(sid);
    await matches.start(who, m.id);
    await playSets(who, m.id, sets(strength.get(s1)! >= strength.get(s2)!), false);
    await settle.submit(who, m.id, {});
    for (const nm of [s1, s2]) await settle.confirm(mgr(TEAMS.find((t) => t.name === nm)!.key), m.id);
  };
  for (const m of fx.rounds.filter((r: any) => r.stage === 'POOL').flatMap((r: any) => r.matches)) await playMatch(m);
  fx = await comps.fixture(co, league.id, { category: 'TEAM' });
  for (const r of fx.rounds.filter((x: any) => x.stage === 'KNOCKOUT')) {
    const cur = (await comps.fixture(co, league.id, { category: 'TEAM' })).rounds.find((x: any) => x.roundNo === r.roundNo);
    for (const m of cur.matches) await playMatch(m);
  }
  const done = await comps.get(co, league.id);
  log(`tournament ${league.id} ${done.status}: pools -> semi-finals -> final; round-robin tables and tournament awards available`);

  // ---------- 4. an open tournament to join (Sneha can enter Kochi Kings) ----------
  const open = await comps.create(co, { name: 'Kerala Volleyball Open', description: 'Round robin for saved teams of 6. Enter your team.', sportCode: SPORT, cityId: kochi.id, venueName: 'Kaloor Indoor Stadium', startsOn: day(21), endsOn: day(22), categories: [{ category: 'TEAM', maxEntries: 8, fixtureType: 'ROUND_ROBIN', volleyball: { setsToWin: 2, pointsPerSet: 25 } }] });
  await comps.patch(co, open.id, { status: 'ENTRIES_OPEN' });
  await comps.enter(mgr('smashers'), open.id, { category: 'TEAM', teamId: teamId.get('smashers') });

  await ratingSpread(app, log);
  void newId;
  return { skipped: false, friendly: f.id, live: live.id, tournament: league.id, openTournament: open.id };
}

const MIX_COURT = 'VB-MIX';
/** In-place fix-up of an already seeded database: touches only the seeded volleyball rows. */
export async function repairVolleyball(app: INestApplicationContext, log: (m: string) => void = () => undefined) {
  const prisma = app.get(PrismaService); const out: string[] = [];
  const caps: Record<string, number> = { [VB_TOURNAMENT]: 6, 'Kerala Volleyball Open': 8 };
  for (const [name, max] of Object.entries(caps)) {
    const r = await prisma.competition_categories.updateMany({ where: { max_entries: null, category: 'TEAM', competitions: { name, sport_code: SPORT } }, data: { max_entries: max } });
    if (r.count) out.push(`${name}: maxEntries ${max}`);
  }
  if (await ratingSpread(app, log)) out.push('rating spread + weekly snapshot');
  const live = await prisma.matches.updateMany({ where: { sport_code: SPORT, status: 'LIVE', kind: 'FRIENDLY', visibility: { not: 'PUBLIC' }, created_by_user_id: { in: (await prisma.users.findMany({ where: { phone_e164: '+919000000001' }, select: { id: true } })).map((u) => u.id) }, scorer_user_id: { not: null } }, data: { visibility: 'PUBLIC' } });
  if (live.count) out.push('live match made PUBLIC');
  log(`repair: ${out.join('; ') || 'nothing to fix'}`);
  return out;
}

/** 24 mixed 6v6 friendlies (QUICK, rated) between the seeded players so ratings spread out; a snapshot dated a week ago after the first 12 so rank change shows. Marker: court VB-MIX. */
export async function ratingSpread(app: INestApplicationContext, log: (m: string) => void = () => undefined): Promise<boolean> {
  const prisma = app.get(PrismaService); const vb = app.get(VolleyballService); const matches = app.get(MatchesService); const rallies = app.get(RalliesService); const settle = app.get(SettleService);
  if (await prisma.matches.count({ where: { sport_code: SPORT, court: MIX_COURT } })) return false;
  const as = (userId: string): AuthUser => ({ id: userId, roles: ['STUDENT'], sid: 'seed-volleyball' });
  const r = rng(77);
  const pool: { playerId: string; userId: string; s: number }[] = [];
  for (const t of TEAMS) {
    const team = await prisma.teams.findFirst({ where: { name: t.name, sport_code: SPORT, deleted_at: null }, orderBy: { created_at: 'desc' }, include: { team_members: { include: { players: true }, orderBy: { sort_order: 'asc' } } } });
    team?.team_members.forEach((m, i) => pool.push({ playerId: m.player_id!, userId: m.players!.owner_user_id, s: t.strength + (((i * 37) % 5) - 2) * 0.7 }));
  }
  if (pool.length < 12) return false;
  const lb = app.get(LeaderboardsService);
  for (let k = 0; k < 24; k++) {
    const shuffled = [...pool].sort(() => r() - 0.5).slice(0, 12); const a = shuffled.slice(0, 6); const b = shuffled.slice(6);
    const avg = (x: typeof a) => x.reduce((q, p) => q + p.s, 0) / x.length;
    const aWins = r() < avg(a) / (avg(a) + avg(b));
    const m = await vb.create(as(a[0].userId), { sportCode: SPORT, scoringMode: 'QUICK', visibility: 'PUBLIC', court: MIX_COURT, volleyball: { teamSize: 6, mode: 'ROTATION', setsToWin: 2, liberoEnabled: false }, myPlayerId: a[0].playerId, mySideNo: 1,
      players: [...a.slice(1).map((p) => ({ sideNo: 1, role: 'STARTER', playerId: p.playerId })), ...b.map((p) => ({ sideNo: 2, role: 'STARTER', playerId: p.playerId }))] } as any);
    await prisma.match_side_players.updateMany({ where: { match_id: m.id }, data: { status: 'ACCEPTED', parent_approval: 'NOT_REQUIRED', accepted_at: new Date() } });
    const who = as(a[0].userId); await matches.start(who, m.id);
    const lo = () => 12 + Math.floor(r() * 11); const three = r() < 0.35;
    const w = (x: [number, number]): [number, number] => (aWins ? x : [x[1], x[0]]);
    const sets: [number, number][] = three ? [w([25, lo()]), w([lo(), 25]), w([15, 6 + Math.floor(r() * 8)])] : [w([25, lo()]), w([25, lo()])];
    for (const [x, y] of sets) for (const side of alt(x, y)) await rallies.add(who, m.id, { pointWinnerSide: side });
    await settle.submit(who, m.id, {}); await settle.confirm(as(b[0].userId), m.id);
    if (k === 11) {
      await prisma.leaderboard_snapshots.deleteMany({ where: { sport_code: SPORT } });
      await lb.snapshotAll({ sportCode: SPORT });
      await prisma.leaderboard_snapshots.updateMany({ where: { sport_code: SPORT }, data: { taken_at: new Date(Date.now() - 7 * 86_400_000) } });
    }
  }
  log('rating spread: 24 mixed friendlies, snapshot dated a week ago');
  return true;
}

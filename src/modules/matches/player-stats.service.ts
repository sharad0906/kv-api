import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock } from '../../common/clock';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { AWARDS } from '../../domain/vb-awards';
import { PROVISIONAL_MATCHES } from '../../domain/match-rating';
import { dateStr } from '../me/presenters';
import { LeaderboardsService } from '../scores/leaderboards.service';
import { MatchViewService } from './match-view.service';

const sportQ = z.object({ sportCode: z.string().min(2).max(40), vsPlayerId: z.string().uuid().optional() });
const searchQ = z.object({ q: z.string().trim().min(2).max(60), sportCode: z.string().max(40).optional() });
export const MIN_BOARD_MATCHES = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class PlayerStatsService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService, private readonly boards: LeaderboardsService) {}

  /** BR-24: a minor's stats are visible to the owner, or to everyone with LEADERBOARD_PUBLIC consent */
  private async visiblePlayer(user: AuthUser, id: string) {
    const p = await this.prisma.players.findFirst({ where: { id, deleted_at: null }, include: { cities: true, users: { include: { cities: true } } } });
    if (!p) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const minor = ageOn(dateStr(p.dob), this.clock.now()) < 18;
    const pub = await this.view.publicSet([p.id]);
    if (minor && p.owner_user_id !== user.id && !pub.has(p.id)) throw new AppError('NOT_FOUND', 'Player not found', 404);
    return { p, label: this.view.label(p, user.id, pub) };
  }
  private async sport(code: string) {
    if (!(await this.prisma.sports.findUnique({ where: { code } }))) throw new AppError('NOT_FOUND', 'Sport not found', 404);
  }

  async formOf(playerId: string, sportCode: string) {
    const rows = await this.prisma.player_match_stats.findMany({
      where: { player_id: playerId, matches: { status: 'CONFIRMED', rated: true, sport_code: sportCode } }, include: { matches: true },
      orderBy: [{ matches: { confirmed_at: 'desc' } }, { match_id: 'desc' }], take: 5,
    });
    const results = rows.map((r) => (r.won ? 'W' : 'L') as 'W' | 'L');
    return { playerId, sportCode, results, winRate: results.length ? Math.round((results.filter((x) => x === 'W').length / results.length) * 1000) / 1000 : 0 };
  }

  async career(user: AuthUser, id: string, q0: Record<string, any>) {
    const q = parse(sportQ, { sportCode: q0.sportCode });
    await this.sport(q.sportCode);
    const { p, label } = await this.visiblePlayer(user, id);
    const c = await this.prisma.player_career_stats.findUnique({ where: { player_id_sport_code: { player_id: id, sport_code: q.sportCode } } });
    const matches = c?.matches ?? 0;
    const per = (n: number) => (matches ? Math.round((n / matches) * 100) / 100 : 0);
    const ranked = (c?.rated_matches ?? 0) >= MIN_BOARD_MATCHES;
    const city = p.cities ?? p.users.cities ?? null;
    return {
      playerId: id, sportCode: q.sportCode, displayName: label.displayName,
      // minors, including teens with their own login, never expose a user id publicly (CC-27, D-204)
      userId: p.is_self && ageOn(dateStr(p.dob), this.clock.now()) >= 18 && p.users?.age_status === 'ADULT' ? p.owner_user_id : null,
      rating: c && c.rated_matches > 0 ? Math.round(c.rating) : null, provisional: (c?.rated_matches ?? 0) < PROVISIONAL_MATCHES, ratedMatches: c?.rated_matches ?? 0,
      matches, wins: c?.wins ?? 0, losses: c?.losses ?? 0, winRate: matches ? Math.round(((c?.wins ?? 0) / matches) * 1000) / 1000 : 0,
      gamesFor: c?.games_for ?? 0, gamesAgainst: c?.games_against ?? 0, pointsFor: c?.points_for ?? 0, pointsAgainst: c?.points_against ?? 0,
      perMatch: { smashes: per(c?.smashes ?? 0), unforcedErrors: per(c?.unforced_errors ?? 0), serviceFaults: per(c?.service_faults ?? 0) },
      ranks: ranked ? await this.boards.playerRanks(id, q.sportCode, city ? { cityId: city.id, cityName: city.name, state: city.state } : null) : { city: null, state: null, india: null },
      form: await this.formOf(id, q.sportCode),
      ...(q.sportCode === 'VOLLEYBALL' ? await this.vbCareer(id) : {}),
    };
  }

  /** V5 career block (D-186): award counts and rally-stat totals over confirmed DETAILED matches */
  private async vbCareer(playerId: string) {
    const ok = { matches: { status: 'CONFIRMED' } };
    const [aw, st] = await Promise.all([
      this.prisma.match_awards.groupBy({ by: ['award'], where: { player_id: playerId, ...ok }, _count: { _all: true } }),
      this.prisma.vb_match_stats.aggregate({ where: { player_id: playerId, ...ok }, _sum: { kills: true, aces: true, blocks: true, digs: true, assists: true, attack_errors: true }, _count: { _all: true } }),
    ]);
    const awards: Record<string, number> = Object.fromEntries(AWARDS.map((a) => [a, 0]));
    for (const a of aw) awards[a.award] = a._count._all;
    const sum = st._sum;
    return { awards, volleyball: { detailedMatches: st._count._all, kills: sum.kills ?? 0, aces: sum.aces ?? 0, blocks: sum.blocks ?? 0, digs: sum.digs ?? 0, assists: sum.assists ?? 0, attackErrors: sum.attack_errors ?? 0 } };
  }

  /** Home Highlights (D-186): awards of the last 14 days for me and the players I follow */
  async highlights(user: AuthUser) {
    const since = new Date(this.clock.now().getTime() - 14 * 86_400_000);
    const followed = (await this.prisma.follows.findMany({ where: { user_id: user.id, target_type: 'USER' }, select: { target_id: true } })).map((f) => f.target_id);
    const rows = await this.prisma.match_awards.findMany({
      where: { matches: { status: 'CONFIRMED', confirmed_at: { gte: since }, sport_code: 'VOLLEYBALL' }, players: { owner_user_id: { in: [user.id, ...followed] }, deleted_at: null } },
      include: { players: true, matches: true }, orderBy: [{ matches: { confirmed_at: 'desc' } }, { id: 'asc' }], take: 60,
    });
    const pub = await this.view.publicSet(rows.map((r) => r.player_id));
    const order = AWARDS as readonly string[];
    const items = rows.filter((r) => r.players.owner_user_id === user.id || r.matches.visibility !== 'PRIVATE')
      .filter((r) => r.players.owner_user_id === user.id || ageOn(dateStr(r.players.dob), this.clock.now()) >= 18 || pub.has(r.player_id))
      .sort((a, b) => b.matches.confirmed_at!.getTime() - a.matches.confirmed_at!.getTime() || order.indexOf(a.award) - order.indexOf(b.award)).slice(0, 20)
      .map((r) => ({ matchId: r.match_id, sportCode: r.matches.sport_code, award: r.award, playerId: r.player_id, displayName: this.view.label(r.players, user.id, pub).displayName, isMine: r.players.owner_user_id === user.id, at: r.matches.confirmed_at!.toISOString() }));
    return { items, sinceDays: 14 };
  }

  async form(user: AuthUser, id: string, q0: Record<string, any>) {
    const q = parse(sportQ, { sportCode: q0.sportCode });
    await this.sport(q.sportCode); await this.visiblePlayer(user, id);
    return this.formOf(id, q.sportCode);
  }

  async h2h(user: AuthUser, id: string, q0: Record<string, any>) {
    const q = parse(sportQ, { sportCode: q0.sportCode, vsPlayerId: q0.vsPlayerId || undefined });
    await this.sport(q.sportCode); await this.visiblePlayer(user, id);
    const vsId = q.vsPlayerId ?? (await this.prisma.players.findFirst({ where: { owner_user_id: user.id, is_self: true, deleted_at: null } }))?.id;
    if (!vsId) throw new AppError('VALIDATION_FAILED', 'vsPlayerId is required (you have no player profile)', 400, [{ field: 'vsPlayerId', message: 'required' }]);
    if (!(await this.prisma.players.findFirst({ where: { id: vsId, owner_user_id: user.id, deleted_at: null } }))) throw new AppError('FORBIDDEN', 'vsPlayerId must be one of your players', 403);
    const rows = await this.prisma.$queryRaw<{ match_id: string; side_no: number; won: boolean; confirmed_at: Date }[]>`
      SELECT a.match_id, a.side_no, a.won, m.confirmed_at FROM player_match_stats a
      JOIN player_match_stats b ON b.match_id = a.match_id AND b.player_id = ${vsId}::uuid AND b.side_no <> a.side_no
      JOIN matches m ON m.id = a.match_id
      WHERE a.player_id = ${id}::uuid AND m.status = 'CONFIRMED' AND m.rated AND m.sport_code = ${q.sportCode}
      ORDER BY m.confirmed_at DESC, a.match_id DESC`;
    const games = rows.length ? await this.prisma.match_games.findMany({ where: { match_id: { in: rows.map((r) => r.match_id) } }, orderBy: { game_no: 'asc' } }) : [];
    let pf = 0; let pa = 0;
    const last = rows.slice(0, 5).map((r) => ({ matchId: r.match_id, at: r.confirmed_at.toISOString(), result: (r.won ? 'W' : 'L') as 'W' | 'L',
      score: games.filter((g) => g.match_id === r.match_id).map((g) => (r.side_no === 1 ? `${g.side1_points}-${g.side2_points}` : `${g.side2_points}-${g.side1_points}`)).join(' ') }));
    const bySide = new Map(rows.map((r) => [r.match_id, r.side_no]));
    for (const g of games) { const s = bySide.get(g.match_id); pf += s === 1 ? g.side1_points : g.side2_points; pa += s === 1 ? g.side2_points : g.side1_points; }
    return { playerId: id, vsPlayerId: vsId, wins: rows.filter((r) => r.won).length, losses: rows.filter((r) => !r.won).length, pointsFor: pf, pointsAgainst: pa, last };
  }

  // ---------- match setup: find people ----------
  private async card(viewerId: string, ps: any[], sportCode?: string) {
    const pub = await this.view.publicSet(ps.map((p) => p.id));
    const career = ps.length ? await this.prisma.player_career_stats.findMany({ where: { player_id: { in: ps.map((p) => p.id) }, ...(sportCode ? { sport_code: sportCode } : {}) } }) : [];
    return ps.map((p) => {
      const l = this.view.label(p, viewerId, pub); const c = career.find((x) => x.player_id === p.id);
      return { playerId: p.id, displayName: l.displayName, initials: l.initials, cityName: (p.cities ?? p.users?.cities)?.name ?? null, rating: c && c.rated_matches > 0 ? Math.round(c.rating) : null, avatarUrl: null, userId: p.is_self && ageOn(dateStr(p.dob), this.clock.now()) >= 18 && p.users?.age_status === 'ADULT' ? p.owner_user_id : null };
    });
  }

  /** name (adults only), exact 10 digit phone (adults' self profile) or player id (QR; works for a child shown by the parent) */
  async search(user: AuthUser, q0: Record<string, any>) {
    const q = parse(searchQ, { q: q0.q, sportCode: q0.sportCode || undefined });
    const include = { cities: true, users: { include: { cities: true } } };
    const adultBefore = new Date(this.clock.now().getTime() - 18 * 365.25 * 86_400_000);
    let ps: any[];
    if (UUID.test(q.q)) ps = await this.prisma.players.findMany({ where: { id: q.q, deleted_at: null }, include });
    else if (/^[6-9][0-9]{9}$/.test(q.q)) ps = await this.prisma.players.findMany({ where: { is_self: true, deleted_at: null, dob: { lte: adultBefore }, users: { phone_e164: `+91${q.q}`, deleted_at: null, is_suspended: false } }, include });
    else {
      const words = q.q.split(/\s+/).filter(Boolean).slice(0, 3);
      ps = await this.prisma.players.findMany({
        where: { deleted_at: null, dob: { lte: adultBefore }, owner_user_id: { not: user.id }, users: { is_suspended: false, deleted_at: null },
          ...(q.sportCode ? { player_sports: { some: { sport_code: q.sportCode } } } : {}),
          AND: words.map((w) => ({ OR: [{ first_name: { contains: w, mode: 'insensitive' as const } }, { last_name: { contains: w, mode: 'insensitive' as const } }] })) },
        include, orderBy: [{ first_name: 'asc' }, { id: 'asc' }], take: 20,
      });
    }
    return this.card(user.id, ps.filter((p) => p.owner_user_id !== user.id), q.sportCode);
  }

  async recent(user: AuthUser, q0: Record<string, any>) {
    const sportCode = q0.sportCode ? String(q0.sportCode) : undefined;
    const mineRows = await this.prisma.match_side_players.findMany({
      where: { players: { owner_user_id: user.id }, matches: { status: { in: ['LIVE', 'SUBMITTED', 'CONFIRMED'] }, ...(sportCode ? { sport_code: sportCode } : {}) } },
      select: { match_id: true }, orderBy: { matches: { created_at: 'desc' } }, take: 30,
    });
    const others = await this.prisma.match_side_players.findMany({
      where: { match_id: { in: mineRows.map((r) => r.match_id) }, player_id: { not: null }, players: { owner_user_id: { not: user.id }, deleted_at: null } },
      include: { players: { include: { cities: true, users: { include: { cities: true } } } }, matches: true }, orderBy: { matches: { created_at: 'desc' } },
    });
    const seen = new Set<string>(); const ps: any[] = [];
    for (const o of others) { if (!seen.has(o.player_id!)) { seen.add(o.player_id!); ps.push(o.players); } if (ps.length >= 10) break; }
    return this.card(user.id, ps, sportCode);
  }

  /** minimal card for picking a scorer by phone: first name and initial only, no phone echoed */
  async lookupUser(user: AuthUser, q: Record<string, any>) {
    const phone = parse(z.object({ phone: z.string().regex(/^[6-9][0-9]{9}$/) }), { phone: q.phone }).phone;
    const u = await this.prisma.users.findFirst({ where: { phone_e164: `+91${phone}`, deleted_at: null, is_suspended: false } });
    if (!u || u.id === user.id) throw new AppError('NOT_FOUND', 'No user with that number', 404);
    const parts = (u.name ?? '').split(/\s+/).filter(Boolean);
    const initials = parts.slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
    return { userId: u.id, displayName: parts.length ? `${parts[0]}${parts[1] ? ` ${parts[1][0]}.` : ''}` : 'WhistleUp user', initials };
  }
}

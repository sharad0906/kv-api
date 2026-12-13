import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { deriveStats, replay, Side } from '../../domain/match-rules';
import { loadVb } from './vb-live';
import { vbSettle } from './vb-settle';
import { vbRateable } from '../../domain/volleyball';
import { rateMatch, START_RATING } from '../../domain/match-rating';
import { NotificationsService } from '../notifications/notifications.service';
import { CompetitionsService } from './competitions.service';
import { DEADLINE_MS, MatchViewService } from './match-view.service';

const submitSchema = z.object({
  resultReason: z.enum(['COMPLETED', 'RETIREMENT', 'WALKOVER']).default('COMPLETED'), winnerSide: z.union([z.literal(1), z.literal(2)]).optional(),
  note: z.string().trim().max(200).optional(), playerOfMatchId: z.string().uuid().optional(),
});
const disputeSchema = z.object({ reason: z.string().trim().min(3).max(300) });
const resolveSchema = z.object({ action: z.enum(['CONFIRM', 'VOID']), note: z.string().trim().max(300).optional() });

/** Submit, confirm, dispute and settlement (stats, Player rating, career). Every transition locks the match row. */
@Injectable()
export class SettleService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService, private readonly notifications: NotificationsService, private readonly competitions: CompetitionsService) {}

  private async lock(tx: any, id: string) { await tx.$queryRaw`SELECT id FROM matches WHERE id = ${id}::uuid FOR UPDATE`; }
  private notify(userId: string, event: string, title: string, body: string, matchId: string, key: string) {
    return this.notifications.notify({ userId, event, title, body, deepLink: `whistleup://matches/${matchId}`, dedupeKey: `${event}:${matchId}:${key}` }).catch(() => undefined);
  }
  private owners(m: any, exceptUser?: string) { return [...new Set<string>(m.match_side_players.map((s: any) => s.players?.owner_user_id).filter((u: string | undefined) => u && u !== exceptUser))]; }

  /** the volleyball replay shaped like the badminton state the submit code reads */
  private async vbState(tx: any, m: any) { const st = (await loadVb(tx, m)).replay.state; return { over: st.over, winner: st.winner, sets: st.sets }; }

  async submit(user: AuthUser, id: string, raw: unknown) {
    const b = parse(submitSchema, raw);
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const m = await this.view.load(id, tx);
      if (!this.view.canScore(m, user.id)) throw new AppError('FORBIDDEN', 'Only the scorer can submit this match', 403);
      const rallies = await tx.rally_events.findMany({ where: { match_id: id, undone_at: null }, orderBy: { seq: 'asc' } });
      const layout = this.view.layout(m);
      const isVb = m.sport_code === 'VOLLEYBALL';
      const state: any = isVb ? await this.vbState(tx, m) : replay(rallies.map((r: any) => r.point_winner_side as Side), this.view.rules(m), layout).state;
      let winner: Side;
      if (b.resultReason === 'COMPLETED') {
        if (m.status !== 'LIVE') throw new AppError('CONFLICT', 'The match is not live', 409);
        if (!state.over) throw new AppError('CONFLICT', 'The match is not finished yet: record the remaining points, or submit a retirement or walkover', 409);
        winner = state.winner!;
      } else {
        if (!b.winnerSide) throw new AppError('VALIDATION_FAILED', 'winnerSide is required for a retirement or walkover', 400, [{ field: 'winnerSide', message: 'required' }]);
        if (!['SCHEDULED', 'LIVE'].includes(m.status)) throw new AppError('CONFLICT', 'The match is already submitted', 409);
        if (b.resultReason === 'WALKOVER' && rallies.length) throw new AppError('CONFLICT', 'A walkover cannot follow played points: use a retirement', 409);
        if (b.resultReason === 'RETIREMENT' && !rallies.length) throw new AppError('CONFLICT', 'No points were played: submit a walkover', 409);
        winner = b.winnerSide;
      }
      // volleyball (V4/V5): per-player stats for rating and career, plus DETAILED rally stats and awards
      const vbd = isVb ? await vbSettle(tx, m, winner) : null;
      const stats = vbd ? [] : deriveStats(rallies.map((r: any) => ({ pointWinnerSide: r.point_winner_side, lastHitterPlayerId: r.last_hitter_player_id, serverPlayerId: r.server_player_id, shotType: r.shot_type, result: r.result })), layout);
      const all = vbd ? vbd.players.map((p) => p.playerId) : [...layout[1], ...layout[2]];
      let pom: string | null = null;
      if (b.playerOfMatchId) { if (!all.includes(b.playerOfMatchId)) throw new AppError('VALIDATION_FAILED', 'playerOfMatchId is not a player in this match', 400, [{ field: 'playerOfMatchId', message: 'not in match' }]); pom = b.playerOfMatchId; }
      else if (vbd) pom = vbd.mvpPlayerId;
      else if (rallies.length) pom = [...stats].sort((x, y) => (y.winners - y.unforcedErrors - y.serviceFaults) - (x.winners - x.unforcedErrors - x.serviceFaults) || Number(y.sideNo === winner) - Number(x.sideNo === winner))[0]?.playerId ?? null;
      const now = this.clock.now();
      const gamesWon = (s: Side) => (isVb ? state.sets : state.games).filter((g: any) => g.winnerSide === s).length;
      await tx.player_match_stats.deleteMany({ where: { match_id: id } });
      if (vbd) {
        await tx.vb_match_stats.deleteMany({ where: { match_id: id } }); await tx.match_awards.deleteMany({ where: { match_id: id } });
        await tx.player_match_stats.createMany({ data: vbd.pms });
        if (vbd.vbRows.length) await tx.vb_match_stats.createMany({ data: vbd.vbRows });
        if (vbd.awards.length) await tx.match_awards.createMany({ data: vbd.awards.map((a) => ({ ...a, created_at: now })) });
      }
      await tx.player_match_stats.createMany({ data: stats.map((s) => ({
        match_id: id, player_id: s.playerId, side_no: s.sideNo, won: s.sideNo === winner, games_won: gamesWon(s.sideNo), games_lost: gamesWon(s.sideNo === 1 ? 2 : 1), points_won: s.pointsWon, points_lost: s.pointsLost,
        winners: s.winners, smashes: s.smashes, unforced_errors: s.unforcedErrors, forced_errors: s.forcedErrors, service_faults: s.serviceFaults, longest_streak: s.longestStreak,
      })) });
      await tx.matches.update({ where: { id }, data: {
        status: 'SUBMITTED', submitted_at: now, submitted_by_user_id: user.id, winner_side: winner, result_reason: b.resultReason, result_note: b.note ?? null, player_of_match_id: pom,
        ended_at: m.ended_at ?? now, updated_at: now, rally_version: { increment: 1 },
      } });
      // self-scored: the submitter's side is implicitly confirmed (the other side confirms)
      if (!m.scorer_user_id) {
        const mine = this.view.ownerOf(m, user.id)[0];
        if (mine) await tx.match_confirmations.create({ data: { id: newId(), match_id: id, side_no: mine.side_no, user_id: user.id, player_id: mine.player_id, decision: 'CONFIRM' } });
      }
    });
    const m = await this.view.load(id);
    for (const uid of this.owners(m, user.id)) await this.notify(uid, 'MATCH_CONFIRM_REQUEST', 'Confirm the result', 'A match result is waiting for your confirmation.', id, 'submit');
    return this.view.dto(m, user.id, user.roles);
  }

  async confirm(user: AuthUser, id: string) {
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const m = await this.view.load(id, tx);
      if (m.status !== 'SUBMITTED') throw new AppError('CONFLICT', 'The match is not waiting for confirmation', 409);
      const mine = this.view.ownerOf(m, user.id);
      if (!mine.length) throw new AppError('FORBIDDEN', 'Only a player in the match (or their parent) can confirm', 403);
      const sides = [...new Set<number>(mine.map((s: any) => s.side_no))];
      if (sides.length > 1) throw new AppError('FORBIDDEN', 'You cannot confirm for both sides', 403);
      if (m.match_confirmations.some((c: any) => c.side_no === sides[0])) return; // idempotent
      await tx.match_confirmations.create({ data: { id: newId(), match_id: id, side_no: sides[0], user_id: user.id, player_id: mine[0].player_id, decision: 'CONFIRM' } });
      const confirmed = new Set([...m.match_confirmations.map((c: any) => c.side_no), sides[0]]);
      if (confirmed.has(1) && confirmed.has(2)) await this.finalise(tx, m, true);
    });
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }

  async dispute(user: AuthUser, id: string, raw: unknown) {
    const b = parse(disputeSchema, raw);
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const m = await this.view.load(id, tx);
      if (m.status !== 'SUBMITTED') throw new AppError('CONFLICT', 'Only a submitted result can be disputed', 409);
      const mine = this.view.ownerOf(m, user.id);
      if (!mine.length) throw new AppError('FORBIDDEN', 'Only a player in the match (or their parent) can dispute', 403);
      const side = mine[0].side_no;
      if (m.match_confirmations.some((c: any) => c.side_no === side)) throw new AppError('CONFLICT', 'Your side already confirmed this result', 409);
      await tx.match_confirmations.create({ data: { id: newId(), match_id: id, side_no: side, user_id: user.id, player_id: mine[0].player_id, decision: 'DISPUTE', reason: b.reason } });
      await tx.matches.update({ where: { id }, data: { status: 'DISPUTED', dispute_reason: b.reason, disputed_by_user_id: user.id, updated_at: this.clock.now() } });
    });
    const m = await this.view.load(id);
    for (const uid of new Set([m.created_by_user_id, m.scorer_user_id].filter(Boolean) as string[])) await this.notify(uid, 'MATCH_DISPUTED', 'Result disputed', 'A player disputed a match result. Review it.', id, 'dispute');
    return this.view.dto(m, user.id, user.roles);
  }

  async resolve(user: AuthUser, id: string, raw: unknown) {
    const b = parse(resolveSchema, raw);
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const m = await this.view.load(id, tx);
      if (m.status !== 'DISPUTED') throw new AppError('CONFLICT', 'The match is not disputed', 409);
      // neutral resolvers only: an admin, the assigned scorer, or an organiser who is not playing
      const neutral = this.view.isAdmin(user.roles) || m.scorer_user_id === user.id || (m.created_by_user_id === user.id && !this.view.isParticipant(m, user.id));
      if (!neutral) throw new AppError('FORBIDDEN', 'Only an admin, the scorer or a non-playing organiser can resolve a dispute', 403);
      await tx.matches.update({ where: { id }, data: { resolved_by_user_id: user.id, result_note: b.note ?? m.result_note } });
      if (b.action === 'VOID') await tx.matches.update({ where: { id }, data: { status: 'VOIDED', updated_at: this.clock.now() } });
      else await this.finalise(tx, m, true);
    });
    const m = await this.view.load(id);
    for (const uid of this.owners(m)) await this.notify(uid, 'MATCH_RESOLVED', 'Dispute resolved', b.action === 'VOID' ? 'The match was voided.' : 'The match result was confirmed.', id, 'resolve');
    return this.view.dto(m, user.id, user.roles);
  }

  /** 48 h without an answer: unrated for friendlies (D-86), auto-confirm (rated) for tournaments. */
  async autoConfirmDue(): Promise<{ confirmed: number }> {
    const cutoff = new Date(this.clock.now().getTime() - DEADLINE_MS);
    const due = await this.prisma.matches.findMany({ where: { status: 'SUBMITTED', submitted_at: { lte: cutoff } }, select: { id: true } });
    let n = 0;
    for (const d of due) {
      await this.prisma.$transaction(async (tx) => {
        await this.lock(tx, d.id);
        const m = await this.view.load(d.id, tx);
        if (m.status !== 'SUBMITTED') return;
        await this.finalise(tx, m, m.kind === 'TOURNAMENT');
        n++;
      });
    }
    return { confirmed: n };
  }

  /** CONFIRMED: rate (unless walkover / unrated), then recompute career stats of every player. */
  private async finalise(tx: any, m: any, rate: boolean) {
    const now = this.clock.now();
    const rated = rate && m.result_reason !== 'WALKOVER' && (m.sport_code !== 'VOLLEYBALL' || (await this.vbRated(tx, m)));
    await tx.matches.update({ where: { id: m.id }, data: { status: 'CONFIRMED', confirmed_at: now, rated, updated_at: now } });
    await this.competitions.onMatchConfirmed(tx, m);
    if (!rated) return;
    await this.rate(tx, m);
  }

  /** D-166/D-168: N <= 6 only, guests never count; a side needs 2 rated players when N > 2 (else 1) */
  private async vbRated(tx: any, m: any) {
    const ids = (await tx.player_match_stats.findMany({ where: { match_id: m.id }, select: { side_no: true } })).map((x: any) => x.side_no);
    return vbRateable(m.team_size, [ids.filter((n: number) => n === 1).length, ids.filter((n: number) => n === 2).length]);
  }

  /** Replays every rated, confirmed match in confirmation order from the start rating (used after demo data is cleaned). */
  async rebuildRatings() {
    await this.prisma.$transaction(async (tx) => {
      await tx.rating_history.deleteMany({});
      await tx.player_career_stats.deleteMany({});
      const ms = await tx.matches.findMany({ where: { status: 'CONFIRMED', rated: true }, orderBy: [{ confirmed_at: 'asc' }, { id: 'asc' }] });
      for (const m of ms) await this.rate(tx, m);
      await tx.leaderboard_snapshots.deleteMany({});
    }, { timeout: 120_000 });
    return this.prisma.player_career_stats.count();
  }

  private async rate(tx: any, m: any) {
    const now = m.confirmed_at ?? this.clock.now();
    const stats = await tx.player_match_stats.findMany({ where: { match_id: m.id } });
    const games = await tx.match_games.findMany({ where: { match_id: m.id, winner_side: { not: null } } });
    const side = (n: number) => stats.filter((s: any) => s.side_no === n);
    const careers = await tx.player_career_stats.findMany({ where: { player_id: { in: stats.map((s: any) => s.player_id) }, sport_code: m.sport_code } });
    const input = (n: number) => ({
      ratings: side(n).map((s: any) => careers.find((c: any) => c.player_id === s.player_id)?.rating ?? START_RATING),
      ratedMatches: side(n).map((s: any) => careers.find((c: any) => c.player_id === s.player_id)?.rated_matches ?? 0),
    });
    const w = m.winner_side as 1 | 2;
    const res = rateMatch(input(1), input(2), w, games.map((g: any) => ({ winnerPts: w === 1 ? g.side1_points : g.side2_points, loserPts: w === 1 ? g.side2_points : g.side1_points })), (m.sport_code === 'VOLLEYBALL' ? m.points_per_set : m.points_per_game));
    const after = new Map<string, number>();
    for (const n of [1, 2] as const) {
      const r = n === 1 ? res.side1 : res.side2;
      for (const s of side(n)) {
        const before = careers.find((c: any) => c.player_id === s.player_id)?.rating ?? START_RATING;
        await tx.rating_history.upsert({
          where: { match_id_player_id: { match_id: m.id, player_id: s.player_id } }, update: {},
          create: { id: newId(), player_id: s.player_id, sport_code: m.sport_code, match_id: m.id, rating_before: before, rating_after: before + r.delta, delta: r.delta, k: r.k, expected: r.expected, margin_mult: res.margin, created_at: now },
        });
        after.set(s.player_id, before + r.delta);
      }
    }
    for (const s of stats) await this.recomputeCareer(tx, s.player_id, m.sport_code, after.get(s.player_id));
  }

  /** career row = sums over rated, confirmed matches; rating = last rating_after (idempotent) */
  async recomputeCareer(tx: any, playerId: string, sportCode: string, rating?: number) {
    const rows = await tx.player_match_stats.findMany({ where: { player_id: playerId, matches: { status: 'CONFIRMED', rated: true, sport_code: sportCode } } });
    const hist = await tx.rating_history.findMany({ where: { player_id: playerId, sport_code: sportCode }, orderBy: { created_at: 'desc' }, take: 1 });
    const sum = (k: string) => rows.reduce((a: number, r: any) => a + r[k], 0);
    const data = {
      matches: rows.length, wins: rows.filter((r: any) => r.won).length, losses: rows.filter((r: any) => !r.won).length,
      games_for: sum('games_won'), games_against: sum('games_lost'), points_for: sum('points_won'), points_against: sum('points_lost'),
      smashes: sum('smashes'), unforced_errors: sum('unforced_errors'), service_faults: sum('service_faults'),
      rating: rating ?? hist[0]?.rating_after ?? START_RATING, rated_matches: await tx.rating_history.count({ where: { player_id: playerId, sport_code: sportCode } }), updated_at: this.clock.now(),
    };
    await tx.player_career_stats.upsert({ where: { player_id_sport_code: { player_id: playerId, sport_code: sportCode } }, update: data, create: { player_id: playerId, sport_code: sportCode, ...data } });
  }
}

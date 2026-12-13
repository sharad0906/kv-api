import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { buildPage, PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { effectiveTone, Landing, LANDINGS, Line, momentLine, rallyLine } from '../../domain/commentary';
import { applyPoint, derivePointWinner, gamePointSide, isDeuce, matchPointSide, other, replay, serverOf, Side } from '../../domain/match-rules';
import { MatchViewService } from './match-view.service';
import { VbScoringService } from './vb-scoring.service';

const LAND = z.enum(LANDINGS);
const SHOTS = ['SMASH', 'CLEAR', 'DROP', 'NET', 'DRIVE', 'LIFT', 'SERVE'] as const;
const RESULTS = ['WINNER', 'UNFORCED_ERROR', 'FORCED_ERROR', 'SERVICE_FAULT'] as const;
const createSchema = z.object({
  pointWinnerSide: z.union([z.literal(1), z.literal(2)]).optional(), lastHitterPlayerId: z.string().uuid().optional(), result: z.enum(RESULTS).optional(),
  shotType: z.enum(SHOTS).optional(), zoneRow: z.enum(['FRONT', 'MID', 'BACK']).optional(), zoneCol: z.enum(['LEFT', 'CENTRE', 'RIGHT']).optional(), landing: LAND.optional(),
});
const patchSchema = z.object({
  lastHitterPlayerId: z.string().uuid().nullable().optional(), result: z.enum(RESULTS).nullable().optional(), shotType: z.enum(SHOTS).nullable().optional(),
  zoneRow: z.enum(['FRONT', 'MID', 'BACK']).nullable().optional(), zoneCol: z.enum(['LEFT', 'CENTRE', 'RIGHT']).nullable().optional(), landing: LAND.nullable().optional(),
});
const feedSchema = z.object({ after: z.coerce.number().int().min(0).default(0), locale: z.enum(['en', 'hi']).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
const MAX_UNDO = 20;
const bad = (field: string, message: string) => new AppError('VALIDATION_FAILED', message, 400, [{ field, message }]);
/** D-94: a landing outside the grid is always an error. Returns the (possibly implied) result. */
function checkLanding(landing: Landing | null | undefined, result: string | null | undefined, row: unknown, col: unknown): string | null | undefined {
  if (!landing) return result;
  if (row || col) throw bad('landing', 'landing cannot be combined with zoneRow/zoneCol');
  if (landing === 'SHORT_SERVE') {
    if (result && result !== 'SERVICE_FAULT') throw bad('result', 'SHORT_SERVE is a SERVICE_FAULT');
    return 'SERVICE_FAULT';
  }
  if (result === 'WINNER') throw bad('result', `${landing} cannot be a winner: it is an error`);
  return result ?? 'UNFORCED_ERROR';
}

const snap = (r: any) => ({ gameNo: r.game_no, seq: r.seq, serverPlayerId: r.server_player_id, lastHitterPlayerId: r.last_hitter_player_id, shotType: r.shot_type, zoneRow: r.zone_row, zoneCol: r.zone_col, landing: r.landing, result: r.result, pointWinnerSide: r.point_winner_side, scoreAfter: r.score_after });

/** Scorer pad. One rally per call; the whole state is rebuilt from the non-undone rallies, so undo is exact. */
@Injectable()
export class RalliesService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService, private readonly vb: VbScoringService) {}

  private async lock(tx: any, id: string) { await tx.$queryRaw`SELECT id FROM matches WHERE id = ${id}::uuid FOR UPDATE`; }

  private async scorable(tx: any, user: AuthUser, id: string) {
    await this.lock(tx, id);
    const m = await this.view.load(id, tx);
    if (!this.view.canScore(m, user.id)) throw new AppError('FORBIDDEN', 'You are not the scorer of this match', 403);
    if (m.status !== 'LIVE') throw new AppError('CONFLICT', 'The match is not live', 409);
    return m;
  }
  private tone(m: any) { return effectiveTone(m.fun_commentary, this.view.anyMinor(m)); }

  /** persist the derived game rows and counters from the replayed state */
  private async sync(tx: any, m: any, rallies: any[]) {
    const { state } = replay(rallies.map((r) => r.point_winner_side as Side), this.view.rules(m), this.view.layout(m));
    const games = state.games.map((g) => ({ n: g.gameNo, a: g.side1, b: g.side2, w: g.winnerSide as number | null }));
    if (!state.over) games.push({ n: state.gameNo, a: state.score[0], b: state.score[1], w: null });
    await tx.match_games.deleteMany({ where: { match_id: m.id } });
    await tx.match_games.createMany({ data: games.map((g) => ({ match_id: m.id, game_no: g.n, side1_points: g.a, side2_points: g.b, winner_side: g.w })) });
    for (const side of [1, 2]) {
      await tx.match_sides.update({ where: { match_id_side_no: { match_id: m.id, side_no: side } }, data: { games_won: state.gamesWon[side - 1], points_won: rallies.filter((r) => r.point_winner_side === side).length } });
    }
    await tx.matches.update({ where: { id: m.id }, data: { rally_version: { increment: 1 }, updated_at: this.clock.now(), ended_at: state.over ? this.clock.now() : null } });
  }

  async add(user: AuthUser, id: string, raw: unknown) {
    return this.prisma.$transaction(async (tx) => {
      const m = await this.scorable(tx, user, id);
      if (m.sport_code === 'VOLLEYBALL') return this.vb.addRally(tx, user, m, raw);
      const b = parse(createSchema, raw);
      const rules = this.view.rules(m); const layout = this.view.layout(m);
      const rallies = await tx.rally_events.findMany({ where: { match_id: id, undone_at: null }, orderBy: { seq: 'asc' } });
      const { state } = replay(rallies.map((r: any) => r.point_winner_side as Side), rules, layout);
      if (state.over) throw new AppError('CONFLICT', 'The match is over: submit the result or undo the last point', 409);
      const all = [...layout[1], ...layout[2]];
      const sideOf = (pid: string): Side | null => (layout[1].includes(pid) ? 1 : layout[2].includes(pid) ? 2 : null);
      const serverId = serverOf(state).playerId;
      b.result = checkLanding(b.landing, b.result, b.zoneRow, b.zoneCol) as any;
      let hitter = b.lastHitterPlayerId ?? null;
      if (hitter && !all.includes(hitter)) throw new AppError('VALIDATION_FAILED', 'lastHitterPlayerId is not a player in this match', 400, [{ field: 'lastHitterPlayerId', message: 'not in match' }]);
      if (!hitter && b.result === 'SERVICE_FAULT') hitter = serverId;
      if (!b.pointWinnerSide && !b.result) throw new AppError('VALIDATION_FAILED', 'Send pointWinnerSide or result with lastHitterPlayerId', 400, [{ field: 'pointWinnerSide', message: 'required' }]);
      let winner: Side;
      try { winner = derivePointWinner({ result: b.result, hitterSide: hitter ? sideOf(hitter) : null, serverSide: state.serverSide, explicit: b.pointWinnerSide }); } catch (e: any) {
        throw new AppError('VALIDATION_FAILED', e.message === 'POINT_WINNER_MISMATCH' ? 'pointWinnerSide does not match result and last hitter' : 'Send pointWinnerSide, or result with lastHitterPlayerId', 400, [{ field: 'result', message: 'cannot derive the point winner' }]);
      }
      const { state: next, info } = applyPoint(state, winner, rules, layout);
      const seq = ((await tx.rally_events.aggregate({ where: { match_id: id }, _max: { seq: true } }))._max.seq ?? 0) + 1;
      const gameNo = state.gameNo;
      const g = next.gameNo === gameNo ? { a: next.score[0], b: next.score[1] } : { a: next.games[next.games.length - 1].side1, b: next.games[next.games.length - 1].side2 };
      const scoreAfter = { gameNo, side1: g.a, side2: g.b, gamesSide1: next.gamesWon[0], gamesSide2: next.gamesWon[1] };
      const rallyId = newId(); const now = this.clock.now();
      const rally = await tx.rally_events.create({ data: {
        id: rallyId, match_id: id, game_no: gameNo, seq, server_player_id: info.serverPlayerId, last_hitter_player_id: hitter, shot_type: b.shotType ?? null, zone_row: b.zoneRow ?? null, zone_col: b.zoneCol ?? null, landing: b.landing ?? null,
        result: b.result ?? null, point_winner_side: winner, score_after: scoreAfter, created_by: user.id, created_at: now,
      } });
      await tx.rally_audit_log.create({ data: { id: newId(), rally_id: rallyId, match_id: id, action: 'ADD', actor_id: user.id, at: now, after: snap(rally) } });
      // commentary
      const tone = this.tone(m); const seed = `${id}:${seq}`;
      const lines: Line[] = [rallyLine({ landing: b.landing, shotType: b.shotType, zoneRow: b.zoneRow, zoneCol: b.zoneCol, result: b.result, pointWinnerSide: winner }, [g.a, g.b], tone, seed)];
      const sc = `${g.a}-${g.b}`;
      if (info.streak && [3, 5, 7, 10, 15].includes(info.streak.count)) lines.push(momentLine('STREAK', tone, seed, { side: info.streak.side, n: info.streak.count }));
      if (info.comeback) lines.push(momentLine('COMEBACK', tone, seed, { side: info.comeback.side, n: info.comeback.deficit }));
      if (!info.gameEnded && isDeuce(next, rules)) lines.push(momentLine('DEUCE', tone, seed, { n: next.score[0] }));
      if (!info.gameEnded) {
        const mp = matchPointSide(next, rules); const gp = gamePointSide(next, rules);
        if (mp) lines.push(momentLine('MATCH_POINT', tone, seed, { side: mp }));
        else if (gp) lines.push(momentLine('GAME_POINT', tone, seed, { side: gp }));
      }
      const games = `${next.gamesWon[0]}-${next.gamesWon[1]}`;
      if (info.gameEnded) lines.push(momentLine('GAME_END', tone, seed, { side: info.gameWinner!, g: gameNo, score: sc, games }));
      if (info.matchEnded) lines.push(momentLine('MATCH_END', tone, seed, { side: next.winner!, games }));
      let cseq = (await tx.commentary_lines.aggregate({ where: { match_id: id }, _max: { seq: true } }))._max.seq ?? 0;
      if (m.scoring_mode !== 'QUICK') await tx.commentary_lines.createMany({ data: lines.map((l) => ({ id: newId(), match_id: id, rally_id: rallyId, seq: ++cseq, kind: l.kind, tone: l.tone, text_en: l.en, text_hi: l.hi, created_at: now })) });
      await this.sync(tx, m, [...rallies, rally]);
      return this.view.liveDto(await this.view.load(id, tx), tx);
    });
  }

  async undo(user: AuthUser, id: string, q: Record<string, any>) {
    const count = parse(z.object({ count: z.coerce.number().int().min(1).max(MAX_UNDO).default(1) }), { count: q.count || undefined }).count;
    return this.prisma.$transaction(async (tx) => {
      const m = await this.scorable(tx, user, id);
      if (m.sport_code === 'VOLLEYBALL') return this.vb.undo(tx, user, m, count);
      const live = await tx.rally_events.findMany({ where: { match_id: id, undone_at: null }, orderBy: { seq: 'asc' } });
      if (!live.length) throw new AppError('CONFLICT', 'Nothing to undo', 409);
      const drop = live.slice(-count).reverse(); const now = this.clock.now();
      for (const r of drop) {
        await tx.rally_events.update({ where: { id: r.id }, data: { undone_at: now } });
        await tx.rally_audit_log.create({ data: { id: newId(), rally_id: r.id, match_id: id, action: 'UNDO', actor_id: user.id, at: now, before: snap(r) } });
        await tx.commentary_lines.updateMany({ where: { rally_id: r.id, retracted_at: null }, data: { retracted_at: now } });
      }
      await this.sync(tx, m, live.slice(0, live.length - drop.length));
      return this.view.liveDto(await this.view.load(id, tx), tx);
    });
  }

  /** volleyball extras: the touch chain, timeouts and substitutions (same scorer rules as a rally) */
  private vbOp(user: AuthUser, id: string, fn: (tx: any, m: any) => Promise<any>) {
    return this.prisma.$transaction(async (tx) => {
      const m = await this.scorable(tx, user, id);
      if (m.sport_code !== 'VOLLEYBALL') throw new AppError('VALIDATION_FAILED', 'This is for volleyball matches only', 422, [{ field: 'matchId', message: 'not a volleyball match' }]);
      return fn(tx, m);
    });
  }
  touch(user: AuthUser, id: string, raw: unknown) { return this.vbOp(user, id, (tx, m) => this.vb.touch(tx, user, m, raw)); }
  timeout(user: AuthUser, id: string, raw: unknown) { return this.vbOp(user, id, (tx, m) => this.vb.timeout(tx, user, m, raw)); }
  substitute(user: AuthUser, id: string, raw: unknown) { return this.vbOp(user, id, (tx, m) => this.vb.substitute(tx, user, m, raw)); }

  async edit(user: AuthUser, id: string, rallyId: string, raw: unknown) {
    const b = parse(patchSchema, raw);
    return this.prisma.$transaction(async (tx) => {
      const m = await this.scorable(tx, user, id);
      if (m.sport_code === 'VOLLEYBALL') throw new AppError('CONFLICT', 'Volleyball rallies cannot be edited: undo and score again', 409);
      const r = await tx.rally_events.findFirst({ where: { id: rallyId, match_id: id, undone_at: null } });
      if (!r) throw new AppError('NOT_FOUND', 'Rally not found', 404);
      const layout = this.view.layout(m); const all = [...layout[1], ...layout[2]];
      const next = {
        hitter: b.lastHitterPlayerId !== undefined ? b.lastHitterPlayerId : r.last_hitter_player_id, result: b.result !== undefined ? b.result : r.result,
        shot: b.shotType !== undefined ? b.shotType : r.shot_type, row: b.zoneRow !== undefined ? b.zoneRow : r.zone_row, col: b.zoneCol !== undefined ? b.zoneCol : r.zone_col,
        landing: b.landing !== undefined ? b.landing : r.landing,
      };
      if (next.landing && (b.zoneRow || b.zoneCol)) { next.row = null; next.col = null; }
      else if (b.landing === undefined && (b.zoneRow || b.zoneCol)) next.landing = null; // a grid zone replaces the landing
      next.result = checkLanding(next.landing as Landing | null, next.result, next.row, next.col) ?? null;
      if (next.hitter && !all.includes(next.hitter)) throw new AppError('VALIDATION_FAILED', 'lastHitterPlayerId is not a player in this match', 400, [{ field: 'lastHitterPlayerId', message: 'not in match' }]);
      const before = await tx.rally_events.findMany({ where: { match_id: id, undone_at: null, seq: { lt: r.seq } }, orderBy: { seq: 'asc' } });
      const { state } = replay(before.map((x: any) => x.point_winner_side as Side), this.view.rules(m), layout);
      let derived: Side | null = null;
      if (next.result === 'SERVICE_FAULT') derived = other(state.serverSide);
      else if (next.result && next.hitter) { const hs: Side = layout[1].includes(next.hitter) ? 1 : 2; derived = next.result === 'WINNER' ? hs : other(hs); }
      if (derived && derived !== r.point_winner_side) throw new AppError('CONFLICT', 'This edit would change who won the point: undo the rally instead', 409);
      const now = this.clock.now();
      const upd = await tx.rally_events.update({ where: { id: r.id }, data: { last_hitter_player_id: next.hitter, result: next.result, shot_type: next.shot, zone_row: next.row, zone_col: next.col, landing: next.landing } });
      await tx.rally_audit_log.create({ data: { id: newId(), rally_id: r.id, match_id: id, action: 'EDIT', actor_id: user.id, at: now, before: snap(r), after: snap(upd) } });
      const sc = r.score_after as any;
      const line = rallyLine({ landing: next.landing, shotType: next.shot, zoneRow: next.row, zoneCol: next.col, result: next.result, pointWinnerSide: r.point_winner_side as Side }, [sc.side1, sc.side2], this.tone(m), `${id}:${r.seq}`);
      await tx.commentary_lines.updateMany({ where: { rally_id: r.id, kind: 'RALLY' }, data: { text_en: line.en, text_hi: line.hi } });
      await tx.matches.update({ where: { id }, data: { rally_version: { increment: 1 }, updated_at: now } });
      return this.view.liveDto(await this.view.load(id, tx), tx);
    });
  }

  async audit(user: AuthUser, id: string, page: PageParams) {
    const m = await this.view.load(id);
    if (m.created_by_user_id !== user.id && !this.view.isAdmin(user.roles)) throw new AppError('FORBIDDEN', 'Only the organiser or an admin can read the rally audit log', 403);
    const off = page.cursor?.o ? Number(page.cursor.o) : 0;
    const rows = await this.prisma.rally_audit_log.findMany({ where: { match_id: id }, orderBy: [{ at: 'asc' }, { id: 'asc' }], skip: off, take: page.limit + 1 });
    const users = await this.prisma.users.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.actor_id))] } } });
    const items = rows.map((r) => ({ id: r.id, rallyId: r.rally_id ?? null, action: r.action, actorId: r.actor_id, actorName: users.find((u) => u.id === r.actor_id)?.name ?? undefined, at: r.at.toISOString(), before: r.before ?? null, after: r.after ?? null }));
    return buildPage(items, page.limit, () => ({ o: off + page.limit }));
  }

  private async visible(user: AuthUser, id: string) {
    const m = await this.view.load(id);
    if (!(await this.view.canView(m, user.id)) && !this.view.isAdmin(user.roles)) throw new AppError('NOT_FOUND', 'Match not found', 404);
    return m;
  }
  async live(user: AuthUser, id: string) { return this.view.liveDto(await this.visible(user, id)); }

  async commentary(user: AuthUser, id: string, q: Record<string, any>) {
    const f = parse(feedSchema, { after: q.after || undefined, locale: q.locale || undefined, limit: q.limit || undefined });
    const m = await this.visible(user, id);
    const locale = f.locale ?? (m.locale as 'en' | 'hi');
    const [rows, latest, retracted] = await Promise.all([
      this.prisma.commentary_lines.findMany({ where: { match_id: id, seq: { gt: f.after }, retracted_at: null }, orderBy: { seq: 'asc' }, take: f.limit }),
      this.prisma.commentary_lines.aggregate({ where: { match_id: id, retracted_at: null }, _max: { seq: true } }),
      this.prisma.commentary_lines.findMany({ where: { match_id: id, retracted_at: { not: null } }, select: { seq: true }, orderBy: { seq: 'asc' } }),
    ]);
    return {
      items: rows.map((r) => ({ seq: r.seq, kind: r.kind, tone: r.tone, text: locale === 'hi' ? (r.text_hi ?? r.text_en) : r.text_en, locale: locale === 'hi' && r.text_hi ? 'hi' : 'en', rallyId: r.rally_id, createdAt: r.created_at.toISOString() })),
      latestSeq: latest._max.seq ?? 0, retractedSeqs: retracted.map((r) => r.seq), locale,
    };
  }
}

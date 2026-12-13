import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { Line } from '../../domain/commentary';
import { vbMomentLine, vbRallyLine, effectiveTone, VbAction } from '../../domain/vb-commentary';
import { applyRally, applySub, LONG_RALLY_TOUCHES, MAX_TIMEOUTS, other, STREAK_STEP } from '../../domain/vb-engine';
import { MatchViewService } from './match-view.service';
import { loadVb, RECEPTION, Side, spOf, teamLabel, VbLoaded, vbName } from './vb-live';

const ACTIONS = ['ACE', 'SERVICE_ERROR', 'KILL', 'BLOCK', 'ATTACK_ERROR', 'BALL_HANDLING_ERROR', 'NET_OR_FAULT', 'RECEPTION_ERROR'] as const;
const slot = z.number().int().min(1).max(14);
const side = z.union([z.literal(1), z.literal(2)]);
const rallySchema = z.object({
  pointWinnerSide: side, action: z.enum(ACTIONS).optional(), actorSlotNo: slot.optional(), assistSlotNo: slot.optional(), digSlotNo: slot.optional(), receiverSlotNo: slot.optional(),
  receptionQuality: z.enum(['PERFECT', 'OK', 'POOR']).optional(),
});
const touchSchema = z.object({ type: z.enum(['DIG', 'SET', 'RECEPTION', 'ATTACK', 'BLOCK_TOUCH']), sideNo: side, slotNo: slot });
const timeoutSchema = z.object({ sideNo: side });
const subSchema = z.object({ sideNo: side, outSlotNo: slot, inSlotNo: slot });
const bad = (field: string, message: string) => new AppError('VALIDATION_FAILED', message, 422, [{ field, message }]);
const MAX_UNDO = 20;

/** Volleyball scoring (V3): rallies, the touch chain, timeouts and substitutions. Called by RalliesService inside its locked transaction. */
@Injectable()
export class VbScoringService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService) {}

  private tone(m: any) { return effectiveTone(m.fun_commentary, this.view.anyMinor(m)); }
  private detailed(m: any) { return m.scoring_mode !== 'QUICK'; }
  private async say(tx: any, m: any, rallyId: string | null, lines: Line[]) {
    if (!lines.length) return;
    let seq = (await tx.commentary_lines.aggregate({ where: { match_id: m.id }, _max: { seq: true } }))._max.seq ?? 0; const now = this.clock.now();
    await tx.commentary_lines.createMany({ data: lines.map((l) => ({ id: newId(), match_id: m.id, rally_id: rallyId, seq: ++seq, kind: l.kind, tone: l.tone, text_en: l.en, text_hi: l.hi, created_at: now })) });
  }
  private async bump(tx: any, m: any, extra: any = {}) { await tx.matches.update({ where: { id: m.id }, data: { rally_version: { increment: 1 }, updated_at: this.clock.now(), ...extra } }); }

  /** persists set rows (games) and counters from the replayed state */
  private async sync(tx: any, m: any, l: VbLoaded) {
    const st = l.replay.state;
    const games = st.sets.map((g) => ({ n: g.setNo, a: g.side1, b: g.side2, w: g.winnerSide as number | null }));
    if (!st.over) games.push({ n: st.setNo, a: st.score[0], b: st.score[1], w: null });
    await tx.match_games.deleteMany({ where: { match_id: m.id } });
    await tx.match_games.createMany({ data: games.map((g) => ({ match_id: m.id, game_no: g.n, side1_points: g.a, side2_points: g.b, winner_side: g.w })) });
    for (const s of [1, 2]) await tx.match_sides.update({ where: { match_id_side_no: { match_id: m.id, side_no: s } }, data: { games_won: st.setsWon[s - 1], points_won: l.rallies.filter((r: any) => r.point_winner_side === s).length } });
    await this.bump(tx, m, { ended_at: st.over ? this.clock.now() : null });
  }
  private async fresh(tx: any, m: any, extra?: any) {
    const m2 = await this.view.load(m.id, tx);
    const out = await this.view.liveDto(m2, tx);
    return extra ? { ...out, ...extra } : out;
  }
  private onCourt(l: VbLoaded, s: Side, slotNo: number) { return l.replay.state.court[s].includes(slotNo); }
  private needSlot(m: any, l: VbLoaded, s: Side, slotNo: number | undefined, field: string) {
    if (slotNo === undefined) return;
    if (!spOf(m, s, slotNo)) throw bad(field, `Slot ${slotNo} is not on side ${s}`);
    if (!this.onCourt(l, s, slotNo)) throw bad(field, `Slot ${slotNo} is not on court for side ${s}`);
  }

  async addRally(tx: any, user: AuthUser, m: any, raw: unknown) {
    const b = parse(rallySchema, raw);
    const l = await loadVb(tx, m); const st = l.replay.state; const detailed = this.detailed(m);
    if (st.over) throw new AppError('CONFLICT', 'The match is over: submit the result or undo the last point', 409);
    const w = b.pointWinnerSide as Side; const now = this.clock.now();
    const pending = l.touches.filter((t: any) => !t.rally_id);
    const serverSide = st.serving; const serverSlot = st.court[serverSide][0];
    let actor: { s: Side; n: number } | null = null;
    let assist: { s: Side; n: number } | null = null; let dig: { s: Side; n: number } | null = null; let receiver: { s: Side; n: number } | null = null;
    if (!detailed && (b.action || b.actorSlotNo || b.assistSlotNo || b.digSlotNo || b.receiverSlotNo || b.receptionQuality)) throw bad('action', 'Rally details are for DETAILED scoring: in QUICK mode send pointWinnerSide only');
    if (b.action) {
      const a = b.action as VbAction;
      const actorSide: Side = a === 'ACE' || a === 'KILL' || a === 'BLOCK' ? w : other(w);
      if (a === 'ACE' && w !== serverSide) throw bad('pointWinnerSide', 'An ace is won by the serving side');
      if (a === 'SERVICE_ERROR' && w === serverSide) throw bad('pointWinnerSide', 'A service error loses the point for the serving side');
      let aslot = b.actorSlotNo;
      if (a === 'ACE' || a === 'SERVICE_ERROR') { if (aslot !== undefined && aslot !== serverSlot) throw bad('actorSlotNo', 'The actor must be the server'); aslot = serverSlot; }
      if (aslot === undefined) throw bad('actorSlotNo', 'actorSlotNo is required for this action');
      this.needSlot(m, l, actorSide, aslot, 'actorSlotNo'); actor = { s: actorSide, n: aslot };
      if ((b.assistSlotNo || b.digSlotNo) && a !== 'KILL') throw bad('assistSlotNo', 'assist and dig credit belong to a KILL');
    } else if (b.actorSlotNo || b.assistSlotNo || b.digSlotNo) throw bad('action', 'action is required with player fields');
    if (b.assistSlotNo) { this.needSlot(m, l, w, b.assistSlotNo, 'assistSlotNo'); assist = { s: w, n: b.assistSlotNo }; }
    if (b.digSlotNo) { this.needSlot(m, l, w, b.digSlotNo, 'digSlotNo'); dig = { s: w, n: b.digSlotNo }; }
    if (b.receiverSlotNo) { this.needSlot(m, l, other(serverSide), b.receiverSlotNo, 'receiverSlotNo'); receiver = { s: other(serverSide), n: b.receiverSlotNo }; }
    // D-183: a KILL's assist / dig credit comes from the last SET / DIG of the attacking side in the chain
    if (b.action === 'KILL') {
      const lastOf = (type: string) => [...pending].reverse().find((t: any) => t.type === type && t.side_no === w);
      if (!assist) { const t = lastOf('SET'); if (t) assist = { s: w, n: t.slot_no }; }
      if (!dig) { const t = lastOf('DIG'); if (t) dig = { s: w, n: t.slot_no }; }
    }
    const { state: next, info } = applyRally(st, w, l.cfg, l.roster, l.replay.courts);
    const seq = ((await tx.rally_events.aggregate({ where: { match_id: m.id }, _max: { seq: true } }))._max.seq ?? 0) + 1;
    const pl = (x: { s: Side; n: number } | null) => spOf(m, x?.s ?? 0, x?.n ?? 0)?.player_id ?? null;
    const set = info.setNoBefore; const shown = next.setNo === set ? { a: next.score[0], b: next.score[1] } : { a: next.sets[next.sets.length - 1].side1, b: next.sets[next.sets.length - 1].side2 };
    const rallyId = newId();
    const snapshot = { setNo: set, serving: serverSide, serverSlotNo: serverSlot, side1: st.court[1], side2: st.court[2] };
    await tx.rally_events.create({ data: {
      id: rallyId, match_id: m.id, game_no: set, seq, server_player_id: pl({ s: serverSide, n: serverSlot }), last_hitter_player_id: pl(actor), point_winner_side: w,
      score_after: { gameNo: set, side1: shown.a, side2: shown.b, gamesSide1: next.setsWon[0], gamesSide2: next.setsWon[1] }, created_by: user.id, created_at: now,
      vb_action: b.action ?? null, actor_player_id: pl(actor), assist_player_id: pl(assist), dig_player_id: pl(dig), reception_quality: b.receptionQuality ? RECEPTION[b.receptionQuality] : null, rotation: snapshot,
      vb: { server: { s: serverSide, n: serverSlot }, actor: actor && { s: actor.s, n: actor.n }, assist, dig, receiver, touches: pending.length },
    } });
    await tx.rally_audit_log.create({ data: { id: newId(), rally_id: rallyId, match_id: m.id, action: 'ADD', actor_id: user.id, at: now, after: { setNo: set, seq, pointWinnerSide: w, action: b.action ?? null, scoreAfter: shown } } });
    // the chain closes with the rally: open touches belong to it, plus the point-ending touch
    let tseq = (await tx.rally_touches.aggregate({ where: { match_id: m.id }, _max: { seq: true } }))._max.seq ?? 0;
    if (pending.length) await tx.rally_touches.updateMany({ where: { id: { in: pending.map((t: any) => t.id) } }, data: { rally_id: rallyId } });
    const closing = b.action === 'KILL' || b.action === 'ATTACK_ERROR' ? 'ATTACK' : b.action === 'BLOCK' ? 'BLOCK_TOUCH' : b.action === 'RECEPTION_ERROR' ? 'RECEPTION' : null;
    if (closing && actor) await tx.rally_touches.create({ data: { id: newId(), match_id: m.id, rally_id: rallyId, seq: ++tseq, type: closing, side_no: actor.s, slot_no: actor.n, created_by: user.id, created_at: now } });

    // commentary (D-185): rally line in DETAILED; the trigger lines in both modes
    const tone = this.tone(m); const sd = `${m.id}:${seq}`; const lines: Line[] = []; const team = (s: Side) => teamLabel(m, s);
    const nm = (x: { s: Side; n: number } | null) => (x ? vbName(m, x.s, x.n, now) : null);
    const sc = `${shown.a}-${shown.b}`; const sets = `${next.setsWon[0]}-${next.setsWon[1]}`;
    if (detailed) lines.push(vbRallyLine({ action: b.action as VbAction | undefined, actorName: nm(actor), assistName: nm(assist), digName: nm(dig), winnerTeam: team(w), score: sc }, tone, sd));
    if (pending.length >= LONG_RALLY_TOUCHES) lines.push(vbMomentLine('LONG_RALLY', tone, sd, { n: pending.length }));
    if (info.streak && info.streak.count % STREAK_STEP === 0) lines.push(vbMomentLine('STREAK', tone, sd, { team: team(info.streak.side), n: info.streak.count }));
    if (info.comeback) lines.push(vbMomentLine('COMEBACK', tone, sd, { team: team(info.comeback.side), n: info.comeback.deficit }));
    if (info.liberoAuto) lines.push(vbMomentLine('LIBERO_SWAP', tone, sd, { team: team(info.liberoAuto.side), p: vbName(m, info.liberoAuto.side, info.liberoAuto.liberoSlot, now), q: vbName(m, info.liberoAuto.side, info.liberoAuto.inSlot, now) }));
    if (!info.setEnded) {
      if (info.matchPointAfter && info.matchPointAfter !== info.matchPointBefore) lines.push(vbMomentLine('MATCH_POINT', tone, sd, { team: team(info.matchPointAfter) }));
      else if (info.setPointAfter && !info.matchPointAfter && info.setPointAfter !== info.setPointBefore) lines.push(vbMomentLine('SET_POINT', tone, sd, { team: team(info.setPointAfter) }));
    }
    if (info.setEnded) lines.push(vbMomentLine('SET_END', tone, sd, { team: team(info.setWinner!), n: set, score: sc, sets }));
    if (info.matchEnded) lines.push(vbMomentLine('MATCH_END', tone, sd, { team: team(next.winner!), sets }));
    if (info.changeEnds) lines.push(vbMomentLine('SIDE_SWITCH', tone, sd, {}));
    await this.say(tx, m, rallyId, lines);
    await this.sync(tx, m, await loadVb(tx, m));
    return this.fresh(tx, m);
  }

  async touch(tx: any, user: AuthUser, m: any, raw: unknown) {
    const b = parse(touchSchema, raw);
    if (!this.detailed(m)) throw new AppError('CONFLICT', 'Touch buttons are for DETAILED scoring', 409);
    const l = await loadVb(tx, m);
    if (l.replay.state.over) throw new AppError('CONFLICT', 'The match is over', 409);
    this.needSlot(m, l, b.sideNo as Side, b.slotNo, 'slotNo');
    const seq = ((await tx.rally_touches.aggregate({ where: { match_id: m.id }, _max: { seq: true } }))._max.seq ?? 0) + 1;
    await tx.rally_touches.create({ data: { id: newId(), match_id: m.id, seq, type: b.type, side_no: b.sideNo, slot_no: b.slotNo, created_by: user.id, created_at: this.clock.now() } });
    await this.bump(tx, m);
    return this.fresh(tx, m);
  }

  async timeout(tx: any, user: AuthUser, m: any, raw: unknown) {
    const b = parse(timeoutSchema, raw);
    const l = await loadVb(tx, m); const st = l.replay.state;
    if (st.over) throw new AppError('CONFLICT', 'The match is over', 409);
    const used = l.timeouts.filter((t: any) => t.set_no === st.setNo && t.side_no === b.sideNo).length;
    const over = used >= MAX_TIMEOUTS;
    if (over && this.detailed(m)) throw new AppError('CONFLICT', `Each team has ${MAX_TIMEOUTS} timeouts per set`, 409, [{ field: 'sideNo', message: 'TIMEOUT_LIMIT' }]);
    await tx.match_timeouts.create({ data: { id: newId(), match_id: m.id, set_no: st.setNo, side_no: b.sideNo, score_side1: st.score[0], score_side2: st.score[1], created_by: user.id, created_at: this.clock.now() } });
    const last = l.rallies[l.rallies.length - 1];
    await this.say(tx, m, null, [vbMomentLine('TIMEOUT', this.tone(m), `${m.id}:to:${st.setNo}:${b.sideNo}:${used}`, { team: teamLabel(m, b.sideNo as Side), score: `${st.score[0]}-${st.score[1]}` })]);
    void last;
    await this.bump(tx, m);
    return this.fresh(tx, m, over ? { warnings: ['TIMEOUT_LIMIT'] } : {});
  }

  async substitute(tx: any, user: AuthUser, m: any, raw: unknown) {
    const b = parse(subSchema, raw);
    const l = await loadVb(tx, m); const st = l.replay.state; const sideNo = b.sideNo as Side;
    const r = applySub(st, l.cfg, l.roster, sideNo, b.outSlotNo, b.inSlotNo, this.detailed(m));
    if (r.error) throw new AppError('VALIDATION_FAILED', r.error, 422, [{ field: 'inSlotNo', message: r.error }]);
    const out = spOf(m, sideNo, b.outSlotNo); const inn = spOf(m, sideNo, b.inSlotNo);
    await tx.match_substitutions.create({ data: { id: newId(), match_id: m.id, set_no: st.setNo, side_no: sideNo, out_side_player_id: out.id, in_side_player_id: inn.id, at_rally: st.rallyCount, is_libero: r.libero, created_at: this.clock.now() } });
    const now = this.clock.now(); const last = l.rallies[l.rallies.length - 1];
    await this.say(tx, m, last?.id ?? null, [vbMomentLine(r.libero ? 'LIBERO_SWAP' : 'SUBSTITUTION', this.tone(m), `${m.id}:sub:${st.rallyCount}:${b.outSlotNo}`, { team: teamLabel(m, sideNo), p: vbName(m, sideNo, b.outSlotNo, now), q: vbName(m, sideNo, b.inSlotNo, now) })]);
    await this.bump(tx, m);
    return this.fresh(tx, m);
  }

  /** D-183: undo removes the last open touch first, then the last rally (with the substitutions that followed it) */
  async undo(tx: any, user: AuthUser, m: any, count: number) {
    if (count > MAX_UNDO) throw bad('count', 'count too large');
    const now = this.clock.now();
    for (let i = 0; i < count; i++) {
      const open = await tx.rally_touches.findFirst({ where: { match_id: m.id, rally_id: null, undone_at: null }, orderBy: { seq: 'desc' } });
      if (open) { await tx.rally_touches.update({ where: { id: open.id }, data: { undone_at: now } }); continue; }
      const live = await tx.rally_events.findMany({ where: { match_id: m.id, undone_at: null }, orderBy: { seq: 'asc' } });
      if (!live.length) { if (i === 0) throw new AppError('CONFLICT', 'Nothing to undo', 409); break; }
      const r = live[live.length - 1];
      await tx.rally_events.update({ where: { id: r.id }, data: { undone_at: now } });
      await tx.rally_touches.updateMany({ where: { rally_id: r.id }, data: { undone_at: now } });
      await tx.match_substitutions.updateMany({ where: { match_id: m.id, undone_at: null, at_rally: { gte: live.length } }, data: { undone_at: now } });
      await tx.commentary_lines.updateMany({ where: { rally_id: r.id, retracted_at: null }, data: { retracted_at: now } });
      await tx.rally_audit_log.create({ data: { id: newId(), rally_id: r.id, match_id: m.id, action: 'UNDO', actor_id: user.id, at: now, before: { seq: r.seq, pointWinnerSide: r.point_winner_side, action: r.vb_action } } });
    }
    await this.sync(tx, m, await loadVb(tx, m));
    return this.fresh(tx, m);
  }
}

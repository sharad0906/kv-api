/** Volleyball match engine (V2/V3, VB-BE-10/11). Pure functions, no I/O. Players are roster slot numbers (guests have no player row).
 *  The whole state is rebuilt from the live rallies (+ substitutions), so undo is exact, same as the badminton engine. */
import { isBackRow, VbMode, VbRole } from './volleyball';

export type Side = 1 | 2;
export const other = (s: Side): Side => (s === 1 ? 2 : 1);
export const MAX_TIMEOUTS = 2;
export const LONG_RALLY_TOUCHES = 6;
export const STREAK_STEP = 4;
export const COMEBACK_DEFICIT = 5;

export interface VbConfig { mode: VbMode; teamSize: number; setsToWin: number; pointsPerSet: number; decidingSetPoints: number; liberoEnabled: boolean }
export interface RosterEntry { slot: number; role: VbRole }
export type Roster = { 1: RosterEntry[]; 2: RosterEntry[] };
/** set -> side -> position (1..6) -> slot */
export type Lineups = Record<number, Partial<Record<Side, Record<number, number>>>>;
export interface VbSub { setNo: number; side: Side; outSlot: number; inSlot: number; atRally: number }

export const maxSetsOf = (c: VbConfig) => 2 * c.setsToWin - 1;
export const isDecidingSet = (c: VbConfig, setNo: number) => c.setsToWin > 1 && setNo === maxSetsOf(c);
export const targetOf = (c: VbConfig, setNo: number) => (isDecidingSet(c, setNo) ? c.decidingSetPoints : c.pointsPerSet);
export const subLimit = (c: VbConfig) => c.teamSize;
/** win by 2, no cap */
export function setWinner(a: number, b: number, target: number): Side | null {
  if (Math.max(a, b) >= target && Math.abs(a - b) >= 2) return a > b ? 1 : 2;
  return null;
}
/** the side that wins the set with the next point (null when nobody is on set point) */
export function setPointSide(score: [number, number], target: number): Side | null {
  for (const s of [1, 2] as Side[]) {
    const own = score[s - 1] + 1; const opp = score[other(s) - 1];
    if (setWinner(s === 1 ? own : opp, s === 1 ? opp : own, target) === s) return s;
  }
  return null;
}

/** serving order shift, identical to `rotate` in ./volleyball: new[1]=old[2] ... new[6]=old[1]. Also the FIXED serve order. */
export const shift = <T>(a: T[]): T[] => [...a.slice(1), a[0]];

/** who starts each set on court: explicit lineup, else the previous set's starting six, else the starters in slot order */
export function startCourts(c: VbConfig, roster: Roster, lineups: Lineups): Record<number, { 1: number[]; 2: number[] }> {
  const out: Record<number, { 1: number[]; 2: number[] }> = {};
  const starters = (s: Side) => roster[s].filter((r) => r.role === 'STARTER').map((r) => r.slot).sort((a, b) => a - b).slice(0, c.teamSize);
  for (let n = 1; n <= maxSetsOf(c); n++) {
    const prev = out[n - 1];
    const pick = (s: Side): number[] => {
      if (c.mode === 'ROTATION') {
        const lu = lineups[n]?.[s];
        if (lu && Object.keys(lu).length === 6) return [1, 2, 3, 4, 5, 6].map((p) => lu[p]);
      }
      return prev ? [...prev[s]] : starters(s);
    };
    out[n] = { 1: pick(1), 2: pick(2) };
  }
  return out;
}

export interface SetResult { setNo: number; side1: number; side2: number; winnerSide: Side | null }
export interface VbState {
  setNo: number; score: [number, number]; setsWon: [number, number]; sets: SetResult[];
  serving: Side; court: { 1: number[]; 2: number[] }; over: boolean; winner: Side | null;
  streakSide: Side | null; streakCount: number; maxDeficit: [number, number];
  rallyCount: number; setRallyCount: number;
  /** per-set substitution bookkeeping */
  subsUsed: [number, number]; left: { 1: Record<number, number>; 2: Record<number, number> }; returned: { 1: number[]; 2: number[] };
  liberoFor: { 1: Record<number, number>; 2: Record<number, number> };
}
export interface PointInfo {
  serverSlot: number; servedBy: Side; sideOut: boolean; setEnded: boolean; setWinner: Side | null; matchEnded: boolean; setNoBefore: number; scoreBefore: [number, number];
  streak: { side: Side; count: number } | null; comeback: { side: Side; deficit: number } | null;
  changeEnds: 'MID_DECIDER' | null; liberoAuto: { side: Side; liberoSlot: number; inSlot: number } | null;
  setPointBefore: Side | null; setPointAfter: Side | null; matchPointAfter: Side | null; matchPointBefore: Side | null;
}

const fresh = (c: VbConfig, courts: ReturnType<typeof startCourts>, setNo: number, base?: Partial<VbState>): VbState => ({
  setNo, score: [0, 0], setsWon: base?.setsWon ?? [0, 0], sets: base?.sets ?? [], serving: setNo % 2 === 1 ? 1 : 2,
  court: { 1: [...courts[setNo][1]], 2: [...courts[setNo][2]] }, over: false, winner: null, streakSide: null, streakCount: 0, maxDeficit: [0, 0],
  rallyCount: base?.rallyCount ?? 0, setRallyCount: 0, subsUsed: [0, 0], left: { 1: {}, 2: {} }, returned: { 1: [], 2: [] }, liberoFor: { 1: {}, 2: {} },
});
export const initVb = (c: VbConfig, courts: ReturnType<typeof startCourts>): VbState => fresh(c, courts, 1);
export const serverSlotOf = (s: VbState) => s.court[s.serving][0];
export const matchPointOf = (c: VbConfig, s: VbState): Side | null => {
  if (s.over) return null;
  const sp = setPointSide(s.score, targetOf(c, s.setNo));
  return sp && s.setsWon[sp - 1] + 1 >= c.setsToWin ? sp : null;
};
export const setPointOf = (c: VbConfig, s: VbState): Side | null => (s.over ? null : setPointSide(s.score, targetOf(c, s.setNo)));

export function applyRally(prev: VbState, winner: Side, c: VbConfig, roster: Roster, courts: ReturnType<typeof startCourts>): { state: VbState; info: PointInfo } {
  if (prev.over) throw new Error('match is over');
  const s: VbState = JSON.parse(JSON.stringify(prev));
  const setNoBefore = s.setNo; const scoreBefore: [number, number] = [...s.score];
  const serverSlot = serverSlotOf(s); const servedBy = s.serving;
  const setPointBefore = setPointOf(c, prev); const matchPointBefore = matchPointOf(c, prev);
  const beforeMax = Math.max(...s.score);
  const sideOut = winner !== s.serving;
  let liberoAuto: PointInfo['liberoAuto'] = null;
  if (sideOut) {
    s.serving = winner; s.court[winner] = shift(s.court[winner]);
    // the libero may not reach the front row: it swaps back with the player it replaced (not a substitution)
    if (c.mode === 'ROTATION') {
      const idx = s.court[winner].findIndex((sl) => roster[winner].find((r) => r.slot === sl)?.role === 'LIBERO');
      if (idx >= 0 && !isBackRow(idx + 1)) {
        const lib = s.court[winner][idx]; const back = s.liberoFor[winner][lib];
        if (back !== undefined) { s.court[winner][idx] = back; delete s.liberoFor[winner][lib]; liberoAuto = { side: winner, liberoSlot: lib, inSlot: back }; }
      }
    }
  }
  s.score[winner - 1]++; s.rallyCount++; s.setRallyCount++;
  if (s.streakSide === winner) s.streakCount++; else { s.streakSide = winner; s.streakCount = 1; }
  const o = other(winner);
  s.maxDeficit[winner - 1] = Math.max(s.maxDeficit[winner - 1], s.score[o - 1] - s.score[winner - 1]);
  s.maxDeficit[o - 1] = Math.max(s.maxDeficit[o - 1], s.score[winner - 1] - s.score[o - 1]);
  const target = targetOf(c, s.setNo);
  let changeEnds: PointInfo['changeEnds'] = null;
  if (isDecidingSet(c, s.setNo) && beforeMax < Math.ceil(c.decidingSetPoints / 2) && Math.max(...s.score) >= Math.ceil(c.decidingSetPoints / 2)) changeEnds = 'MID_DECIDER';
  const sw = setWinner(s.score[0], s.score[1], target);
  let matchEnded = false; let comeback: PointInfo['comeback'] = null;
  const streak = s.streakCount >= STREAK_STEP ? { side: winner, count: s.streakCount } : null;
  const setPointAfterRaw = sw ? null : setPointSide(s.score, target);
  if (sw) {
    if (s.maxDeficit[sw - 1] >= COMEBACK_DEFICIT) comeback = { side: sw, deficit: s.maxDeficit[sw - 1] };
    s.sets.push({ setNo: s.setNo, side1: s.score[0], side2: s.score[1], winnerSide: sw });
    s.setsWon[sw - 1]++;
    if (s.setsWon[sw - 1] >= c.setsToWin) { s.over = true; s.winner = sw; matchEnded = true; } else {
      const n = fresh(c, courts, s.setNo + 1, { setsWon: s.setsWon, sets: s.sets, rallyCount: s.rallyCount });
      Object.assign(s, n);
    }
  }
  const matchPointAfter = sw ? null : (setPointAfterRaw && s.setsWon[setPointAfterRaw - 1] + 1 >= c.setsToWin ? setPointAfterRaw : null);
  return { state: s, info: { serverSlot, servedBy, sideOut, setEnded: !!sw, setWinner: sw, matchEnded, setNoBefore, scoreBefore, streak, comeback, changeEnds, liberoAuto, setPointBefore, setPointAfter: setPointAfterRaw, matchPointAfter, matchPointBefore } };
}

export interface SubResult { state: VbState; error: string | null; libero: boolean }
const roleOf = (roster: Roster, side: Side, slot: number) => roster[side].find((r) => r.slot === slot)?.role;

/** a substitution or libero swap on the current set. `enforce` (DETAILED) applies the libero, limit and return rules; QUICK only shows them. */
export function applySub(prev: VbState, c: VbConfig, roster: Roster, side: Side, outSlot: number, inSlot: number, enforce: boolean): SubResult {
  const s: VbState = JSON.parse(JSON.stringify(prev));
  const fail = (error: string): SubResult => ({ state: prev, error, libero: false });
  if (s.over) return fail('The match is over');
  const court = s.court[side];
  const outRole = roleOf(roster, side, outSlot); const inRole = roleOf(roster, side, inSlot);
  if (!outRole || !inRole) return fail('Both players must be on this side of the roster');
  const idx = court.indexOf(outSlot);
  if (idx < 0) return fail('The player coming off is not on court');
  if (court.includes(inSlot)) return fail('The player coming on is already on court');
  const libero = outRole === 'LIBERO' || inRole === 'LIBERO';
  if (libero) {
    if (!c.liberoEnabled) return fail('The libero is not enabled for this match');
    if (inRole === 'LIBERO') {
      if (enforce && outRole === 'LIBERO') return fail('Invalid swap');
      if (enforce && !isBackRow(idx + 1)) return fail('The libero replaces back-row players only (positions 1, 5, 6)');
      if (enforce && idx === 0 && s.serving === side) return fail('The libero cannot serve');
      s.liberoFor[side][inSlot] = outSlot;
    } else {
      if (enforce && s.liberoFor[side][outSlot] !== undefined && s.liberoFor[side][outSlot] !== inSlot) return fail('The libero swaps back with the player it replaced');
      delete s.liberoFor[side][outSlot];
    }
    court[idx] = inSlot;
    return { state: s, error: null, libero: true };
  }
  if (enforce) {
    if (s.subsUsed[side - 1] >= subLimit(c)) return fail(`At most ${subLimit(c)} substitutions per set`);
    const partner = s.left[side][inSlot];
    if (partner !== undefined && partner !== outSlot) return fail('A substituted player may return only into their own position');
    if (partner === undefined && s.returned[side].includes(inSlot)) return fail('A substituted player may return once per set');
    if (partner !== undefined && s.returned[side].includes(inSlot)) return fail('A substituted player may return once per set');
  }
  const partner = s.left[side][inSlot];
  court[idx] = inSlot;
  s.subsUsed[side - 1]++;
  if (partner !== undefined) { delete s.left[side][inSlot]; s.returned[side].push(inSlot, outSlot); } // the pair is closed for this set
  else s.left[side][outSlot] = inSlot;
  return { state: s, error: null, libero: false };
}

export interface ReplayResult { state: VbState; infos: PointInfo[]; courts: ReturnType<typeof startCourts> }
/** Replays point winners with substitutions interleaved by `atRally` (live rallies played when the substitution was made). */
export function replayVb(c: VbConfig, roster: Roster, lineups: Lineups, winners: Side[], subs: VbSub[] = []): ReplayResult {
  const courts = startCourts(c, roster, lineups);
  let state = initVb(c, courts); const infos: PointInfo[] = [];
  const pending = [...subs];
  const flush = (count: number) => {
    for (let i = 0; i < pending.length;) {
      const sb = pending[i];
      if (sb.atRally <= count && sb.setNo === state.setNo) { const r = applySub(state, c, roster, sb.side, sb.outSlot, sb.inSlot, false); if (!r.error) state = r.state; pending.splice(i, 1); } else i++;
    }
  };
  for (let i = 0; i < winners.length; i++) {
    flush(i);
    const r = applyRally(state, winners[i], c, roster, courts); state = r.state; infos.push(r.info);
  }
  flush(winners.length);
  return { state, infos, courts };
}

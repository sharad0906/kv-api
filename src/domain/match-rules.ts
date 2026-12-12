/**
 * Phase 2 rally-scoring rules (TOURNAMENTS.md §2/§3). Pure, no framework imports.
 * Rally scoring, deuce on/off, cap 30, server follows the rally winner, ends change between games and at the
 * mid-point of the deciding game. State is rebuilt by replaying the non-undone rallies, so undo is a re-run.
 */
export type Side = 1 | 2;
export type MatchFormat = 'SINGLE_GAME' | 'BEST_OF_3' | 'BEST_OF_5';
export type RallyResult = 'WINNER' | 'UNFORCED_ERROR' | 'FORCED_ERROR' | 'SERVICE_FAULT';
export interface Rules { format: MatchFormat; pointsPerGame: number; deuce: boolean }
export const MAX_GAMES: Record<MatchFormat, number> = { SINGLE_GAME: 1, BEST_OF_3: 3, BEST_OF_5: 5 };
export const GAMES_TO_WIN: Record<MatchFormat, number> = { SINGLE_GAME: 1, BEST_OF_3: 2, BEST_OF_5: 3 };
export const SCORE_CAP = 30;
/** sport code -> scoring rule set. Data, not logic: add a sport here once its rules are implemented. */
export const RALLY_RULESETS: Record<string, 'RALLY_TO_TARGET'> = { BADMINTON: 'RALLY_TO_TARGET' };

export const other = (s: Side): Side => (s === 1 ? 2 : 1);

/** Winner of a game at (a, b) or null. */
export function gameWinner(a: number, b: number, r: Rules): Side | null {
  const hi = Math.max(a, b); const lead = Math.abs(a - b);
  const leader: Side = a > b ? 1 : 2;
  if (r.deuce) {
    if (hi >= SCORE_CAP) return leader;
    return hi >= r.pointsPerGame && lead >= 2 ? leader : null;
  }
  return hi >= r.pointsPerGame ? leader : null;
}
export const hasGamePoint = (own: number, opp: number, r: Rules) => gameWinner(own + 1, opp, r) !== null && own + 1 > opp;

export interface GameResult { gameNo: number; side1: number; side2: number; winnerSide: Side | null }
export interface State {
  gameNo: number; score: [number, number]; gamesWon: [number, number]; games: GameResult[];
  serverSide: Side; positions: { 1: string[]; 2: string[] };
  over: boolean; winner: Side | null;
  streakSide: Side | null; streakCount: number;
  maxDeficit: [number, number]; comebackFired: [boolean, boolean];
  rallyCount: number;
}
export interface PointInfo {
  serverPlayerId: string | null; gameEnded: boolean; matchEnded: boolean; gameWinner: Side | null;
  streak: { side: Side; count: number } | null; comeback: { side: Side; deficit: number } | null;
  changeEnds: 'GAME_END' | 'MID_DECIDER' | null;
}
export type Layout = { 1: string[]; 2: string[] };

export function initState(layout: Layout): State {
  return {
    gameNo: 1, score: [0, 0], gamesWon: [0, 0], games: [], serverSide: 1, positions: { 1: [...layout[1]], 2: [...layout[2]] },
    over: false, winner: null, streakSide: null, streakCount: 0, maxDeficit: [0, 0], comebackFired: [false, false], rallyCount: 0,
  };
}

/** Server and court side. Doubles: even own score serves from the right court (index 0), odd from the left (index 1). */
export function serverOf(s: State): { sideNo: Side; playerId: string | null; fromRight: boolean } {
  const own = s.score[s.serverSide - 1]; const players = s.positions[s.serverSide]; const fromRight = own % 2 === 0;
  const playerId = players.length === 0 ? null : players.length === 1 ? players[0] : players[fromRight ? 0 : 1];
  return { sideNo: s.serverSide, playerId, fromRight };
}

export function applyPoint(prev: State, side: Side, rules: Rules, layout: Layout): { state: State; info: PointInfo } {
  if (prev.over) throw new Error('match is over');
  const s: State = JSON.parse(JSON.stringify(prev));
  const serverPlayerId = serverOf(prev).playerId;
  const before = Math.max(...prev.score);
  if (side === s.serverSide) { if (s.positions[side].length === 2) s.positions[side] = [s.positions[side][1], s.positions[side][0]]; } else s.serverSide = side;
  s.score[side - 1]++;
  s.rallyCount++;
  if (s.streakSide === side) s.streakCount++; else { s.streakSide = side; s.streakCount = 1; }
  const o = other(side);
  s.maxDeficit[side - 1] = Math.max(s.maxDeficit[side - 1], s.score[o - 1] - s.score[side - 1]);
  s.maxDeficit[o - 1] = Math.max(s.maxDeficit[o - 1], s.score[side - 1] - s.score[o - 1]);
  let comeback: PointInfo['comeback'] = null;
  if (!s.comebackFired[side - 1] && s.maxDeficit[side - 1] >= 5 && s.score[side - 1] >= s.score[o - 1]) { s.comebackFired[side - 1] = true; comeback = { side, deficit: s.maxDeficit[side - 1] }; }
  let changeEnds: PointInfo['changeEnds'] = null;
  const mid = Math.ceil(rules.pointsPerGame / 2);
  if (s.gameNo === MAX_GAMES[rules.format] && before < mid && Math.max(...s.score) >= mid) changeEnds = 'MID_DECIDER';
  const gw = gameWinner(s.score[0], s.score[1], rules);
  let matchEnded = false;
  const streak = s.streakCount >= 3 ? { side, count: s.streakCount } : null;
  if (gw) {
    s.games.push({ gameNo: s.gameNo, side1: s.score[0], side2: s.score[1], winnerSide: gw });
    s.gamesWon[gw - 1]++;
    if (s.gamesWon[gw - 1] >= GAMES_TO_WIN[rules.format]) { s.over = true; s.winner = gw; matchEnded = true; } else {
      s.gameNo++; s.score = [0, 0]; s.serverSide = gw; s.positions = { 1: [...layout[1]], 2: [...layout[2]] };
      s.streakSide = null; s.streakCount = 0; s.maxDeficit = [0, 0]; s.comebackFired = [false, false]; changeEnds = 'GAME_END';
    }
  }
  return { state: s, info: { serverPlayerId, gameEnded: !!gw, matchEnded, gameWinner: gw, streak, comeback, changeEnds } };
}

/** Replay point winners from a fresh state. */
export function replay(winners: Side[], rules: Rules, layout: Layout): { state: State; infos: PointInfo[] } {
  let state = initState(layout); const infos: PointInfo[] = [];
  for (const w of winners) { const r = applyPoint(state, w, rules, layout); state = r.state; infos.push(r.info); }
  return { state, infos };
}

export function gamePointSide(s: State, r: Rules): Side | null {
  if (s.over) return null;
  const [a, b] = s.score;
  if (hasGamePoint(a, b, r)) return 1; if (hasGamePoint(b, a, r)) return 2; return null;
}
export function matchPointSide(s: State, r: Rules): Side | null {
  const g = gamePointSide(s, r); if (!g) return null;
  const sides: Side[] = []; const [a, b] = s.score;
  if (hasGamePoint(a, b, r)) sides.push(1); if (hasGamePoint(b, a, r)) sides.push(2);
  return sides.find((x) => s.gamesWon[x - 1] + 1 >= GAMES_TO_WIN[r.format]) ?? null;
}
export const isDeuce = (s: State, r: Rules) => r.deuce && !s.over && s.score[0] === s.score[1] && s.score[0] >= r.pointsPerGame - 1;

/** Point winner from the entered details (TOURNAMENTS.md §3). `hitterSide` is the side of the last hitter. */
export function derivePointWinner(input: { result?: RallyResult | null; hitterSide?: Side | null; serverSide: Side; explicit?: Side | null }): Side {
  const { result, hitterSide, serverSide, explicit } = input;
  let derived: Side | null = null;
  if (result === 'SERVICE_FAULT') derived = other(serverSide);
  else if (result && hitterSide) derived = result === 'WINNER' ? hitterSide : other(hitterSide);
  if (derived && explicit && derived !== explicit) throw new Error('POINT_WINNER_MISMATCH');
  const w = derived ?? explicit ?? null;
  if (!w) throw new Error('POINT_WINNER_UNKNOWN');
  return w;
}

export interface RallyForStats { pointWinnerSide: Side; lastHitterPlayerId: string | null; serverPlayerId: string | null; shotType: string | null; result: RallyResult | null }
export interface PlayerStat { playerId: string; sideNo: Side; pointsWon: number; pointsLost: number; winners: number; smashes: number; unforcedErrors: number; forcedErrors: number; serviceFaults: number; longestStreak: number }
/** Per-player derived stats (points won = points of the player's side). */
export function deriveStats(rallies: RallyForStats[], layout: Layout): PlayerStat[] {
  const out: PlayerStat[] = [];
  for (const sideNo of [1, 2] as Side[]) {
    let best = 0; let run = 0;
    for (const r of rallies) { if (r.pointWinnerSide === sideNo) { run++; best = Math.max(best, run); } else run = 0; }
    const won = rallies.filter((r) => r.pointWinnerSide === sideNo).length;
    for (const pid of layout[sideNo]) {
      const mine = rallies.filter((r) => r.lastHitterPlayerId === pid);
      out.push({
        playerId: pid, sideNo, pointsWon: won, pointsLost: rallies.length - won, longestStreak: best,
        winners: mine.filter((r) => r.result === 'WINNER').length, smashes: mine.filter((r) => r.shotType === 'SMASH').length,
        unforcedErrors: mine.filter((r) => r.result === 'UNFORCED_ERROR').length, forcedErrors: mine.filter((r) => r.result === 'FORCED_ERROR').length,
        serviceFaults: rallies.filter((r) => r.result === 'SERVICE_FAULT' && (r.serverPlayerId ?? r.lastHitterPlayerId) === pid).length,
      });
    }
  }
  return out;
}

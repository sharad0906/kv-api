import { applyPoint, deriveStats, derivePointWinner, gamePointSide, gameWinner, initState, isDeuce, matchPointSide, replay, Rules, serverOf, Side } from './match-rules';
import { expectedScore, kFactor, marginMultiplier, rateMatch } from './match-rating';
import { allTemplates, effectiveTone, momentLine, rallyLine, zonePhrase } from './commentary';

const r21: Rules = { format: 'BEST_OF_3', pointsPerGame: 21, deuce: true };
const singles = { 1: ['A'], 2: ['B'] };
const doubles = { 1: ['A1', 'A2'], 2: ['B1', 'B2'] };
const pts = (a: number, b: number): Side[] => [...Array(a).fill(1), ...Array(b).fill(2)];
/** interleaved so neither side runs away early */
const alt = (a: number, b: number): Side[] => { const o: Side[] = []; let x = a; let y = b; while (x || y) { if (x) { o.push(1); x--; } if (y) { o.push(2); y--; } } return o; };

describe('match rules (P2 §2)', () => {
  it('game winner: 21 with a 2-point lead, deuce to 30 cap, deuce off first to target', () => {
    expect(gameWinner(21, 19, r21)).toBe(1);
    expect(gameWinner(21, 20, r21)).toBeNull();
    expect(gameWinner(22, 20, r21)).toBe(1);
    expect(gameWinner(29, 29, r21)).toBeNull();
    expect(gameWinner(30, 29, r21)).toBe(1);
    expect(gameWinner(28, 30, r21)).toBe(2);
    expect(gameWinner(21, 20, { ...r21, deuce: false })).toBe(1);
    expect(gameWinner(11, 9, { ...r21, pointsPerGame: 11 })).toBe(1);
    expect(gameWinner(15, 14, { ...r21, pointsPerGame: 15 })).toBeNull();
    expect(gameWinner(30, 29, { ...r21, pointsPerGame: 11 })).toBe(1); // cap 30 for every format
  });
  it('plays a best-of-3 to the end; ends change between games and at the mid-point of the decider', () => {
    // game 1: 21-10 for side 1, game 2: 15-21, game 3: side 2 to 11 first then side 1 wins 21-19
    const seq = [...alt(21, 10), ...alt(15, 21)];
    const { state, infos } = replay(seq, r21, singles);
    expect(state.gameNo).toBe(3); expect(state.gamesWon).toEqual([1, 1]); expect(infos[29].changeEnds).toBeNull(); expect(infos[30].changeEnds).toBe('GAME_END');
    expect(infos.filter((i) => i.changeEnds === 'GAME_END').length).toBe(2);
    let s = state; const decider: Side[] = [...Array(11).fill(2), ...Array(19).fill(1)];
    let mids = 0;
    for (const w of decider.slice(0, 11)) { const x = applyPoint(s, w, r21, singles); s = x.state; if (x.info.changeEnds === 'MID_DECIDER') mids++; }
    expect(mids).toBe(1);
    const fin = replay([...seq, ...pts(0, 11), ...pts(21, 0)], r21, singles);
    expect(fin.state.over).toBe(true); expect(fin.state.winner).toBe(1);
    expect(() => applyPoint(fin.state, 1, r21, singles)).toThrow();
  });
  it('game point, match point and deuce flags', () => {
    const g1 = replay(alt(21, 5), r21, singles).state; // side 1 won game 1; game 2 starts
    const s = replay([...alt(21, 5), ...alt(20, 10)], r21, singles).state;
    expect(g1.gameNo).toBe(2);
    expect(gamePointSide(s, r21)).toBe(1); expect(matchPointSide(s, r21)).toBe(1);
    const s2 = replay(alt(20, 10), r21, singles).state;
    expect(gamePointSide(s2, r21)).toBe(1); expect(matchPointSide(s2, r21)).toBeNull();
    expect(isDeuce(replay([...Array(20).fill(0).flatMap(() => [1, 2] as Side[])], r21, singles).state, r21)).toBe(true);
  });
  it('singles server follows the rally winner; doubles rotation keeps the same server when the serving side wins', () => {
    let s = initState(singles);
    expect(serverOf(s)).toMatchObject({ sideNo: 1, playerId: 'A', fromRight: true });
    s = applyPoint(s, 2, r21, singles).state; expect(serverOf(s).playerId).toBe('B');
    let d = initState(doubles);
    expect(serverOf(d)).toMatchObject({ playerId: 'A1', fromRight: true });
    d = applyPoint(d, 1, r21, doubles).state; // serving side wins, A1 serves again from the left
    expect(serverOf(d)).toMatchObject({ sideNo: 1, playerId: 'A1', fromRight: false });
    d = applyPoint(d, 2, r21, doubles).state; // receivers win: side 2 serves with 1 point (odd) -> left court player B2
    expect(serverOf(d)).toMatchObject({ sideNo: 2, playerId: 'B2', fromRight: false });
    d = applyPoint(d, 2, r21, doubles).state; d = applyPoint(d, 1, r21, doubles).state; // side 1 wins back the serve at 1 point (odd) -> left court player
    expect(serverOf(d).sideNo).toBe(1);
  });
  it('comeback after a 5+ deficit and 3+ streaks are reported once', () => {
    const seq: Side[] = [...pts(0, 5), ...pts(5, 0)];
    const { infos } = replay(seq, r21, singles);
    expect(infos.filter((i) => i.comeback).length).toBe(1);
    expect(infos[7].streak).toEqual({ side: 1, count: 3 });
  });
  it('derives the point winner from the result and last hitter', () => {
    expect(derivePointWinner({ result: 'WINNER', hitterSide: 2, serverSide: 1 })).toBe(2);
    expect(derivePointWinner({ result: 'UNFORCED_ERROR', hitterSide: 2, serverSide: 1 })).toBe(1);
    expect(derivePointWinner({ result: 'SERVICE_FAULT', serverSide: 1 })).toBe(2);
    expect(derivePointWinner({ serverSide: 1, explicit: 2 })).toBe(2);
    expect(() => derivePointWinner({ result: 'WINNER', hitterSide: 1, serverSide: 1, explicit: 2 })).toThrow('POINT_WINNER_MISMATCH');
    expect(() => derivePointWinner({ serverSide: 1 })).toThrow();
  });
  it('derives per-player stats and the longest streak', () => {
    const st = deriveStats([
      { pointWinnerSide: 1, lastHitterPlayerId: 'A', serverPlayerId: 'A', shotType: 'SMASH', result: 'WINNER' },
      { pointWinnerSide: 1, lastHitterPlayerId: 'A', serverPlayerId: 'A', shotType: null, result: 'WINNER' },
      { pointWinnerSide: 2, lastHitterPlayerId: 'A', serverPlayerId: 'A', shotType: 'DROP', result: 'UNFORCED_ERROR' },
      { pointWinnerSide: 2, lastHitterPlayerId: 'A', serverPlayerId: 'A', shotType: null, result: 'SERVICE_FAULT' },
    ], singles);
    const a = st.find((x) => x.playerId === 'A')!; const b = st.find((x) => x.playerId === 'B')!;
    expect(a).toMatchObject({ pointsWon: 2, winners: 2, smashes: 1, unforcedErrors: 1, serviceFaults: 1, longestStreak: 2 });
    expect(b).toMatchObject({ pointsWon: 2, longestStreak: 2 });
  });
});

describe('player rating (P2 §7)', () => {
  it('expected score, K by status and margin multiplier', () => {
    expect(expectedScore(1000, 1000)).toBeCloseTo(0.5);
    expect(expectedScore(1400, 1000)).toBeCloseTo(0.9091, 3);
    expect(kFactor(1000, 3)).toBe(40); expect(kFactor(1500, 10)).toBe(24); expect(kFactor(1900, 30)).toBe(16);
    expect(marginMultiplier([{ winnerPts: 21, loserPts: 19 }, { winnerPts: 21, loserPts: 19 }], 21)).toBeCloseTo(1.048, 2);
    expect(marginMultiplier([{ winnerPts: 21, loserPts: 10 }], 21)).toBe(1.25);
    expect(marginMultiplier([{ winnerPts: 11, loserPts: 5 }], 11)).toBe(1.25);
  });
  it('rates a provisional singles win and gives doubles partners the same delta', () => {
    const r = rateMatch({ ratings: [1000], ratedMatches: [0] }, { ratings: [1000], ratedMatches: [0] }, 1, [{ winnerPts: 21, loserPts: 10 }], 21);
    expect(r.side1.delta).toBeCloseTo(40 * 1.25 * 0.5); expect(r.side2.delta).toBeCloseTo(-25);
    const d = rateMatch({ ratings: [1200, 1000], ratedMatches: [20, 20] }, { ratings: [1100, 1100], ratedMatches: [20, 20] }, 2, [{ winnerPts: 21, loserPts: 19 }], 21);
    expect(d.side1.before).toBe(1100); expect(d.side1.k).toBe(24);
    expect(d.side1.perPlayer[0].after - d.side1.perPlayer[0].before).toBeCloseTo(d.side1.perPlayer[1].after - d.side1.perPlayer[1].before);
    expect(d.side1.delta).toBeLessThan(0);
    const prov = rateMatch({ ratings: [1200, 1000], ratedMatches: [20, 2] }, { ratings: [1100, 1100], ratedMatches: [20, 20] }, 1, [{ winnerPts: 21, loserPts: 19 }], 21);
    expect(prov.side1.k).toBe(40);
  });
});

describe('commentary templates (P2 §4)', () => {
  it('renders the spec example and has an en and hi line for everything', () => {
    const l = rallyLine({ shotType: 'SMASH', zoneRow: 'BACK', zoneCol: 'LEFT', result: 'WINNER', pointWinnerSide: 1 }, [5, 3], 'NEUTRAL', 's');
    expect(l.en).toBe('Smash to the back-left corner, clean winner. 5-3.');
    expect(l.hi).toContain('स्मैश'); expect(l.hi).toContain('5-3');
    expect(zonePhrase('MID', 'CENTRE')![0]).toBe('the centre of the court');
    expect(zonePhrase(null, null)).toBeNull();
  });
  it('is deterministic and never leaves a placeholder; minors force KIND', () => {
    expect(effectiveTone(true, true)).toBe('KIND'); expect(effectiveTone(true, false)).toBe('FUN'); expect(effectiveTone(false, false)).toBe('NEUTRAL');
    for (const [en, hi] of allTemplates()) {
      const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).map((x) => x.toLowerCase()).sort().join();
      expect(ph(en)).toBe(ph(hi));
    }
    for (const kind of ['GAME_POINT', 'MATCH_POINT', 'DEUCE', 'STREAK', 'COMEBACK', 'GAME_END', 'MATCH_END'] as const)
      for (const tone of ['NEUTRAL', 'FUN', 'KIND'] as const) {
        const m = momentLine(kind, tone, 'x', { side: 1, n: 4, g: 2, score: '21-19', games: '2-1' });
        expect(m.en).not.toMatch(/[{}]/); expect(m.hi).not.toMatch(/[{}]/); expect(m.en.length).toBeGreaterThan(5);
      }
    const fun = rallyLine({ result: 'UNFORCED_ERROR', pointWinnerSide: 2 }, [1, 2], 'FUN', 'y');
    expect(fun.tone).toBe('FUN'); expect(fun.en).toMatch(/Side B/);
  });
});

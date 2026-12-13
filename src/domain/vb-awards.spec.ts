import { AWARDS, awardScore, computeAwards, deriveVbStats, emptyStat, tournamentEligible, VbPlayerStat } from './vb-awards';
import { rateMatch } from './match-rating';
import { vbRateable } from './volleyball';

const st = (key: string, side: 1 | 2, o: Partial<VbPlayerStat> = {}): VbPlayerStat => ({ ...emptyStat(key, side), rallies: 20, ...o });
const get = (r: ReturnType<typeof computeAwards>, a: string) => r.find((x) => x.award === a);

describe('volleyball awards (V5, D-189)', () => {
  it('formulas and eligibility', () => {
    expect(awardScore('BEST_SMASHER', st('a', 1, { k: 5, ae: 2 }), true)).toBe(3);
    expect(awardScore('BEST_SMASHER', st('a', 1, { k: 0, ae: 2 }), true)).toBeNull();
    expect(awardScore('BEST_BLOCKER', st('a', 1, { b: 3 }), true)).toBe(3);
    expect(awardScore('BEST_DEFENDER', st('a', 1, { d: 4, rp: 2, re: 1 }), true)).toBe(5);
    expect(awardScore('BEST_DEFENDER', { ...st('a', 1, { d: 4 }), libero: true }, true)).toBeNull(); // liberos compete for Best libero
    expect(awardScore('BEST_LIBERO', { ...st('a', 1, { d: 4, rp: 2, re: 1 }), libero: true }, true)).toBe(5);
    expect(awardScore('BEST_LIBERO', st('a', 1, { d: 9 }), true)).toBeNull();
    expect(awardScore('BEST_SETTER', st('a', 1, { as: 6, bh: 2 }), true)).toBe(4);
    expect(awardScore('BEST_SETTER', st('a', 1, { as: 0, bh: 2 }), true)).toBeNull();
    // MVP: (K+B+A) + 0.5(D+AS) + 0.25 RP - (AE+SE+RE+BH+NF), x1.1 for the winning team
    const s = st('a', 1, { k: 6, b: 2, a: 1, d: 4, as: 2, rp: 4, ae: 1, se: 1, re: 1, bh: 0, nf: 1 });
    expect(awardScore('MVP', s, false)).toBe(9 + 3 + 1 - 4);
    expect(awardScore('MVP', s, true)).toBe(9.9);
    expect(awardScore('MVP', st('a', 1), true)).toBeNull();
  });

  it('ties: fewer errors, then the winning team, then more rallies', () => {
    const a = st('a', 1, { k: 5, ae: 1 }); const b = st('b', 2, { k: 6, ae: 2 }); // both 4+: equal smasher score 4... a: 4, b: 4
    expect(get(computeAwards([a, b], 2), 'BEST_SMASHER')!.key).toBe('a'); // fewer errors
    const c = st('c', 1, { k: 5, ae: 1 }); const d = st('d', 2, { k: 5, ae: 1 });
    expect(get(computeAwards([c, d], 2), 'BEST_SMASHER')!.key).toBe('d'); // winning team
    expect(get(computeAwards([c, d], 1), 'BEST_SMASHER')!.key).toBe('c');
    const e = st('e', 1, { b: 2, rallies: 30 }); const f = st('f', 1, { b: 2, rallies: 25 });
    expect(get(computeAwards([f, e], 1), 'BEST_BLOCKER')!.key).toBe('e'); // more rallies
    expect(get(computeAwards([f, e], 1), 'BEST_LIBERO')).toBeUndefined(); // no libero played
    expect(computeAwards([], 1)).toEqual([]);
    expect(AWARDS).toHaveLength(6);
  });

  it('tournament minimum: at least 2 matches and at least half of the team matches (D-167)', () => {
    expect(tournamentEligible(1, 1)).toBe(false); expect(tournamentEligible(2, 4)).toBe(true); expect(tournamentEligible(2, 5)).toBe(false); expect(tournamentEligible(3, 5)).toBe(true);
  });

  it('rally chain credit: dig -> set -> kill gives the assist and the dig; the KILL dig field is not double counted', () => {
    const r = (id: string, o: any) => ({ id, pointWinnerSide: 1 as const, action: 'KILL', vb: { actor: { s: 1, n: 4 }, assist: { s: 1, n: 2 }, dig: { s: 1, n: 5 } }, receptionQuality: null, court1: [1, 2, 3, 4, 5, 6], court2: [1, 2, 3, 4, 5, 6], ...o });
    const m = deriveVbStats([r('x', {}), r('y', { action: 'RECEPTION_ERROR', pointWinnerSide: 2, vb: { actor: { s: 1, n: 6 }, receiver: { s: 1, n: 6 } } })],
      [{ rallyId: 'x', type: 'DIG', sideNo: 1, slotNo: 5 }, { rallyId: 'x', type: 'SET', sideNo: 1, slotNo: 2 }], new Set(['1:6']));
    expect(m.get('1:4')).toMatchObject({ k: 1 }); expect(m.get('1:2')).toMatchObject({ as: 1 }); expect(m.get('1:5')).toMatchObject({ d: 1, rallies: 2 });
    expect(m.get('1:6')).toMatchObject({ re: 1, libero: true, rallies: 2 });
  });
});

describe('volleyball Elo and unrated cases (V4, D-166/168/170)', () => {
  it('team average vs team average, the same delta for every player; provisional K=40 if any member is provisional', () => {
    const res = rateMatch({ ratings: [1200, 1000], ratedMatches: [20, 20] }, { ratings: [1100], ratedMatches: [20] }, 1, [{ winnerPts: 25, loserPts: 20 }], 25);
    expect(res.side1.before).toBe(1100); expect(res.side2.before).toBe(1100); expect(res.side1.expected).toBeCloseTo(0.5, 6);
    expect(res.side1.k).toBe(24); expect(res.side1.delta).toBeCloseTo(-res.side2.delta, 6);
    res.side1.perPlayer.forEach((p) => expect(p.after - p.before).toBeCloseTo(res.side1.delta, 6));
    const prov = rateMatch({ ratings: [1000, 1000], ratedMatches: [20, 3] }, { ratings: [1000, 1000], ratedMatches: [20, 20] }, 1, [], 25);
    expect(prov.side1.k).toBe(40); expect(prov.side2.k).toBe(24);
  });
  it('unrated: 7-9 a side, guests only on a side, fewer than 2 rated players when N > 2', () => {
    expect(vbRateable(6, [6, 6])).toBe(true); expect(vbRateable(6, [2, 2])).toBe(true);
    expect(vbRateable(7, [7, 7])).toBe(false); expect(vbRateable(9, [9, 9])).toBe(false);
    expect(vbRateable(6, [1, 6])).toBe(false); expect(vbRateable(3, [6, 1])).toBe(false);
    expect(vbRateable(1, [1, 1])).toBe(true); expect(vbRateable(2, [1, 2])).toBe(true); expect(vbRateable(1, [0, 1])).toBe(false);
  });
});

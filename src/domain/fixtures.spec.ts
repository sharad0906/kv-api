import { knockout, rankTable, roundName, roundRobin, seedOrder } from './fixtures';

describe('fixtures (P2 §1)', () => {
  it('seeds a bracket so 1 and 2 meet only in the final', () => {
    expect(seedOrder(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
  });
  it('knockout gives byes to the top seeds', () => {
    const k = knockout(6);
    expect(k.size).toBe(8); expect(k.rounds).toBe(3);
    const r1 = k.matches.filter((m) => m.round === 1);
    expect(r1.filter((m) => m.seedA === null || m.seedB === null)).toHaveLength(2);
    expect(r1.find((m) => m.seedA === 1)!.seedB).toBeNull(); expect(r1.find((m) => m.seedA === 2)!.seedB).toBeNull();
    expect(k.matches).toHaveLength(7);
    expect([1, 2, 3].map((r) => roundName(r, 3))).toEqual(['Quarter-finals', 'Semi-finals', 'Final']);
    expect(() => knockout(1)).toThrow();
  });
  it('round robin plays every pair once', () => {
    for (const n of [2, 4, 5]) {
      const m = roundRobin(n); expect(m).toHaveLength((n * (n - 1)) / 2);
      expect(new Set(m.map((x) => [x.a, x.b].sort().join('-'))).size).toBe(m.length);
      for (const r of new Set(m.map((x) => x.round))) { const ids = m.filter((x) => x.round === r).flatMap((x) => [x.a, x.b]); expect(new Set(ids).size).toBe(ids.length); }
    }
  });
  it('ranks by wins, game diff, point diff then head to head', () => {
    const res = (a: string, b: string, w: string, ga: number, gb: number, pa: number, pb: number) => ({ a, b, winner: w, gamesA: ga, gamesB: gb, pointsA: pa, pointsB: pb });
    const t = rankTable(['A', 'B', 'C'], [res('A', 'B', 'A', 2, 0, 42, 30), res('B', 'C', 'B', 2, 0, 42, 30), res('A', 'C', 'C', 0, 2, 30, 42)]);
    const two = rankTable(['A', 'B'], [res('A', 'B', 'B', 1, 2, 40, 42)]);
    expect(two.map((r) => [r.id, r.rank])).toEqual([['B', 1], ['A', 2]]);
    const tie = rankTable(['A', 'B', 'C'], [res('A', 'B', 'A', 2, 1, 50, 50), res('B', 'C', 'B', 2, 0, 42, 20), res('A', 'C', 'C', 1, 2, 30, 31)]);
    expect(tie.every((r) => r.wins === 1)).toBe(true); expect(tie[0].gameDiff).toBeGreaterThanOrEqual(tie[2].gameDiff);
  });
});

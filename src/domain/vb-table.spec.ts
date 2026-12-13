import { koSeeds, matchPoints, poolOf, rankVbTable, VbResult } from './vb-table';

const r = (a: string, b: string, winner: string, setsA: number, setsB: number, pointsA = 50, pointsB = 50, setsToWin = 2): VbResult => ({ a, b, winner, setsA, setsB, pointsA, pointsB, setsToWin });
const row = (t: ReturnType<typeof rankVbTable>, id: string) => t.find((x) => x.id === id)!;

describe('volleyball round-robin table (D-171)', () => {
  it('points 3/2/1/0: win by 2+ sets = 3, win the deciding set = 2, lose the deciding set = 1, other loss = 0', () => {
    expect(matchPoints(0, 2)).toEqual([3, 0]); // best of 3: 2-0
    expect(matchPoints(1, 2)).toEqual([2, 1]); // 2-1
    expect(matchPoints(0, 3)).toEqual([3, 0]); // best of 5: 3-0
    expect(matchPoints(1, 3)).toEqual([3, 0]); // 3-1
    expect(matchPoints(2, 3)).toEqual([2, 1]); // 3-2
    expect(matchPoints(0, 1)).toEqual([3, 0]); // a single set
    const t = rankVbTable(['A', 'B', 'C'], [r('A', 'B', 'A', 2, 0), r('B', 'C', 'C', 1, 2), r('A', 'C', 'A', 2, 1)]);
    expect(Object.fromEntries(t.map((x) => [x.id, x.points]))).toEqual({ A: 5, B: 1, C: 3 }); // A 3+2, B 0+1, C 2+1
    expect(t.map((x) => [x.id, x.rank, x.played])).toEqual([['A', 1, 2], ['C', 2, 2], ['B', 3, 2]]);
    expect(row(t, 'B')).toMatchObject({ wins: 0, losses: 2, setsWon: 1, setsLost: 4 });
  });

  it('best of 5: 3-2 gives 2/1, 3-1 gives 3/0', () => {
    const t = rankVbTable(['A', 'B', 'C'], [r('A', 'B', 'A', 3, 2, 50, 50, 3), r('A', 'C', 'A', 3, 1, 50, 50, 3)]);
    expect([row(t, 'A').points, row(t, 'B').points, row(t, 'C').points]).toEqual([5, 1, 0]);
  });

  it('tiebreak 1: points come before wins', () => {
    // Y: one 2-0 win and two deciding losses = 5 pts, 1 win. X: two 2-1 wins and a 0-2 loss = 4 pts, 2 wins
    const t = rankVbTable(['X', 'Y', 'P', 'Q', 'Z'], [r('X', 'P', 'X', 2, 1), r('X', 'Q', 'X', 2, 1), r('Z', 'X', 'Z', 2, 0), r('Y', 'P', 'Y', 2, 0), r('Q', 'Y', 'Q', 2, 1), r('Z', 'Y', 'Z', 2, 1)]);
    expect([row(t, 'Y').points, row(t, 'Y').wins, row(t, 'X').points, row(t, 'X').wins]).toEqual([5, 1, 4, 2]);
    expect(row(t, 'Y').rank).toBeLessThan(row(t, 'X').rank);
  });

  it('tiebreak 2: equal points, more wins goes first', () => {
    // W: a 2-0 win (3) and a 0-2 loss (0) = 3 pts, 1 win. L: three deciding losses = 3 pts, 0 wins
    const t = rankVbTable(['W', 'L', 'a', 'b', 'c', 'd'], [r('W', 'a', 'W', 2, 0), r('b', 'W', 'b', 2, 0), r('c', 'L', 'c', 2, 1), r('d', 'L', 'd', 2, 1), r('a', 'L', 'a', 2, 1)]);
    expect([row(t, 'W').points, row(t, 'W').wins, row(t, 'L').points, row(t, 'L').wins]).toEqual([3, 1, 3, 0]);
    expect(row(t, 'W').rank).toBeLessThan(row(t, 'L').rank);
  });

  it('tiebreak 3: equal points and wins, the better set ratio goes first', () => {
    // A: 2-0 win, 0-2 loss, 1-2 loss = 4 pts, 1 win, sets 3-4 (0.75). B: 2-1 win, 1-2 loss, 1-2 loss = 4 pts, 1 win, sets 4-5 (0.8)
    const t = rankVbTable(['A', 'B', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6'], [r('A', 'o1', 'A', 2, 0), r('o2', 'A', 'o2', 2, 0), r('o3', 'A', 'o3', 2, 1), r('B', 'o4', 'B', 2, 1), r('o5', 'B', 'o5', 2, 1), r('o6', 'B', 'o6', 2, 1)]);
    expect([row(t, 'A').points, row(t, 'A').wins, row(t, 'B').points, row(t, 'B').wins]).toEqual([4, 1, 4, 1]);
    expect([row(t, 'A').setRatio, row(t, 'B').setRatio]).toEqual([0.75, 0.8]);
    expect(row(t, 'B').rank).toBeLessThan(row(t, 'A').rank);
  });

  it('tiebreak 4: equal points, wins and set ratio, the better point ratio goes first', () => {
    // both: a 2-1 win and a 1-2 loss = 3 pts, 1 win, sets 3-3; A scores 100/90 in points, B 100/95
    const t = rankVbTable(['A', 'B', 'o1', 'o2', 'o3', 'o4'], [r('A', 'o1', 'A', 2, 1, 60, 50), r('o2', 'A', 'o2', 2, 1, 50, 40), r('B', 'o3', 'B', 2, 1, 60, 50), r('o4', 'B', 'o4', 2, 1, 55, 40)]);
    expect([row(t, 'A').points, row(t, 'A').wins, row(t, 'A').setRatio, row(t, 'B').points, row(t, 'B').wins, row(t, 'B').setRatio]).toEqual([3, 1, 1, 3, 1, 1]);
    expect(row(t, 'A').pointRatio!).toBeGreaterThan(row(t, 'B').pointRatio!);
    expect(row(t, 'A').rank).toBeLessThan(row(t, 'B').rank);
  });

  it('tiebreak 5: head to head when everything else is level; a full tie shares a rank', () => {
    // A lost 1-2 to B and won 2-1 against C; B won 2-1 against A and lost 1-2 to D: both 3 pts, 1 win, sets 3-3, points level
    const t = rankVbTable(['A', 'B', 'C', 'D'], [r('A', 'B', 'B', 1, 2), r('A', 'C', 'A', 2, 1), r('B', 'D', 'D', 1, 2)]);
    const a = row(t, 'A'); const b = row(t, 'B');
    expect([a.points, a.wins, a.setRatio, a.pointRatio]).toEqual([b.points, b.wins, b.setRatio, b.pointRatio]);
    expect(b.rank).toBeLessThan(a.rank); // B beat A
    const none = rankVbTable(['A', 'B', 'C'], []);
    expect(none.map((x) => x.rank)).toEqual([1, 1, 1]);
  });

  it('a team that never lost a set has a null set ratio and ranks above a lesser record', () => {
    const t = rankVbTable(['A', 'B', 'C'], [r('A', 'B', 'A', 2, 0), r('C', 'B', 'C', 2, 1)]);
    expect(row(t, 'A').setRatio).toBeNull();
    expect(t.map((x) => x.id)).toEqual(['A', 'C', 'B']);
  });

  it('pools: snake draft by seed, and the knockout takes winners first, then runners-up', () => {
    expect([0, 1, 2, 3, 4, 5].map((i) => poolOf(i, 2))).toEqual([1, 2, 2, 1, 1, 2]);
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((i) => poolOf(i, 4))).toEqual([1, 2, 3, 4, 4, 3, 2, 1]);
    expect(koSeeds([{ poolNo: 2, ids: ['b1', 'b2', 'b3'] }, { poolNo: 1, ids: ['a1', 'a2', 'a3'] }], 2)).toEqual(['a1', 'b1', 'a2', 'b2']);
  });
});

/** Volleyball team tournaments (V6, D-171): round-robin points 3/2/1/0, tiebreaks, pool split and knockout seeding. Pure functions. */
export interface VbResult { a: string; b: string; winner: string; setsA: number; setsB: number; pointsA: number; pointsB: number; setsToWin: number }
export interface VbRow {
  id: string; played: number; wins: number; losses: number; points: number; setsWon: number; setsLost: number; pointsFor: number; pointsAgainst: number;
}

/** points for the winner and the loser: 3/0 for a clear win, 2/1 when the loser took a deciding set (best of 1: 3/0) */
export function matchPoints(loserSets: number, setsToWin: number): [number, number] {
  return setsToWin > 1 && loserSets >= setsToWin - 1 ? [2, 1] : [3, 0];
}

/** a/b as a ratio compared without division: negative when x ranks above y. 0 lost counts as unbeaten (all unbeaten rows tie). */
const ratioCmp = (xw: number, xl: number, yw: number, yl: number) => yw * xl - xw * yl;

export function vbRows(ids: string[], results: VbResult[]): VbRow[] {
  const rows = new Map<string, VbRow>(ids.map((id) => [id, { id, played: 0, wins: 0, losses: 0, points: 0, setsWon: 0, setsLost: 0, pointsFor: 0, pointsAgainst: 0 }]));
  for (const r of results) {
    const a = rows.get(r.a); const b = rows.get(r.b); if (!a || !b) continue;
    const aWon = r.winner === r.a; const [pw, pl] = matchPoints(aWon ? r.setsB : r.setsA, r.setsToWin);
    a.played++; b.played++; (aWon ? a : b).wins++; (aWon ? b : a).losses++;
    a.points += aWon ? pw : pl; b.points += aWon ? pl : pw;
    a.setsWon += r.setsA; a.setsLost += r.setsB; b.setsWon += r.setsB; b.setsLost += r.setsA;
    a.pointsFor += r.pointsA; a.pointsAgainst += r.pointsB; b.pointsFor += r.pointsB; b.pointsAgainst += r.pointsA;
  }
  return [...rows.values()];
}

/** points, then wins, then set ratio, then point ratio, then head to head; rows that stay level share a rank */
export function rankVbTable(ids: string[], results: VbResult[]): (VbRow & { rank: number; setRatio: number | null; pointRatio: number | null })[] {
  const rows = vbRows(ids, results);
  const h2h = (x: string, y: string) => { const r = results.find((q) => (q.a === x && q.b === y) || (q.a === y && q.b === x)); return r ? (r.winner === x ? -1 : 1) : 0; };
  const cmp = (x: VbRow, y: VbRow) => y.points - x.points || y.wins - x.wins || ratioCmp(x.setsWon, x.setsLost, y.setsWon, y.setsLost) || ratioCmp(x.pointsFor, x.pointsAgainst, y.pointsFor, y.pointsAgainst);
  const sorted = [...rows].sort((x, y) => cmp(x, y) || h2h(x.id, y.id) || x.id.localeCompare(y.id));
  const ratio = (w: number, l: number) => (l === 0 ? null : Math.round((w / l) * 1000) / 1000);
  return sorted.map((r) => ({ ...r, setRatio: ratio(r.setsWon, r.setsLost), pointRatio: ratio(r.pointsFor, r.pointsAgainst), rank: 1 + sorted.filter((o) => cmp(o, r) < 0 || (cmp(o, r) === 0 && h2h(o.id, r.id) < 0)).length }));
}

/** snake draft of seeds (0-based index in seed order) into pools: 1..P, then P..1, ... */
export function poolOf(seedIndex: number, pools: number): number {
  const row = Math.floor(seedIndex / pools); const col = seedIndex % pools;
  return (row % 2 === 0 ? col : pools - 1 - col) + 1;
}

/** knockout seeding after the pools: every pool winner first, then every runner-up ... so winners meet runners-up of other pools */
export function koSeeds(tables: { poolNo: number; ids: string[] }[], advance: number): string[] {
  const out: string[] = [];
  for (let r = 0; r < advance; r++) for (const t of [...tables].sort((x, y) => x.poolNo - y.poolNo)) if (t.ids[r]) out.push(t.ids[r]);
  return out;
}

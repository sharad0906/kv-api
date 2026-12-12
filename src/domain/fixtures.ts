/** Phase 2 fixtures (TOURNAMENTS.md §1): knockout with byes to a power of two, round robin with the circle method, and table ranking. */
export const nextPow2 = (n: number) => { let p = 1; while (p < n) p *= 2; return p; };

/** Standard bracket order of seeds for size p (1 meets p, 2 meets p-1 ...), so seeds 1 and 2 only meet in the final. */
export function seedOrder(p: number): number[] {
  let order = [1];
  while (order.length < p) { const m = order.length * 2; order = order.flatMap((s) => [s, m + 1 - s]); }
  return order;
}
export interface KoMatch { round: number; position: number; seedA: number | null; seedB: number | null }
/** seeds are 1..n; a seed above n is a bye (null). Returns every match of every round (later rounds have empty seeds). */
export function knockout(n: number): { rounds: number; matches: KoMatch[]; size: number } {
  if (n < 2) throw new Error('need at least 2 entries');
  const size = nextPow2(n); const order = seedOrder(size); const rounds = Math.log2(size);
  const matches: KoMatch[] = [];
  for (let i = 0; i < size / 2; i++) {
    const a = order[2 * i]; const b = order[2 * i + 1];
    matches.push({ round: 1, position: i + 1, seedA: a <= n ? a : null, seedB: b <= n ? b : null });
  }
  for (let r = 2; r <= rounds; r++) for (let i = 0; i < size / 2 ** r; i++) matches.push({ round: r, position: i + 1, seedA: null, seedB: null });
  return { rounds, matches, size };
}
export function roundName(round: number, rounds: number): string {
  const left = rounds - round;
  return left === 0 ? 'Final' : left === 1 ? 'Semi-finals' : left === 2 ? 'Quarter-finals' : `Round of ${2 ** (left + 1)}`;
}
/** circle method: every pair once; a bye round entry is skipped */
export function roundRobin(n: number): { round: number; a: number; b: number }[] {
  const ids: (number | null)[] = Array.from({ length: n }, (_, i) => i + 1); if (n % 2) ids.push(null);
  const m = ids.length; const out: { round: number; a: number; b: number }[] = [];
  let arr = [...ids];
  for (let r = 1; r < m; r++) {
    for (let i = 0; i < m / 2; i++) { const a = arr[i]; const b = arr[m - 1 - i]; if (a && b) out.push({ round: r, a, b }); }
    arr = [arr[0], arr[m - 1], ...arr.slice(1, m - 1)];
  }
  return out;
}
export interface TableRow { id: string; played: number; wins: number; gameDiff: number; pointDiff: number }
export interface Result { a: string; b: string; winner: string; gamesA: number; gamesB: number; pointsA: number; pointsB: number }
/** wins, game diff, point diff, then head to head; equal rows share a rank */
export function rankTable(ids: string[], results: Result[]): (TableRow & { rank: number })[] {
  const rows = new Map<string, TableRow>(ids.map((id) => [id, { id, played: 0, wins: 0, gameDiff: 0, pointDiff: 0 }]));
  for (const r of results) {
    const a = rows.get(r.a)!; const b = rows.get(r.b)!;
    a.played++; b.played++; (r.winner === r.a ? a : b).wins++;
    a.gameDiff += r.gamesA - r.gamesB; b.gameDiff += r.gamesB - r.gamesA; a.pointDiff += r.pointsA - r.pointsB; b.pointDiff += r.pointsB - r.pointsA;
  }
  const h2h = (x: string, y: string) => { const r = results.find((q) => (q.a === x && q.b === y) || (q.a === y && q.b === x)); return r ? (r.winner === x ? -1 : 1) : 0; };
  const cmp = (x: TableRow, y: TableRow) => y.wins - x.wins || y.gameDiff - x.gameDiff || y.pointDiff - x.pointDiff;
  const sorted = [...rows.values()].sort((x, y) => cmp(x, y) || h2h(x.id, y.id) || x.id.localeCompare(y.id));
  return sorted.map((r) => ({ ...r, rank: 1 + sorted.filter((o) => cmp(o, r) < 0 || (cmp(o, r) === 0 && h2h(o.id, r.id) < 0)).length }));
}

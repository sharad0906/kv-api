/** Volleyball match awards (V5, D-164/D-189): pure formulas over DETAILED-mode rally stats. No voting. */
export const AWARDS = ['MVP', 'BEST_SMASHER', 'BEST_BLOCKER', 'BEST_DEFENDER', 'BEST_LIBERO', 'BEST_SETTER'] as const;
export type AwardCode = (typeof AWARDS)[number];
export const QUICK_AWARDS_HINT = 'Score in Detailed mode to get awards';

export interface VbPlayerStat {
  key: string; side: 1 | 2; libero: boolean; rallies: number;
  k: number; ae: number; a: number; se: number; b: number; d: number; as: number; bh: number; nf: number; rp: number; re: number;
}
export const emptyStat = (key: string, side: 1 | 2, libero = false): VbPlayerStat => ({ key, side, libero, rallies: 0, k: 0, ae: 0, a: 0, se: 0, b: 0, d: 0, as: 0, bh: 0, nf: 0, rp: 0, re: 0 });
export const errorsOf = (s: VbPlayerStat) => s.ae + s.se + s.re + s.bh + s.nf;
export const actionsOf = (s: VbPlayerStat) => s.k + s.ae + s.a + s.se + s.b + s.d + s.as + s.bh + s.nf + s.rp + s.re;

/** score and eligibility per award; MVP gets x1.1 on the winning team */
export function awardScore(code: AwardCode, s: VbPlayerStat, won: boolean): number | null {
  switch (code) {
    case 'BEST_SMASHER': return s.k >= 1 ? s.k - s.ae : null;
    case 'BEST_BLOCKER': return s.b >= 1 ? s.b : null;
    case 'BEST_DEFENDER': return !s.libero && s.d + s.rp >= 1 ? s.d + s.rp - s.re : null;
    case 'BEST_LIBERO': return s.libero && s.rallies > 0 ? s.d + s.rp - s.re : null;
    case 'BEST_SETTER': return s.as >= 1 ? s.as - s.bh : null;
    case 'MVP': { if (!actionsOf(s)) return null; const v = (s.k + s.b + s.a) + 0.5 * (s.d + s.as) + 0.25 * s.rp - errorsOf(s); return Math.round(v * (won ? 1.1 : 1) * 1000) / 1000; }
  }
}

export interface AwardResult { award: AwardCode; key: string; score: number }
/** ties: fewer errors, then the winning team, then more rallies played, then key (stable) */
export function computeAwards(stats: VbPlayerStat[], winnerSide: 1 | 2): AwardResult[] {
  const out: AwardResult[] = [];
  for (const code of AWARDS) {
    const c = stats.map((s) => ({ s, v: awardScore(code, s, s.side === winnerSide) })).filter((x): x is { s: VbPlayerStat; v: number } => x.v !== null);
    c.sort((x, y) => y.v - x.v || errorsOf(x.s) - errorsOf(y.s) || Number(y.s.side === winnerSide) - Number(x.s.side === winnerSide) || y.s.rallies - x.s.rallies || x.s.key.localeCompare(y.s.key));
    if (c[0]) out.push({ award: code, key: c[0].s.key, score: c[0].v });
  }
  return out;
}

/** D-167: a tournament award needs at least 50% of the team's matches and at least 2 */
export const tournamentEligible = (played: number, teamMatches: number) => played >= 2 && played * 2 >= teamMatches;
export const sumStats = (rows: VbPlayerStat[]): VbPlayerStat => rows.reduce((a, r) => ({ ...a, rallies: a.rallies + r.rallies, libero: a.libero || r.libero, k: a.k + r.k, ae: a.ae + r.ae, a: a.a + r.a, se: a.se + r.se, b: a.b + r.b, d: a.d + r.d, as: a.as + r.as, bh: a.bh + r.bh, nf: a.nf + r.nf, rp: a.rp + r.rp, re: a.re + r.re }), emptyStat(rows[0]?.key ?? '', rows[0]?.side ?? 1));

interface RallyIn { pointWinnerSide: 1 | 2; action: string | null; vb: any; receptionQuality: number | null; court1: number[]; court2: number[] }
interface TouchIn { rallyId: string | null; type: string; sideNo: number; slotNo: number }
/** per-slot stats from live (non-undone) rallies and their chains; slot keys are `${side}:${slot}` (D-183: digs/sets from the chain plus the KILL shortcut fields) */
export function deriveVbStats(rallies: (RallyIn & { id: string })[], touches: TouchIn[], liberoSlots: Set<string>): Map<string, VbPlayerStat> {
  const m = new Map<string, VbPlayerStat>();
  const get = (side: 1 | 2, slot: number) => { const k = `${side}:${slot}`; if (!m.has(k)) m.set(k, emptyStat(k, side, liberoSlots.has(k))); return m.get(k)!; };
  for (const r of rallies) {
    for (const s of r.court1) get(1, s).rallies++;
    for (const s of r.court2) get(2, s).rallies++;
    const v = r.vb ?? {};
    const actor = v.actor ? get(v.actor.s, v.actor.n) : null;
    switch (r.action) {
      case 'KILL': if (actor) actor.k++; break;
      case 'ATTACK_ERROR': if (actor) actor.ae++; break;
      case 'ACE': if (actor) actor.a++; break;
      case 'SERVICE_ERROR': if (actor) actor.se++; break;
      case 'BLOCK': if (actor) actor.b++; break;
      case 'BALL_HANDLING_ERROR': if (actor) actor.bh++; break;
      case 'NET_OR_FAULT': if (actor) actor.nf++; break;
      case 'RECEPTION_ERROR': if (actor) actor.re++; break;
    }
    if (r.action === 'KILL' && v.assist) get(v.assist.s, v.assist.n).as++;
    const chainDigs = touches.filter((t) => t.rallyId === r.id && t.type === 'DIG');
    for (const t of chainDigs) get(t.sideNo as 1 | 2, t.slotNo).d++;
    if (v.dig && !chainDigs.some((t) => t.sideNo === v.dig.s && t.slotNo === v.dig.n)) get(v.dig.s, v.dig.n).d++;
    if (v.receiver && r.receptionQuality === 3) get(v.receiver.s, v.receiver.n).rp++;
  }
  return m;
}

/** Phase 2 Player rating (TOURNAMENTS.md §7): Elo style, margin multiplier 1.0..1.25, doubles use the team average. */
export const START_RATING = 1000;
export const PROVISIONAL_MATCHES = 10;
export const expectedScore = (ra: number, rb: number) => 1 / (1 + Math.pow(10, (rb - ra) / 400));
/** K = 40 provisional (fewer than 10 rated matches), 16 above 1800, else 24. */
export function kFactor(rating: number, ratedMatches: number): number {
  if (ratedMatches < PROVISIONAL_MATCHES) return 40;
  return rating > 1800 ? 16 : 24;
}
/** 1.0 for a close result up to 1.25 for a rout (21-10 style), scaled to the points per game. */
export function marginMultiplier(games: { winnerPts: number; loserPts: number }[], pointsPerGame: number): number {
  if (!games.length) return 1;
  const avg = games.reduce((a, g) => a + Math.abs(g.winnerPts - g.loserPts), 0) / games.length;
  return 1 + 0.25 * Math.min(1, avg / (pointsPerGame * 0.5));
}
export interface SideInput { ratings: number[]; ratedMatches: number[] }
export interface SideResult { before: number; expected: number; k: number; delta: number; perPlayer: { before: number; after: number }[] }
/** Team average rating; the side is provisional if any member is; each player gets the side's delta. */
export function rateMatch(s1: SideInput, s2: SideInput, winnerSide: 1 | 2, games: { winnerPts: number; loserPts: number }[], pointsPerGame: number) {
  const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  const r1 = avg(s1.ratings); const r2 = avg(s2.ratings);
  const mult = marginMultiplier(games, pointsPerGame);
  const one = (own: SideInput, ra: number, rb: number, won: boolean): SideResult => {
    const e = expectedScore(ra, rb);
    const k = own.ratedMatches.some((n) => n < PROVISIONAL_MATCHES) ? 40 : kFactor(ra, PROVISIONAL_MATCHES);
    const delta = k * mult * ((won ? 1 : 0) - e);
    return { before: ra, expected: e, k, delta, perPlayer: own.ratings.map((r) => ({ before: r, after: r + delta })) };
  };
  return { side1: one(s1, r1, r2, winnerSide === 1), side2: one(s2, r2, r1, winnerSide === 2), margin: mult };
}

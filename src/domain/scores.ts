/** BR-20 Coach Score and BR-22 Player Rating. Pure functions; rounding happens once, at the end. */
export interface CoachScoreWeights { reviews: number; retention: number; improvement: number; verification: number; responsiveness: number }
export interface PlayerRatingConfig {
  base: number; perPoint: number; unverifiedFactor: number; attendanceFactors: { minRate: number; factor: number }[];
}
export const DEFAULT_WEIGHTS: CoachScoreWeights = { reviews: 0.35, retention: 0.25, improvement: 0.2, verification: 0.1, responsiveness: 0.1 };
export const DEFAULT_PLAYER_RATING: PlayerRatingConfig = {
  base: 1000, perPoint: 175, unverifiedFactor: 0.8, attendanceFactors: [{ minRate: 0.75, factor: 1 }, { minRate: 0.5, factor: 0.9 }, { minRate: 0, factor: 0.8 }],
};

export interface CoachScoreInput {
  reviewCount: number; sumStars: number;
  /** null = fewer than 5 eligible players -> 0.5 */
  retention: number | null;
  /** null = fewer than 3 players with two assessments -> IMP 0.5 */
  meanSkillDelta: number | null;
  verification: { verified: boolean; policeVerified: boolean; nisOrSaiOrFederation: boolean };
  /** null = no enquiries -> 0.7 */
  medianFirstResponseHours: number | null;
  prior?: { count: number; mean: number };
}
export interface CoachScoreResult { score: number; R: number; RET: number; IMP: number; VER: number; RESP: number }

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function coachScore(i: CoachScoreInput, w: CoachScoreWeights = DEFAULT_WEIGHTS): CoachScoreResult {
  const prior = i.prior ?? { count: 10, mean: 4.0 };
  const avg = (prior.count * prior.mean + i.sumStars) / (prior.count + i.reviewCount);
  const R = (avg - 1) / 4;
  const RET = i.retention ?? 0.5;
  const IMP = i.meanSkillDelta == null ? 0.5 : clamp(i.meanSkillDelta / 2, 0, 1);
  const VER = (i.verification.verified ? 0.6 : 0) + (i.verification.policeVerified ? 0.2 : 0) + (i.verification.nisOrSaiOrFederation ? 0.2 : 0);
  const h = i.medianFirstResponseHours;
  const RESP = h == null ? 0.7 : h <= 1 ? 1 : h >= 48 ? 0 : 1 - (h - 1) / 47;
  const score = Math.round(1000 * (w.reviews * R + w.retention * RET + w.improvement * IMP + w.verification * VER + w.responsiveness * RESP));
  return { score: clamp(score, 0, 1000), R, RET, IMP, VER, RESP };
}

export interface PlayerRatingInput { templateScores: number[]; coachVerified: boolean; attendanceRate60d: number }
export function playerRating(i: PlayerRatingInput, c: PlayerRatingConfig = DEFAULT_PLAYER_RATING): { rating: number; meanSkill: number; v: number; a: number } {
  const m = i.templateScores.reduce((s, x) => s + x, 0) / i.templateScores.length;
  const v = i.coachVerified ? 1 : c.unverifiedFactor;
  const a = [...c.attendanceFactors].sort((x, y) => y.minRate - x.minRate).find((f) => i.attendanceRate60d >= f.minRate)?.factor ?? 0.8;
  return { rating: Math.round(c.base + c.perPoint * (m - 5) * v * a), meanSkill: m, v, a };
}

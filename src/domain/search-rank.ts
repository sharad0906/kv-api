/** BR-55: default coach search ranking. score = 0.5 x (CoachScore/1000) + 0.3 x distanceScore + 0.2 x availabilityScore. */
export const MAX_DISTANCE_KM = 20;

export const distanceScore = (km: number): number => 1 - Math.min(Math.max(km, 0), MAX_DISTANCE_KM) / MAX_DISTANCE_KM;

export interface RankInput {
  /** 0-1000; null (not yet computed) ranks as 0 so new coaches sit below scored ones */
  coachScore: number | null;
  distanceKm: number;
  /** a matching batch has seats, or a 1-on-1 slot exists in the next 7 days */
  hasAvailability: boolean;
}
export function relevanceScore(i: RankInput): number {
  return 0.5 * ((i.coachScore ?? 0) / 1000) + 0.3 * distanceScore(i.distanceKm) + 0.2 * (i.hasAvailability ? 1 : 0);
}

export type SortKey = 'RELEVANCE' | 'DISTANCE' | 'FEE_ASC' | 'RATING';
export interface Rankable extends RankInput { coachId: string; fromFeePaise: number | null; ratingAvg: number | null }

/** Stable ordering for every sort mode; ties always fall back to coachId so cursors are deterministic. */
export function sortCards<T extends Rankable>(cards: T[], sort: SortKey): T[] {
  const byId = (a: T, b: T) => (a.coachId < b.coachId ? -1 : a.coachId > b.coachId ? 1 : 0);
  const cmp: Record<SortKey, (a: T, b: T) => number> = {
    RELEVANCE: (a, b) => relevanceScore(b) - relevanceScore(a) || a.distanceKm - b.distanceKm || byId(a, b),
    DISTANCE: (a, b) => a.distanceKm - b.distanceKm || relevanceScore(b) - relevanceScore(a) || byId(a, b),
    FEE_ASC: (a, b) => (a.fromFeePaise ?? Infinity) - (b.fromFeePaise ?? Infinity) || relevanceScore(b) - relevanceScore(a) || byId(a, b),
    RATING: (a, b) => (b.ratingAvg ?? -1) - (a.ratingAvg ?? -1) || relevanceScore(b) - relevanceScore(a) || byId(a, b),
  };
  return [...cards].sort(cmp[sort]);
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export type Eligibility = 'NOT_ELIGIBLE_AGE' | 'NOT_ELIGIBLE_GENDER' | null;
export interface BatchRule { minAge: number; maxAge: number; gender: 'OPEN' | 'GIRLS' | 'BOYS' | 'WOMEN' | 'MEN' }
export interface PlayerFacts { age: number; gender: 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED' }

/** US-ENROL-02: age range first, then batch gender. OTHER/UNDISCLOSED players are only eligible for OPEN batches. */
export function checkEligibility(p: PlayerFacts, b: BatchRule): Eligibility {
  if (p.age < b.minAge || p.age > b.maxAge) return 'NOT_ELIGIBLE_AGE';
  if (b.gender === 'OPEN') return null;
  const need = b.gender === 'GIRLS' || b.gender === 'WOMEN' ? 'FEMALE' : 'MALE';
  return p.gender === need ? null : 'NOT_ELIGIBLE_GENDER';
}

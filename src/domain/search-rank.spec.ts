import { distanceScore, haversineKm, relevanceScore, sortCards } from './search-rank';

describe('BR-55 search ranking', () => {
  it('distance score is linear and capped at 20 km', () => {
    expect(distanceScore(0)).toBe(1);
    expect(distanceScore(10)).toBe(0.5);
    expect(distanceScore(20)).toBe(0);
    expect(distanceScore(35)).toBe(0);
  });
  it('score = 0.5 coach + 0.3 distance + 0.2 availability', () => {
    expect(relevanceScore({ coachScore: 862, distanceKm: 2.1, hasAvailability: true })).toBeCloseTo(0.5 * 0.862 + 0.3 * (1 - 2.1 / 20) + 0.2, 10);
    expect(relevanceScore({ coachScore: null, distanceKm: 20, hasAvailability: false })).toBe(0);
    expect(relevanceScore({ coachScore: 1000, distanceKm: 0, hasAvailability: true })).toBeCloseTo(1, 10);
  });
  const c = (coachId: string, o: any = {}) => ({ coachId, coachScore: 500, distanceKm: 5, hasAvailability: true, fromFeePaise: 100000, ratingAvg: 4, ...o });
  it('relevance puts a nearer/better/available coach first, ties by id', () => {
    const r = sortCards([c('b'), c('a'), c('z', { coachScore: 900 }), c('y', { hasAvailability: false })], 'RELEVANCE');
    expect(r.map((x) => x.coachId)).toEqual(['z', 'a', 'b', 'y']);
  });
  it('other sorts', () => {
    expect(sortCards([c('a', { distanceKm: 9 }), c('b', { distanceKm: 3 })], 'DISTANCE').map((x) => x.coachId)).toEqual(['b', 'a']);
    expect(sortCards([c('a', { fromFeePaise: 5 }), c('b', { fromFeePaise: 2 }), c('c', { fromFeePaise: null })], 'FEE_ASC').map((x) => x.coachId)).toEqual(['b', 'a', 'c']);
    expect(sortCards([c('a', { ratingAvg: null }), c('b', { ratingAvg: 4.9 }), c('c', { ratingAvg: 4.1 })], 'RATING').map((x) => x.coachId)).toEqual(['b', 'c', 'a']);
  });
  it('haversine: Kochi to Bengaluru is about 360 km', () => {
    expect(haversineKm(9.9312, 76.2673, 12.9716, 77.5946)).toBeGreaterThan(340);
    expect(haversineKm(9.9312, 76.2673, 12.9716, 77.5946)).toBeLessThan(380);
    expect(haversineKm(9.9, 76.2, 9.9, 76.2)).toBe(0);
  });
});

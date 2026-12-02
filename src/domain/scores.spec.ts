import cases from '../../seed/data/business-rule-test-cases.json';
import { coachScore, playerRating } from './scores';

describe('BR-20 Coach Score against the worked examples', () => {
  const defaults = (v: any, d: number | null) => (typeof v === 'number' ? v : d);
  it.each(cases.coachScore as any[])('$id $name', (c) => {
    const i = c.input;
    const r = coachScore({
      reviewCount: i.reviewCount, sumStars: i.sumStars, retention: defaults(i.retention, null), meanSkillDelta: defaults(i.meanSkillDelta, null),
      verification: i.verification, medianFirstResponseHours: i.medianFirstResponseHours,
    });
    expect(r.score).toBe(c.expectedScore);
    expect(r.R).toBeCloseTo(c.components.R, 3);
    expect(r.IMP).toBeCloseTo(c.components.IMP, 3);
    expect(r.VER).toBeCloseTo(c.components.VER, 3);
    expect(r.RESP).toBeCloseTo(c.components.RESP, 3);
  });
});

describe('BR-22 Player Rating against the worked examples', () => {
  it.each(cases.playerRating as any[])('$id $name', (c) => {
    const r = playerRating({ templateScores: c.input.templateScores, coachVerified: c.input.coachVerified, attendanceRate60d: c.input.attendanceRate60d });
    expect(r.rating).toBe(c.expectedRating);
    expect(r.meanSkill).toBeCloseTo(c.meanSkill, 3);
  });
});

import { addDays, isoWeekday } from './time';
import { computePayout, cutoffMonday, meetsMinimum } from './payouts';
import cases from '../../seed/data/business-rule-test-cases.json';

describe('BR-39 / BR-37 payout maths', () => {
  it.each((cases as any).payouts as any[])('$id $name', (c: any) => {
    expect(computePayout(c.input)).toEqual(c.expected);
  });
  it('uses stored per-payment commission when given (free window)', () => {
    expect(computePayout({ capturedPaise: [100000, 100000], refundsPaise: [], commissionPct: 10, gstOnCommissionPct: 18, commissionPaise: [0, 10000] }))
      .toMatchObject({ commissionPaise: 10000, gstOnCommissionPaise: 1800, netPaise: 188200 });
  });
  it('minimum payout rolls over', () => {
    expect(meetsMinimum(10000, 10000)).toBe(true); expect(meetsMinimum(9999, 10000)).toBe(false); expect(meetsMinimum(-5, 0)).toBe(false);
  });
  it('cutoff is the Monday of the run week (Friday run)', () => {
    const fri = '2026-12-04';
    expect(cutoffMonday(fri, isoWeekday(fri), addDays)).toBe('2026-11-30');
    expect(cutoffMonday('2026-11-30', 1, addDays)).toBe('2026-11-30');
  });
});

import cases from '../../seed/data/business-rule-test-cases.json';
import { closureRefund, refundQuote } from './refund';

describe('BR-38 refunds against the worked examples', () => {
  it.each(cases.refunds as any[])('$id $name', (c) => {
    const r = refundQuote(c.input);
    expect(r.amountPaise).toBe(c.expectedRefundPaise);
    expect(r.rule).toBe(c.rule);
  });
  it('day 7 is outside the first 7 days; closure refunds the unused share', () => {
    expect(refundQuote({ feePaise: 100000, daysIntoCycle: 6, sessionsInCycle: 10, sessionsHeld: 10 }).amountPaise).toBe(0);
    expect(refundQuote({ feePaise: 100000, daysIntoCycle: 7, sessionsInCycle: 10, sessionsHeld: 0 }).rule).toBe('AFTER_7_DAYS_NEEDS_APPROVAL');
    expect(closureRefund(250000, 12, 7)).toBe(145833);
  });
});

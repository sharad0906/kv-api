import { addMonths } from './time';
import { cycleFor, planAllowed, priceFor } from '../modules/enrolments/pricing';

const b = { fee_type: 'MONTHLY', fee_paise: 250000, quarterly_enabled: true, quarterly_discount_pct: 10, package_sessions: null, package_valid_days: null };
describe('enrolment pricing and cycles (BR-33)', () => {
  it('monthly cycle 7 Dec -> 6 Jan, quarterly 7 Dec -> 6 Mar, clamps month ends', () => {
    expect(cycleFor(b, 'MONTHLY', '2026-12-07').cycleEnd).toBe('2027-01-06');
    expect(cycleFor(b, 'QUARTERLY', '2026-12-07').cycleEnd).toBe('2027-03-06');
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(cycleFor(b, 'MONTHLY', '2027-01-01').cycleEnd).toBe('2027-01-31');
  });
  it('quarterly price applies the discount once; plans must match the fee type', () => {
    expect(priceFor(b, 'QUARTERLY').totalPaise).toBe(675000);
    expect(priceFor(b, 'MONTHLY').totalPaise).toBe(250000);
    expect(planAllowed(b, 'QUARTERLY')).toBe(true);
    expect(planAllowed({ ...b, quarterly_enabled: false }, 'QUARTERLY')).toBe(false);
    expect(planAllowed({ ...b, fee_type: 'PACKAGE' }, 'MONTHLY')).toBe(false);
    expect(cycleFor({ ...b, fee_type: 'PACKAGE', package_sessions: 10, package_valid_days: 60 }, 'PACKAGE', '2026-12-01')).toEqual({ cycleStart: '2026-12-01', cycleEnd: '2027-01-29', sessions: 10 });
  });
});

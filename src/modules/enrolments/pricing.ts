import { addDays, addMonths } from '../../domain/time';

export type Plan = 'MONTHLY' | 'QUARTERLY' | 'PER_SESSION' | 'PACKAGE';
export interface PricedBatch { fee_type: string; fee_paise: number; quarterly_enabled: boolean; quarterly_discount_pct: number; package_sessions: number | null; package_valid_days: number | null }

export function planAllowed(b: PricedBatch, plan: Plan): boolean {
  if (b.fee_type === 'MONTHLY') return plan === 'MONTHLY' || (plan === 'QUARTERLY' && b.quarterly_enabled);
  return plan === b.fee_type;
}

/** BR-33 cycle: monthly runs one calendar month from the start date (7 Dec -> 6 Jan); quarterly three. */
export function cycleFor(b: PricedBatch, plan: Plan, start: string): { cycleStart: string; cycleEnd: string | null; sessions: number | null } {
  if (plan === 'MONTHLY') return { cycleStart: start, cycleEnd: addDays(addMonths(start, 1), -1), sessions: null };
  if (plan === 'QUARTERLY') return { cycleStart: start, cycleEnd: addDays(addMonths(start, 3), -1), sessions: null };
  if (plan === 'PACKAGE') return { cycleStart: start, cycleEnd: addDays(start, (b.package_valid_days ?? 30) - 1), sessions: b.package_sessions ?? 1 };
  return { cycleStart: start, cycleEnd: null, sessions: 1 }; // PER_SESSION: one paid session
}

export function priceFor(b: PricedBatch, plan: Plan): { totalPaise: number; breakdown: { label: string; amountPaise: number; note?: string }[] } {
  if (plan === 'QUARTERLY') {
    const gross = b.fee_paise * 3;
    const total = Math.round((gross * (100 - b.quarterly_discount_pct)) / 100);
    const lines = [{ label: 'Batch fee (3 months)', amountPaise: gross }];
    if (gross - total > 0) lines.push({ label: `Quarterly discount (${b.quarterly_discount_pct}%)`, amountPaise: total - gross });
    return { totalPaise: total, breakdown: lines };
  }
  if (plan === 'PACKAGE') return { totalPaise: b.fee_paise, breakdown: [{ label: `Package (${b.package_sessions ?? 1} sessions)`, amountPaise: b.fee_paise }] };
  if (plan === 'PER_SESSION') return { totalPaise: b.fee_paise, breakdown: [{ label: 'Per-session fee', amountPaise: b.fee_paise }] };
  return { totalPaise: b.fee_paise, breakdown: [{ label: 'Batch fee (1 month)', amountPaise: b.fee_paise }] };
}

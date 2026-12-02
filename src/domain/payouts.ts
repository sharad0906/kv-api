/** BR-39 + BR-37 payout maths, integer paise. net = gross - commission - GST on commission - refunds. */
export interface PayoutInput {
  capturedPaise: number[]; refundsPaise: number[];
  commissionPct: number; gstOnCommissionPct: number;
  /** commission already fixed per payment at capture (BR-37 free window applied); when given it replaces the percentage */
  commissionPaise?: number[];
}
export interface PayoutResult { grossPaise: number; commissionPaise: number; gstOnCommissionPaise: number; refundsPaise: number; netPaise: number }
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

export function computePayout(i: PayoutInput): PayoutResult {
  const gross = sum(i.capturedPaise);
  const commission = i.commissionPaise ? sum(i.commissionPaise) : Math.round((gross * i.commissionPct) / 100);
  const gst = Math.round((commission * i.gstOnCommissionPct) / 100);
  const refunds = sum(i.refundsPaise);
  return { grossPaise: gross, commissionPaise: commission, gstOnCommissionPaise: gst, refundsPaise: refunds, netPaise: gross - commission - gst - refunds };
}

/** minimum payout (config PAYOUT_MIN_PAISE, Rs 100): below it the amount rolls over to the next week */
export const meetsMinimum = (netPaise: number, minPaise: number) => netPaise >= minPaise && netPaise > 0;

/** Most recent Monday (IST date) on or before `istDate`: payments captured before the end of that day are in this week's payout. */
export function cutoffMonday(istDate: string, isoWeekday: number, addDays: (d: string, n: number) => string): string {
  return addDays(istDate, -(isoWeekday - 1));
}

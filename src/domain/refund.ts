/** BR-38 refund policy (student-initiated). Amounts are integer paise, rounded once. */
export type RefundRule = 'BEFORE_START_FULL' | 'FIRST_7_DAYS_PRORATA' | 'AFTER_7_DAYS_NEEDS_APPROVAL' | 'COACH_CANCELLED_FULL';
export interface RefundInput { feePaise: number; daysIntoCycle: number; sessionsInCycle: number; sessionsHeld: number }

export function refundQuote(i: RefundInput): { amountPaise: number; rule: RefundRule; eligible: boolean } {
  if (i.daysIntoCycle < 0) return { amountPaise: i.feePaise, rule: 'BEFORE_START_FULL', eligible: true };
  if (i.daysIntoCycle < 7 && i.sessionsInCycle > 0) {
    const unused = Math.max(0, i.sessionsInCycle - i.sessionsHeld);
    return { amountPaise: Math.round((i.feePaise * unused) / i.sessionsInCycle), rule: 'FIRST_7_DAYS_PRORATA', eligible: true };
  }
  return { amountPaise: 0, rule: 'AFTER_7_DAYS_NEEDS_APPROVAL', eligible: false };
}

/** Coach closes the batch: 100% of the unused portion, automatically. */
export function closureRefund(feePaise: number, sessionsInCycle: number, unusedSessions: number): number {
  if (sessionsInCycle <= 0) return feePaise;
  return Math.round((feePaise * Math.min(unusedSessions, sessionsInCycle)) / sessionsInCycle);
}

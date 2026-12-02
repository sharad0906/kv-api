/** BR-19: seatsLeft = capacity - count(ACTIVE, PENDING_PAYMENT still within its hold, OFFERED). */
export interface SeatRow { status: string; holdExpiresAt?: Date | null }

export function seatsTaken(rows: SeatRow[], now: Date): number {
  return rows.filter((r) => {
    if (r.status === 'ACTIVE' || r.status === 'RENEWAL_DUE' || r.status === 'OFFERED') return true;
    if (r.status === 'PENDING_PAYMENT') return !r.holdExpiresAt || r.holdExpiresAt > now;
    return false;
  }).length;
}
export function seatsLeft(capacity: number, rows: SeatRow[], now: Date): number {
  return Math.max(0, capacity - seatsTaken(rows, now));
}

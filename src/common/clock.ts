import { Injectable } from '@nestjs/common';

const IST_OFFSET_MIN = 330; // Asia/Kolkata, no DST

/** Single time source. Tests freeze it with `freeze()`. All local-day logic uses IST helpers. */
@Injectable()
export class Clock {
  private fixed: Date | null = null;
  now(): Date { return this.fixed ? new Date(this.fixed) : new Date(); }
  freeze(at: Date | string): void { this.fixed = new Date(at); }
  advance(ms: number): void { this.fixed = new Date(this.now().getTime() + ms); }
  unfreeze(): void { this.fixed = null; }
  /** Current IST calendar date as YYYY-MM-DD. */
  todayIst(): string { return istDate(this.now()); }
}

export function istDate(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MIN * 60000).toISOString().slice(0, 10);
}
/** 0 = Sunday ... 6 = Saturday, in IST. */
export function istWeekday(d: Date): number {
  return new Date(d.getTime() + IST_OFFSET_MIN * 60000).getUTCDay();
}
/** Whole years between a YYYY-MM-DD dob and `at`, evaluated on the IST calendar date. */
export function ageOn(dob: string, at: Date): number {
  const [y, m, d] = dob.split('-').map(Number);
  const [ty, tm, td] = istDate(at).split('-').map(Number);
  let age = ty - y;
  if (tm < m || (tm === m && td < d)) age -= 1;
  return age;
}

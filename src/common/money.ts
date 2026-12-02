/** Money is integer paise everywhere. Round only at the final step. */
export function assertPaise(n: number): number {
  if (!Number.isInteger(n)) throw new Error(`Not an integer paise amount: ${n}`);
  return n;
}
/** pct of an amount (pct may be fractional, e.g. 12.5). Single final rounding. */
export function pctOf(paise: number, pct: number): number {
  return Math.round((paise * pct) / 100);
}
export const rupeesToPaise = (r: number): number => Math.round(r * 100);
export function formatInr(paise: number): string {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const p = abs % 100;
  const s = rupees.toString();
  const last3 = s.slice(-3);
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${sign}₹${rest ? rest + ',' : ''}${last3}${p ? '.' + String(p).padStart(2, '0') : ''}`;
}

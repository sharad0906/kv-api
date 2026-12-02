import { createHmac, timingSafeEqual } from 'crypto';
import { env } from '../../common/env';


const sign = (id: string, exp: number) => createHmac('sha256', env.jwtSecret).update(`statement:${id}:${exp}`).digest('hex');
/** short-lived signed link to the payout statement PDF served by this API */
export const statementLink = (payoutId: string, nowMs: number, ttlSec = 3600) => {
  const exp = Math.floor(nowMs / 1000) + ttlSec;
  return `${env.publicBaseUrl}/v1/files/statements/${payoutId}.pdf?exp=${exp}&sig=${sign(payoutId, exp)}`;
};
export function statementLinkValid(id: string, exp: string, sig: string, nowMs: number) {
  const e = Number(exp); const good = Buffer.from(sign(id, e), 'hex'); const given = Buffer.from(String(sig ?? ''), 'hex');
  return Number.isFinite(e) && e >= nowMs / 1000 && given.length === good.length && timingSafeEqual(given, good);
}

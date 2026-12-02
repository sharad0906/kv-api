import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { FundAccount, PaymentGateway, PayoutTarget } from './payment-gateway';

export function maskPayout(t: PayoutTarget): string {
  if (t.method === 'BANK') return `XXXX${t.accountNumber.slice(-4)}`;
  const [name, handle] = t.upiId.split('@');
  return `${name.slice(0, 1)}${'•'.repeat(3)}@${handle}`;
}

/** Deterministic mock: penny-drop passes unless the UPI id / account name contains "invalid". */
@Injectable()
export class MockPaymentGateway implements PaymentGateway {
  async createFundAccount(coachId: string, t: PayoutTarget): Promise<FundAccount> {
    const key = t.method === 'UPI' ? t.upiId : `${t.accountNumber}:${t.ifsc}`;
    const ref = `fa_mock_${createHash('sha256').update(`${coachId}:${key}`).digest('hex').slice(0, 14)}`;
    const bad = (t.method === 'UPI' ? t.upiId : t.accountName).toLowerCase().includes('invalid');
    return { ref, masked: maskPayout(t), verified: !bad };
  }
}

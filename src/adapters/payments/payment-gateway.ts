export const PAYMENT_GATEWAY = Symbol('PaymentGateway');
export type PayoutTarget = { method: 'UPI'; upiId: string } | { method: 'BANK'; accountNumber: string; ifsc: string; accountName: string };
export interface FundAccount { ref: string; masked: string; verified: boolean }
/** Gateway adapter. This file covers payout accounts (BE-11); orders, refunds, mandates and payouts are added with the payments tickets. */
export interface PaymentGateway {
  /** Create the provider fund account and run the Rs 1 penny-drop. The full account number is never persisted by us. */
  createFundAccount(coachId: string, target: PayoutTarget): Promise<FundAccount>;
}

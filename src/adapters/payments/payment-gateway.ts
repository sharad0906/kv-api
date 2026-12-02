export const PAYMENT_GATEWAY = Symbol('PaymentGateway');
export type PayoutTarget = { method: 'UPI'; upiId: string } | { method: 'BANK'; accountNumber: string; ifsc: string; accountName: string };
export interface FundAccount { ref: string; masked: string; verified: boolean }
export interface GatewayOrder { orderId: string; keyId: string }
export interface GatewayEvent {
  eventId: string;
  type: 'payment.captured' | 'payment.failed';
  orderId: string; paymentId: string; method?: string; failureReason?: string;
}
/** Gateway adapter. Payout accounts (BE-11) and orders/webhooks (BE-24); refunds, mandates and payouts arrive with their tickets. */
export interface PaymentGateway {
  /** Create the provider fund account and run the Rs 1 penny-drop. The full account number is never persisted by us. */
  createFundAccount(coachId: string, target: PayoutTarget): Promise<FundAccount>;
  /** Create a provider order for `amountPaise` (INR). `receipt` is our payment id. */
  createOrder(amountPaise: number, receipt: string): Promise<GatewayOrder>;
  /** Verify the signature header over the raw body and parse the event. Throws AppError(401) on a bad signature. */
  verifyWebhook(rawBody: Buffer, signature: string | undefined): GatewayEvent;
  /** Signature a sender would put on `rawBody` (mock/dev tooling and tests only). */
  signWebhook(rawBody: Buffer | string): string;
}

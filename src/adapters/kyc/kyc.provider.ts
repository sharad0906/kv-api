export const KYC_PROVIDER = Symbol('KycProvider');
export type KycResult = 'PASSED' | 'FAILED';
export interface KycStart { ref: string; redirectUrl: string; sdkToken: string }
export interface KycEvent { eventId: string; ref: string; status: KycResult }
/** Identity verification (DigiLocker / Aadhaar OTP via a licensed provider). Never returns or stores an Aadhaar number. */
export interface KycProvider {
  start(userId: string): Promise<KycStart>;
  /** Verify the webhook signature over the raw body and parse it. Throws on a bad signature. */
  parseWebhook(rawBody: Buffer, signature: string | undefined): KycEvent;
  /** Signature a sender would put on `rawBody` (used by the mock/dev tooling and tests). */
  sign(rawBody: Buffer | string): string;
}

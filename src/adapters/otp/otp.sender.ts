export const OTP_SENDER = Symbol('OtpSender');
export interface OtpSender {
  /** Deliver an OTP by SMS (DLT template in live mode). Never log the phone or code. */
  send(phoneE164: string, code: string): Promise<void>;
  /** Code to issue for this phone: mock mode is always 123456. */
  generate(): string;
}

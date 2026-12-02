import { Injectable } from '@nestjs/common';
import { OtpSender } from './otp.sender';

/** Deterministic mock: OTP is always 123456; nothing is sent. Messages are kept in memory for tests. */
@Injectable()
export class MockOtpSender implements OtpSender {
  static readonly CODE = '123456';
  readonly outbox: { phone: string; code: string }[] = [];
  generate() { return MockOtpSender.CODE; }
  async send(phoneE164: string, code: string) {
    this.outbox.push({ phone: phoneE164, code });
    if (this.outbox.length > 100) this.outbox.shift();
  }
}

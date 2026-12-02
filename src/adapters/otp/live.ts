import { Injectable } from '@nestjs/common';
import { randomInt } from 'crypto';
import { OtpSender } from './otp.sender';

/** Live SMS sender placeholder: wire the DLT-approved provider here (SMS_API_KEY, SMS_DLT_TEMPLATE_ID). */
@Injectable()
export class LiveOtpSender implements OtpSender {
  generate() { return String(randomInt(0, 1_000_000)).padStart(6, '0'); }
  async send(_phone: string, _code: string): Promise<void> {
    throw new Error('LiveOtpSender not configured: set ADAPTER_MODE=mock or implement the SMS provider');
  }
}

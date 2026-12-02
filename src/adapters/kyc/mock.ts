import { Injectable } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { AppError } from '../../common/problem';
import { KycEvent, KycProvider, KycStart } from './kyc.provider';

/** Mock KYC: start returns a fake redirect; results are pushed via /webhooks/kyc or the dev endpoint. */
@Injectable()
export class MockKycProvider implements KycProvider {
  private get secret() { return process.env.KYC_WEBHOOK_SECRET ?? 'mock-kyc-secret'; }
  async start(userId: string): Promise<KycStart> {
    const ref = `mockkyc_${userId.slice(0, 8)}_${randomBytes(6).toString('hex')}`;
    return { ref, redirectUrl: `https://kyc.mock.khelveer.local/start/${ref}`, sdkToken: `mocktoken_${randomBytes(8).toString('hex')}` };
  }
  sign(rawBody: Buffer | string): string { return createHmac('sha256', this.secret).update(rawBody).digest('hex'); }
  parseWebhook(rawBody: Buffer, signature: string | undefined): KycEvent {
    const expected = Buffer.from(this.sign(rawBody), 'hex');
    const given = Buffer.from(signature ?? '', 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new AppError('UNAUTHORIZED', 'Invalid webhook signature', 401);
    let b: any;
    try { b = JSON.parse(rawBody.toString('utf8')); } catch { throw new AppError('VALIDATION_FAILED', 'Malformed JSON', 400); }
    if (typeof b?.eventId !== 'string' || typeof b?.ref !== 'string' || !['PASSED', 'FAILED'].includes(b?.status)) {
      throw new AppError('VALIDATION_FAILED', 'Unexpected KYC payload', 400);
    }
    return { eventId: b.eventId, ref: b.ref, status: b.status };
  }
}

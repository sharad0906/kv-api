import { Global, Module } from '@nestjs/common';
import { env } from '../common/env';
import { LiveOtpSender } from './otp/live';
import { MockOtpSender } from './otp/mock';
import { OTP_SENDER } from './otp/otp.sender';
import { MockStorage } from './storage/mock';
import { S3Storage } from './storage/s3';
import { STORAGE } from './storage/storage';

/** Adapter selection: ADAPTER_MODE=mock (default) uses deterministic mocks; `live` uses real providers. */
@Global()
@Module({
  providers: [
    MockOtpSender,
    { provide: OTP_SENDER, useFactory: (m: MockOtpSender) => (env.adapterMode === 'live' ? new LiveOtpSender() : m), inject: [MockOtpSender] },
    { provide: STORAGE, useFactory: () => (env.adapterMode === 'live' ? new S3Storage() : new MockStorage()) },
  ],
  exports: [OTP_SENDER, STORAGE, MockOtpSender],
})
export class AdaptersModule {}

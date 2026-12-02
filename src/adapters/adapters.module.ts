import { Global, Module } from '@nestjs/common';
import { env } from '../common/env';
import { LiveOtpSender } from './otp/live';
import { MockOtpSender } from './otp/mock';
import { OTP_SENDER } from './otp/otp.sender';
import { KYC_PROVIDER } from './kyc/kyc.provider';
import { MockKycProvider } from './kyc/mock';
import { MockPaymentGateway } from './payments/mock';
import { PAYMENT_GATEWAY } from './payments/payment-gateway';
import { MockPushSender, MockSmsSender, MockWhatsAppSender } from './mock-senders';
import { PUSH_SENDER } from './push/push.sender';
import { SMS_SENDER } from './sms/sms.sender';
import { WHATSAPP_SENDER } from './whatsapp/whatsapp.sender';
import { MockStorage } from './storage/mock';
import { S3Storage } from './storage/s3';
import { STORAGE } from './storage/storage';

/** Adapter selection: ADAPTER_MODE=mock (default) uses deterministic mocks; `live` uses real providers. */
@Global()
@Module({
  providers: [
    MockOtpSender,
    { provide: OTP_SENDER, useFactory: (m: MockOtpSender) => (env.adapterMode === 'live' ? new LiveOtpSender() : m), inject: [MockOtpSender] },
    // KYC and payment gateway have mock implementations only until a provider is chosen (OQ-2, OQ-3)
    // push / SMS / WhatsApp: mocks until providers are chosen (live mode must wire real senders here)
    MockPushSender, MockSmsSender, MockWhatsAppSender,
    { provide: PUSH_SENDER, useExisting: MockPushSender },
    { provide: SMS_SENDER, useExisting: MockSmsSender },
    { provide: WHATSAPP_SENDER, useExisting: MockWhatsAppSender },
    { provide: KYC_PROVIDER, useClass: MockKycProvider },
    { provide: PAYMENT_GATEWAY, useClass: MockPaymentGateway },
    { provide: STORAGE, useFactory: () => (env.adapterMode === 'live' ? new S3Storage() : new MockStorage()) },
  ],
  exports: [PUSH_SENDER, SMS_SENDER, WHATSAPP_SENDER, MockPushSender, MockSmsSender, MockWhatsAppSender, OTP_SENDER, STORAGE, KYC_PROVIDER, PAYMENT_GATEWAY, MockOtpSender],
})
export class AdaptersModule {}

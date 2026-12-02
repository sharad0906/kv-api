import { Global, Module } from '@nestjs/common';
import { KycService } from './kyc.service';
import { WebhooksController } from './webhooks.controller';

@Global()
@Module({ controllers: [WebhooksController], providers: [KycService], exports: [KycService] })
export class WebhooksModule {}

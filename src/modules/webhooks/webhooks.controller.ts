import { Controller, ForbiddenException, Headers, HttpCode, NotFoundException, Param, Post, Req } from '@nestjs/common';
import { Public } from '../../common/auth';
import { env } from '../../common/env';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { KycService } from './kyc.service';

@Controller()
export class WebhooksController {
  constructor(private readonly kyc: KycService, private readonly prisma: PrismaService) {}

  @Public() @Post('webhooks/kyc') @HttpCode(200)
  kycWebhook(@Req() req: any, @Headers('x-signature') sig?: string) {
    if (!req.rawBody) throw new AppError('VALIDATION_FAILED', 'Missing body', 400);
    return this.kyc.handleWebhook(req.rawBody, sig);
  }

  /** Dev-only: finish a mock KYC without a provider. Disabled in production. */
  @Public() @Post('_dev/kyc/:ref/:result') @HttpCode(200)
  async devKyc(@Param('ref') ref: string, @Param('result') result: string) {
    if (env.isProd || env.adapterMode !== 'mock') throw new NotFoundException();
    if (result !== 'pass' && result !== 'fail') throw new ForbiddenException('result must be pass|fail');
    if (!(await this.prisma.users.findFirst({ where: { kyc_ref: ref } }))) throw new AppError('NOT_FOUND', 'Unknown KYC ref', 404);
    await this.kyc.apply(ref, result === 'pass' ? 'PASSED' : 'FAILED');
    return { ok: true };
  }
}

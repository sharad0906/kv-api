import { Body, Controller, Get, Headers, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, Res } from '@nestjs/common';
import { AuthUser, CurrentUser, Public, Roles } from '../../common/auth';
import { env } from '../../common/env';
import { parsePage } from '../../common/pagination';
import { AppError } from '../../common/problem';
import { PayoutsService } from './payouts.service';

@Controller()
export class PayoutsController {
  constructor(private readonly payouts: PayoutsService) {}

  @Get('admin/payouts') @Roles('PLATFORM_ADMIN') list(@Query() q: Record<string, any>) { return this.payouts.adminList(q, parsePage(q)); }
  @Post('admin/payouts/approve') @Roles('PLATFORM_ADMIN') @HttpCode(202) approve(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.payouts.approve(u, b); }

  @Public() @Post('webhooks/payouts') @HttpCode(200)
  webhook(@Req() req: any, @Headers('x-signature') sig?: string) {
    if (!req.rawBody) throw new AppError('VALIDATION_FAILED', 'Missing body', 400);
    return this.payouts.handleWebhook(req.rawBody, sig);
  }

  /** Signed, short-lived statement link (see statement-link.ts). */
  @Public() @Get('files/statements/:file')
  async statement(@Param('file') file: string, @Query('exp') exp: string, @Query('sig') sig: string, @Res() res: any) {
    const id = file.replace(/\.pdf$/, '');
    const buf = await this.payouts.statementPdf(id, exp, sig);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="payout-${id}.pdf"`, 'Cache-Control': 'private, max-age=0' }).send(buf);
  }

  @Public() @Post('_dev/payouts/:id/:result') @HttpCode(200)
  dev(@Param('id', new ParseUUIDPipe()) id: string, @Param('result') result: string) {
    if (env.isProd || env.adapterMode !== 'mock' || !['settle', 'fail'].includes(result)) throw new NotFoundException();
    return this.payouts.devSettle(id, result === 'settle');
  }
}

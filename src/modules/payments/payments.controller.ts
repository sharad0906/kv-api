import { RateLimit } from '../../common/rate-limit';
import { Body, Controller, Delete, Get, Headers, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, Res } from '@nestjs/common';
import { AuthUser, CurrentUser, Public } from '../../common/auth';
import { env } from '../../common/env';
import { Idempotent } from '../../common/idempotency';
import { AppError } from '../../common/problem';
import { PaymentsService } from './payments.service';

@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @RateLimit(30, 60, 'order') @Post('payments/orders') @Idempotent() @HttpCode(201)
  createOrder(@CurrentUser() u: AuthUser, @Body() b: unknown, @Headers('idempotency-key') key: string) { return this.payments.createOrder(u, b, key); }
  @Get('payments/:paymentId') get(@CurrentUser() u: AuthUser, @Param('paymentId', new ParseUUIDPipe()) id: string) { return this.payments.get(u, id); }
  @Get('me/payments') mine(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.payments.listMine(u, q); }

  @Delete('autopay/mandates/:enrolmentId') @HttpCode(204)
  async cancelMandate(@CurrentUser() u: AuthUser, @Param('enrolmentId', new ParseUUIDPipe()) id: string) { await this.payments.cancelMandate(u, id); }

  @Get('invoices/:invoiceId/pdf')
  async invoice(@CurrentUser() u: AuthUser, @Param('invoiceId', new ParseUUIDPipe()) id: string, @Res() res: any) {
    res.redirect(302, await this.payments.invoiceRedirect(u, id));
  }

  /** Signed, short-lived link target (see invoiceRedirect). */
  @Public() @Get('files/invoices/:file')
  async file(@Param('file') file: string, @Query('exp') exp: string, @Query('sig') sig: string, @Res() res: any) {
    const id = file.replace(/\.pdf$/, '');
    const buf = await this.payments.invoicePdf(id, exp, sig);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="invoice-${id}.pdf"`, 'Cache-Control': 'private, max-age=0' }).send(buf);
  }

  @Public() @Post('webhooks/payments') @HttpCode(200)
  webhook(@Req() req: any, @Headers('x-signature') sig?: string) {
    if (!req.rawBody) throw new AppError('VALIDATION_FAILED', 'Missing body', 400);
    return this.payments.handleWebhook(req.rawBody, sig);
  }

  @Public() @Post('_dev/payments/:paymentId/:result') @HttpCode(200)
  async dev(@Param('paymentId', new ParseUUIDPipe()) id: string, @Param('result') result: string) {
    if (env.isProd || env.adapterMode !== 'mock') throw new NotFoundException();
    if (result !== 'succeed' && result !== 'fail') throw new AppError('VALIDATION_FAILED', 'result must be succeed|fail', 400);
    return this.payments.devFinish(id, result);
  }
}

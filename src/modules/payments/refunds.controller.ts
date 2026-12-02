import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { Idempotent } from '../../common/idempotency';
import { RefundsService } from './refunds.service';

@Controller()
export class RefundsController {
  constructor(private readonly refunds: RefundsService) {}
  @Get('enrolments/:enrolmentId/refund-quote') quote(@CurrentUser() u: AuthUser, @Param('enrolmentId', new ParseUUIDPipe()) id: string) { return this.refunds.quote(u, id); }
  @Post('refunds') @Idempotent() @HttpCode(201) request(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.refunds.request(u, b); }

  @Get('admin/refunds') @Roles('PLATFORM_ADMIN') adminList(@Query() q: Record<string, any>) { return this.refunds.adminList(q); }
  @Post('admin/refunds/:refundId/decision') @Roles('PLATFORM_ADMIN') @HttpCode(200)
  adminDecide(@CurrentUser() u: AuthUser, @Param('refundId', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.refunds.adminDecision(u, id, b); }

  @Get('coach/refunds') @Roles('COACH') coachList(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.refunds.coachList(u, q); }
  @Post('coach/refunds/:refundId/decision') @Roles('COACH') @HttpCode(200)
  coachDecide(@CurrentUser() u: AuthUser, @Param('refundId', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.refunds.coachDecision(u, id, b); }
}

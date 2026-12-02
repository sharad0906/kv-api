import { RateLimit } from '../../common/rate-limit';
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { Idempotent } from '../../common/idempotency';
import { EnrolmentsService } from './enrolments.service';

@Controller('enrolments')
export class EnrolmentsController {
  constructor(private readonly enrolments: EnrolmentsService) {}
  @Get() list(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.enrolments.list(u, q); }
  @RateLimit(30, 60, 'enrolment') @Post() @Idempotent() @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.enrolments.create(u, b); }
  @Get(':id') get(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { return this.enrolments.get(u, id); }
  @Post(':id/cancel') @HttpCode(200) cancel(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { return this.enrolments.cancel(u, id); }
}

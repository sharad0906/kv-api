import { RateLimit } from '../../common/rate-limit';
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { Idempotent } from '../../common/idempotency';
import { BookingsService } from './bookings.service';

@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}
  @RateLimit(30, 60, 'booking') @Post() @Idempotent() @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.bookings.create(u, b); }
  @Get(':id') get(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { return this.bookings.get(u, id); }
  @Post(':id/cancel') @HttpCode(200) cancel(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.bookings.cancel(u, id, b); }
}

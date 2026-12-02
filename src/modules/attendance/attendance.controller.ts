import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { Idempotent } from '../../common/idempotency';
import { AttendanceService } from './attendance.service';

@Controller('sessions')
export class AttendanceController {
  constructor(private readonly attendance: AttendanceService) {}
  // literal route before the :sessionId ones
  @Post('checkin') @Idempotent() @HttpCode(200) checkin(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.attendance.checkin(u, b); }
  @Get(':sessionId/roster') @Roles('COACH', 'PLATFORM_ADMIN') roster(@CurrentUser() u: AuthUser, @Param('sessionId', new ParseUUIDPipe()) id: string) { return this.attendance.roster(u, id); }
  @Put(':sessionId/attendance') @Idempotent() @Roles('COACH', 'PLATFORM_ADMIN') @HttpCode(200)
  mark(@CurrentUser() u: AuthUser, @Param('sessionId', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.attendance.mark(u, id, b); }
  @Get(':sessionId/qr') @Roles('COACH') qr(@CurrentUser() u: AuthUser, @Param('sessionId', new ParseUUIDPipe()) id: string) { return this.attendance.qr(u, id); }
  @Post(':sessionId/cancel') @Roles('COACH') @HttpCode(200) cancel(@CurrentUser() u: AuthUser, @Param('sessionId', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.attendance.cancel(u, id, b); }
}

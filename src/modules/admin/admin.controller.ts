import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { AdminService } from './admin.service';

@Controller('admin')
@Roles('PLATFORM_ADMIN')
export class AdminController {
  constructor(private readonly admin: AdminService) {}
  @Get('verifications') list(@Query() q: Record<string, any>) { return this.admin.listVerifications(q); }
  @Post('verifications/:coachId/:sportCode/decision') @HttpCode(200)
  decide(@CurrentUser() u: AuthUser, @Param('coachId', new ParseUUIDPipe()) coachId: string, @Param('sportCode') sportCode: string, @Body() b: unknown) {
    return this.admin.decide(u, coachId, sportCode, b);
  }
}

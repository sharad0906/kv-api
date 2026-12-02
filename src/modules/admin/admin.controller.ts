import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { AdminConfigService } from './admin-config.service';
import { AdminUsersService } from './admin-users.service';
import { AdminService } from './admin.service';

@Controller('admin')
@Roles('PLATFORM_ADMIN')
export class AdminController {
  constructor(private readonly admin: AdminService, private readonly config: AdminConfigService, private readonly users: AdminUsersService) {}

  @Get('users') searchUsers(@Query('q') q?: string) { return this.users.search(q); }
  @Post('users/:userId/suspend') @HttpCode(204) async suspend(@CurrentUser() u: AuthUser, @Param('userId', new ParseUUIDPipe()) id: string, @Body() b: unknown) { await this.users.suspend(u, id, b); }
  @Get('sport-requests') sportRequests() { return this.users.sportRequests(); }
  @Get('verifications') list(@Query() q: Record<string, any>) { return this.admin.listVerifications(q); }
  @Post('verifications/:coachId/:sportCode/decision') @HttpCode(200)
  decide(@CurrentUser() u: AuthUser, @Param('coachId', new ParseUUIDPipe()) coachId: string, @Param('sportCode') sportCode: string, @Body() b: unknown) {
    return this.admin.decide(u, coachId, sportCode, b);
  }
  @Get('config') listConfig() { return this.config.listConfig(); }
  @Put('config/:key') @HttpCode(204)
  async putConfig(@CurrentUser() u: AuthUser, @Param('key') key: string, @Body() b: unknown) { await this.config.putConfig(u, key, b); }
  @Put('sports/:sportCode') @HttpCode(200)
  putSport(@CurrentUser() u: AuthUser, @Param('sportCode') code: string, @Body() b: unknown) { return this.config.putSport(u, code, b); }
  @Put('sports/:sportCode/cities/:cityId') @HttpCode(204)
  async putSportCity(@CurrentUser() u: AuthUser, @Param('sportCode') code: string, @Param('cityId', new ParseUUIDPipe()) cityId: string, @Body() b: unknown) { await this.config.putSportCity(u, code, cityId, b); }
}

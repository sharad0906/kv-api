import { Body, Controller, Delete, Get, Headers, HttpCode, Ip, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { MeService } from '../me/me.service';
import { TeensService } from './teens.service';

@Controller()
export class TeensController {
  constructor(private readonly teens: TeensService, private readonly me: MeService) {}

  @Post('me/age-check') @HttpCode(200) async ageCheck(@CurrentUser() u: AuthUser, @Body() b: unknown) { await this.teens.ageCheck(u, b); return this.me.get(u.id); }
  @Post('me/teen/parent-invite') @HttpCode(201) parentInvite(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.teens.parentInvite(u, b); }
  @Post('me/teen/claim-login') @HttpCode(200) claim(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.teens.claimLogin(u, b); }
  @Get('me/teens') list(@CurrentUser() u: AuthUser) { return this.teens.listTeens(u); }
  @Get('parents/invites/:token') invite(@CurrentUser() u: AuthUser, @Param('token') t: string) { return this.teens.getInvite(u, t); }
  @Post('parents/invites/:token/approve') @HttpCode(200)
  approve(@CurrentUser() u: AuthUser, @Param('token') t: string, @Body() b: unknown, @Ip() ip: string, @Headers('x-device-id') dev?: string) { return this.teens.approve(u, t, b, ip, dev); }
  @Delete('parents/links/:teenUserId') @HttpCode(204) async revoke(@CurrentUser() u: AuthUser, @Param('teenUserId', new ParseUUIDPipe()) id: string) { await this.teens.revoke(u, id); }
  @Post('players/:id/give-login') @HttpCode(201) give(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.teens.giveLogin(u, id, b); }
}

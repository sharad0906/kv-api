import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { KycService } from '../webhooks/kyc.service';
import { MeService } from './me.service';

@Controller('me')
export class MeController {
  constructor(private readonly me: MeService, private readonly kyc: KycService) {}

  @Get() get(@CurrentUser() u: AuthUser) { return this.me.get(u.id); }
  @Patch() patch(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.me.patch(u, b); }
  @Delete() @HttpCode(202) async del(@CurrentUser() u: AuthUser) { await this.me.requestDeletion(u.id); return { status: 'SCHEDULED' }; }
  @Post('roles') @HttpCode(201) roles(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.me.addRole(u, b); }
  @Delete('sports/:sportCode') @HttpCode(204) async removeSport(@CurrentUser() u: AuthUser, @Param('sportCode') code: string) { await this.me.removeSport(u.id, code); }
  @Put('sports') @HttpCode(204) async sports(@CurrentUser() u: AuthUser, @Body() b: unknown) { await this.me.setSports(u.id, b); }
  @Post('kyc') @HttpCode(201) startKyc(@CurrentUser() u: AuthUser) { return this.kyc.start(u.id); }
  @Post('devices') @HttpCode(204) async devices(@CurrentUser() u: AuthUser, @Body() b: unknown) { await this.me.registerDevice(u.id, b); }
}

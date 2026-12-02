import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { CoachService } from './coach.service';

@Controller('coach')
export class CoachController {
  constructor(private readonly coach: CoachService) {}

  // POST creates the profile and adds the COACH role, so it is open to any signed-in user
  @Post('profile') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.coach.createProfile(u, b); }
  @Get('profile') @Roles('COACH') get(@CurrentUser() u: AuthUser) { return this.coach.getProfile(u); }
  @Patch('profile') @Roles('COACH') patch(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.coach.updateProfile(u, b); }

  @Put('sports/:sportCode') @Roles('COACH') putSport(@CurrentUser() u: AuthUser, @Param('sportCode') code: string, @Body() b: unknown) { return this.coach.putSport(u, code, b); }
  @Delete('sports/:sportCode') @Roles('COACH') @HttpCode(204) async delSport(@CurrentUser() u: AuthUser, @Param('sportCode') code: string) { await this.coach.deleteSport(u, code); }
  @Post('sports/:sportCode/submit') @Roles('COACH') @HttpCode(200) submit(@CurrentUser() u: AuthUser, @Param('sportCode') code: string) { return this.coach.submit(u, code); }

  @Post('credentials') @Roles('COACH') @HttpCode(201) addCred(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.coach.addCredential(u, b); }
  @Delete('credentials/:id') @Roles('COACH') @HttpCode(204) async delCred(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { await this.coach.deleteCredential(u, id); }

  @Put('payout-account') @Roles('COACH') @HttpCode(202) payout(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.coach.putPayoutAccount(u, b); }
}

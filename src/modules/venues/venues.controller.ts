import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { VenuesService } from './venues.service';

@Controller()
export class VenuesController {
  constructor(private readonly venues: VenuesService) {}
  @Post('venues') @Roles('COACH', 'ACADEMY_ADMIN') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.venues.create(u, b); }
  @Get('venues/:id') getOne(@Param('id', new ParseUUIDPipe()) id: string) { return this.venues.get(id); }
  @Patch('venues/:id') @Roles('COACH', 'ACADEMY_ADMIN') patch(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.venues.update(u, id, b); }
  @Get('coach/venues') @Roles('COACH') mine(@CurrentUser() u: AuthUser) { return this.venues.listForCoach(u); }
}

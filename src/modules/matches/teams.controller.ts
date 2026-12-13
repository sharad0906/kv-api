import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { TeamsService } from './teams.service';

const uuid = () => new ParseUUIDPipe();

@Controller()
export class TeamsController {
  constructor(private readonly teams: TeamsService) {}
  @Post('teams') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.teams.create(u, b); }
  @Get('teams') list(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.teams.list(u, q); }
  @Get('teams/:id') get(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.teams.get(u, id); }
  @Patch('teams/:id') patch(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.teams.patch(u, id, b); }
  @Delete('teams/:id') @HttpCode(204) async remove(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { await this.teams.remove(u, id); }
  @Post('teams/:id/members') @HttpCode(201) addMember(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.teams.addMember(u, id, b); }
  @Delete('teams/:id/members/:memberId') removeMember(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Param('memberId', uuid()) mid: string) { return this.teams.removeMember(u, id, mid); }
}

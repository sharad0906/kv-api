import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { parsePage } from '../../common/pagination';
import { AcademiesService } from './academies.service';

const uuid = () => new ParseUUIDPipe();

@Controller()
export class AcademiesController {
  constructor(private readonly svc: AcademiesService) {}

  @Post('academies') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.svc.create(u, b); }
  @Get('academies/mine') mine(@CurrentUser() u: AuthUser) { return this.svc.mine(u); }
  @Get('academies/:id') get(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.svc.get(u, id); }
  @Patch('academies/:id') patch(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.patch(u, id, b); }
  @Post('academies/:id/invites') @HttpCode(201) invite(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.invite(u, id, b); }
  @Delete('academies/:id/coaches/:coachId') @HttpCode(204) async remove(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Param('coachId', uuid()) coachId: string) { await this.svc.removeCoach(u, id, coachId); }
  @Get('academies/:id/venues') venues(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.svc.listVenues(u, id); }
  @Get('academies/:id/batches') batches(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.svc.listBatches(u, id, parsePage(q)); }
  @Get('academies/:id/students') students(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query() q: Record<string, any>) { return this.svc.listStudents(u, id, parsePage(q)); }
  @Get('academies/:id/invites') pending(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { return this.svc.listPendingInvites(u, id); }
  @Get('academies/:id/earnings') earnings(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string, @Query('month') month?: string) { return this.svc.earnings(u, id, month); }

  @Get('coach/academy-invites') invites(@CurrentUser() u: AuthUser) { return this.svc.myInvites(u); }
  @Post('coach/academy-invites/:id/accept') @HttpCode(204) async accept(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { await this.svc.decide(u, id, true); }
  @Post('coach/academy-invites/:id/decline') @HttpCode(204) async decline(@CurrentUser() u: AuthUser, @Param('id', uuid()) id: string) { await this.svc.decide(u, id, false); }
}

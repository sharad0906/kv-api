import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { Idempotent } from '../../common/idempotency';
import { parsePage } from '../../common/pagination';
import { AssessmentsService } from './assessments.service';
import { PlayerSummaryService } from './summary.service';

@Controller()
export class AssessmentsController {
  constructor(private readonly svc: AssessmentsService, private readonly summary: PlayerSummaryService) {}

  @Post('assessments') @Idempotent() @Roles('COACH') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.svc.create(u, b); }
  @Get('players/:id/assessments') list(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Query() q: Record<string, any>) { return this.svc.list(u, id, q.sportCode, parsePage(q)); }
  @Get('players/:id/sports/:sportCode') get(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Param('sportCode') sportCode: string) { return this.summary.get(u, id, sportCode); }
}

import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { BatchesService } from './batches.service';

@Controller()
export class BatchesController {
  constructor(private readonly batches: BatchesService) {}
  @Post('batches') @Roles('COACH') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.batches.create(u, b); }
  @Get('batches/:id') get(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) { return this.batches.get(u, id); }
  @Patch('batches/:id') @Roles('COACH') patch(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.batches.update(u, id, b); }
  @Post('batches/:id/status') @Roles('COACH') @HttpCode(200) status(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.batches.setStatus(u, id, b); }
  @Get('batches/:id/sessions') sessions(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Query() q: Record<string, any>) { return this.batches.listSessions(u, id, q); }
  @Get('coach/batches') @Roles('COACH') mine(@CurrentUser() u: AuthUser, @Query('status') status?: string) { return this.batches.listForCoach(u, status); }
}

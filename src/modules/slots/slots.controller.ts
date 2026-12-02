import { Body, Controller, Delete, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { Idempotent } from '../../common/idempotency';
import { SlotsService } from './slots.service';

@Controller()
@Roles('COACH')
export class SlotsController {
  constructor(private readonly slots: SlotsService) {}
  @Post('slots') @HttpCode(201) create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.slots.create(u, b); }
  @Delete('slots/:id') @HttpCode(204)
  async remove(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Query('allInSeries') all?: string) {
    await this.slots.remove(u, id, all === 'true' || all === '1');
  }
  @Post('coach/time-off') @Idempotent() @HttpCode(201) timeOff(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.slots.timeOff(u, b); }
}

import { Controller, Get, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { ScheduleService } from './schedule.service';

@Controller('coach/schedule')
@Roles('COACH')
export class ScheduleController {
  constructor(private readonly schedule: ScheduleService) {}
  @Get() get(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.schedule.get(u, q); }
}

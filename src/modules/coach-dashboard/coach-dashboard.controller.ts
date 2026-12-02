import { Controller, Get, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Roles } from '../../common/auth';
import { parsePage } from '../../common/pagination';
import { CoachDashboardService } from './coach-dashboard.service';

@Controller('coach')
@Roles('COACH')
export class CoachDashboardController {
  constructor(private readonly svc: CoachDashboardService) {}

  @Get('dashboard') dashboard(@CurrentUser() u: AuthUser, @Query('sportCode') sportCode?: string) { return this.svc.dashboard(u, sportCode); }
  @Get('students') students(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.svc.students(u, q, parsePage(q)); }
  @Get('assessments-due') due(@CurrentUser() u: AuthUser) { return this.svc.assessmentsDue(u); }
  @Get('earnings') earnings(@CurrentUser() u: AuthUser, @Query('month') month?: string) { return this.svc.earnings(u, month); }
  @Get('payouts') payouts(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.svc.payouts(u, parsePage(q)); }
}

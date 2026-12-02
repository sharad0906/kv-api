import { Controller, Get, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/auth';
import { parsePage } from '../../common/pagination';
import { LeaderboardsService } from './leaderboards.service';

@Controller('leaderboards')
export class LeaderboardsController {
  constructor(private readonly svc: LeaderboardsService) {}
  @Get() get(@CurrentUser() u: AuthUser, @Query() q: Record<string, any>) { return this.svc.get(u, q, parsePage(q)); }
}

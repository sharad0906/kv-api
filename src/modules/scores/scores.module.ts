import { Module } from '@nestjs/common';
import { CoachScoresService } from './coach-scores.service';
import { LeaderboardsController } from './leaderboards.controller';
import { LeaderboardsService } from './leaderboards.service';

@Module({ controllers: [LeaderboardsController], providers: [CoachScoresService, LeaderboardsService], exports: [CoachScoresService, LeaderboardsService] })
export class ScoresModule {}

import { Module } from '@nestjs/common';
import { ScoresModule } from '../scores/scores.module';
import { MatchViewService } from './match-view.service';
import { MatchesController } from './matches.controller';
import { MatchesService } from './matches.service';
import { PlayerStatsService } from './player-stats.service';
import { RalliesService } from './rallies.service';
import { SettleService } from './settle.service';

@Module({
  imports: [ScoresModule], controllers: [MatchesController],
  providers: [MatchViewService, MatchesService, RalliesService, SettleService, PlayerStatsService], exports: [MatchViewService, SettleService],
})
export class MatchesModule {}

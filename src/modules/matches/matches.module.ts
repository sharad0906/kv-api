import { Module } from '@nestjs/common';
import { ScoresModule } from '../scores/scores.module';
import { CompetitionsController } from './competitions.controller';
import { CompetitionsService } from './competitions.service';
import { ScorerService } from './scorer.service';
import { SessionsService } from './sessions.service';
import { SelectorService } from './selector.service';
import { MatchViewService } from './match-view.service';
import { MatchesController } from './matches.controller';
import { MatchesService } from './matches.service';
import { PlayerStatsService } from './player-stats.service';
import { RalliesService } from './rallies.service';
import { VolleyballService } from './volleyball.service';
import { TeamsController } from './teams.controller';
import { TeamsService } from './teams.service';
import { VbScoringService } from './vb-scoring.service';
import { SettleService } from './settle.service';

@Module({
  imports: [ScoresModule], controllers: [MatchesController, CompetitionsController, TeamsController],
  providers: [ScorerService, SessionsService, CompetitionsService, SelectorService, MatchViewService, MatchesService, VolleyballService, TeamsService, RalliesService, VbScoringService, SettleService, PlayerStatsService], exports: [MatchViewService, SettleService, TeamsService],
})
export class MatchesModule {}

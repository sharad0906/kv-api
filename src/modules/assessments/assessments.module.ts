import { Module } from '@nestjs/common';
import { AssessmentsController } from './assessments.controller';
import { AssessmentsService } from './assessments.service';
import { BadgesService } from './badges.service';
import { RatingsService } from './ratings.service';
import { PlayerSummaryService } from './summary.service';

@Module({
  controllers: [AssessmentsController],
  providers: [AssessmentsService, BadgesService, RatingsService, PlayerSummaryService],
  exports: [AssessmentsService, BadgesService, RatingsService, PlayerSummaryService],
})
export class AssessmentsModule {}

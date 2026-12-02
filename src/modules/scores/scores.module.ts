import { Module } from '@nestjs/common';
import { CoachScoresService } from './coach-scores.service';

@Module({ providers: [CoachScoresService], exports: [CoachScoresService] })
export class ScoresModule {}

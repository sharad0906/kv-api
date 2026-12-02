import { Module } from '@nestjs/common';
import { AssessmentsModule } from '../assessments/assessments.module';
import { CoachDashboardController } from './coach-dashboard.controller';
import { CoachDashboardService } from './coach-dashboard.service';

@Module({ imports: [AssessmentsModule], controllers: [CoachDashboardController], providers: [CoachDashboardService] })
export class CoachDashboardModule {}

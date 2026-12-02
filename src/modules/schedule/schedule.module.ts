import { Module } from '@nestjs/common';
import { CoachModule } from '../coach/coach.module';
import { ScheduleController } from './schedule.controller';
import { ScheduleService } from './schedule.service';

@Module({ imports: [CoachModule], controllers: [ScheduleController], providers: [ScheduleService] })
export class ScheduleModule {}

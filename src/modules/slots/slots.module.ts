import { Module } from '@nestjs/common';
import { BatchesModule } from '../batches/batches.module';
import { CoachModule } from '../coach/coach.module';
import { SlotsController } from './slots.controller';
import { SlotsService } from './slots.service';

@Module({ imports: [CoachModule, BatchesModule], controllers: [SlotsController], providers: [SlotsService] })
export class SlotsModule {}

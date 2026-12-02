import { Module } from '@nestjs/common';
import { CoachModule } from '../coach/coach.module';
import { VenuesModule } from '../venues/venues.module';
import { BatchesController } from './batches.controller';
import { BatchesService } from './batches.service';
import { SessionsService } from './sessions.service';

@Module({
  imports: [CoachModule, VenuesModule],
  controllers: [BatchesController],
  providers: [BatchesService, SessionsService],
  exports: [BatchesService, SessionsService],
})
export class BatchesModule {}

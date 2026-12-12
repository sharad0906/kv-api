import { Module } from '@nestjs/common';
import { BatchesModule } from '../batches/batches.module';
import { VenuesModule } from '../venues/venues.module';
import { AcademiesController } from './academies.controller';
import { AcademiesService } from './academies.service';

@Module({ imports: [VenuesModule, BatchesModule], controllers: [AcademiesController], providers: [AcademiesService], exports: [AcademiesService] })
export class AcademiesModule {}

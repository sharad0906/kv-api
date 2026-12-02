import { Module } from '@nestjs/common';
import { BatchesModule } from '../batches/batches.module';
import { EnrolmentsController } from './enrolments.controller';
import { EnrolmentsService } from './enrolments.service';

@Module({ imports: [BatchesModule], controllers: [EnrolmentsController], providers: [EnrolmentsService], exports: [EnrolmentsService] })
export class EnrolmentsModule {}

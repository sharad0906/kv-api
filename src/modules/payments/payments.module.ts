import { Module } from '@nestjs/common';
import { BookingsModule } from '../bookings/bookings.module';
import { EnrolmentsModule } from '../enrolments/enrolments.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';

@Module({ imports: [BookingsModule, EnrolmentsModule], controllers: [PaymentsController], providers: [PaymentsService], exports: [PaymentsService] })
export class PaymentsModule {}

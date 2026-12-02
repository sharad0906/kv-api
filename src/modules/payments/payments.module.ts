import { Module } from '@nestjs/common';
import { BookingsModule } from '../bookings/bookings.module';
import { EnrolmentsModule } from '../enrolments/enrolments.module';
import { BatchesModule } from '../batches/batches.module';
import { PayoutsController } from './payouts.controller';
import { PayoutsService } from './payouts.service';
import { RefundsController } from './refunds.controller';
import { RefundsService } from './refunds.service';
import { RenewalsService } from './renewals.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';

@Module({ imports: [BookingsModule, EnrolmentsModule, BatchesModule], controllers: [PaymentsController, RefundsController, PayoutsController], providers: [PaymentsService, RefundsService, RenewalsService, PayoutsService], exports: [PaymentsService, RefundsService, PayoutsService] })
export class PaymentsModule {}

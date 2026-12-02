import { Module } from '@nestjs/common';
import { BatchesModule } from '../batches/batches.module';
import { BookingsModule } from '../bookings/bookings.module';
import { AttendanceController } from './attendance.controller';
import { AttendanceService } from './attendance.service';

@Module({ imports: [BatchesModule, BookingsModule], controllers: [AttendanceController], providers: [AttendanceService], exports: [AttendanceService] })
export class AttendanceModule {}

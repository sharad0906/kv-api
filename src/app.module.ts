import { Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AdaptersModule } from './adapters/adapters.module';
import { AppConfig } from './common/app-config.service';
import { AuthGuard, RolesGuard } from './common/auth';
import { RateLimitGuard } from './common/rate-limit';
import { Clock } from './common/clock';
import { IdempotencyInterceptor } from './common/idempotency';
import { ProblemFilter } from './common/problem';
import { PrismaService } from './common/prisma.service';
import { RedisService } from './common/redis.service';
import { QueueService } from './jobs/queues';
import { AdminModule } from './modules/admin/admin.module';
import { CoachModule } from './modules/coach/coach.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { VenuesModule } from './modules/venues/venues.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { BatchesModule } from './modules/batches/batches.module';
import { ScheduleModule } from './modules/schedule/schedule.module';
import { SlotsModule } from './modules/slots/slots.module';
import { PlayersModule } from './modules/players/players.module';
import { EnrolmentsModule } from './modules/enrolments/enrolments.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { StudentModule } from './modules/student/student.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { AssessmentsModule } from './modules/assessments/assessments.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { CoachDashboardModule } from './modules/coach-dashboard/coach-dashboard.module';
import { ScoresModule } from './modules/scores/scores.module';
import { DpdpModule } from './modules/dpdp/dpdp.module';
import { AcademiesModule } from './modules/academies/academies.module';
import { MatchesModule } from './modules/matches/matches.module';
import { ChatModule } from './modules/chat/chat.module';
import { BookingsModule } from './modules/bookings/bookings.module';
import { SearchModule } from './modules/search/search.module';
import { AuthModule } from './modules/auth/auth.module';
import { DocsController } from './modules/docs/docs.controller';
import { HealthController } from './modules/health/health.controller';
import { MeModule } from './modules/me/me.module';
import { TeensModule } from './modules/teens/teens.module';
import { ReferenceModule } from './modules/reference/reference.module';

@Global()
@Module({
  providers: [PrismaService, RedisService, Clock, AppConfig, QueueService],
  exports: [PrismaService, RedisService, Clock, AppConfig, QueueService],
})
class CoreModule {}

@Module({
  imports: [CoreModule, AdaptersModule, NotificationsModule, WebhooksModule, AuthModule, PlayersModule, MeModule, TeensModule, ReferenceModule, CoachModule, VenuesModule, AdminModule, BatchesModule, SlotsModule, ScheduleModule, BookingsModule, SearchModule, EnrolmentsModule, PaymentsModule, StudentModule, AttendanceModule, ChatModule, AssessmentsModule, ReviewsModule, CoachDashboardModule, ScoresModule, DpdpModule, AcademiesModule, MatchesModule],
  controllers: [HealthController, DocsController],
  providers: [
    { provide: APP_FILTER, useClass: ProblemFilter },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
})
export class AppModule {}

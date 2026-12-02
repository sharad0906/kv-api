import { Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AdaptersModule } from './adapters/adapters.module';
import { AppConfig } from './common/app-config.service';
import { AuthGuard, RolesGuard } from './common/auth';
import { Clock } from './common/clock';
import { IdempotencyInterceptor } from './common/idempotency';
import { ProblemFilter } from './common/problem';
import { PrismaService } from './common/prisma.service';
import { RedisService } from './common/redis.service';
import { QueueService } from './jobs/queues';
import { AuthModule } from './modules/auth/auth.module';
import { DocsController } from './modules/docs/docs.controller';
import { HealthController } from './modules/health/health.controller';
import { MeModule } from './modules/me/me.module';
import { ReferenceModule } from './modules/reference/reference.module';

@Global()
@Module({
  providers: [PrismaService, RedisService, Clock, AppConfig, QueueService],
  exports: [PrismaService, RedisService, Clock, AppConfig, QueueService],
})
class CoreModule {}

@Module({
  imports: [CoreModule, AdaptersModule, AuthModule, MeModule, ReferenceModule],
  controllers: [HealthController, DocsController],
  providers: [
    { provide: APP_FILTER, useClass: ProblemFilter },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
})
export class AppModule {}

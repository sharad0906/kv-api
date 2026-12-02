import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Job, Worker } from 'bullmq';
import { AppModule } from './app.module';
import { env } from './common/env';
import { QueueService, redisConnection, SYSTEM_QUEUE } from './jobs/queues';
import { NOTIFICATIONS_QUEUE, NotificationsService } from './modules/notifications/notifications.service';
import { SCHEDULED_JOBS, SCHEDULED_QUEUE, TZ } from './jobs/registry';

/** Worker process: BullMQ processors. Job handlers register here as milestones land (see AGENTS-BE §6). */
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const worker = new Worker(
    SYSTEM_QUEUE,
    async (job: Job) => (job.name === 'ping' ? { pong: true } : undefined),
    { connection: redisConnection(), prefix: `${env.redisPrefix}bull` },
  );
  const scheduled = new Worker(
    SCHEDULED_QUEUE,
    async (job: Job) => {
      const def = SCHEDULED_JOBS.find((j) => j.name === job.name);
      if (!def) throw new Error(`Unknown job ${job.name}`);
      return def.run(app);
    },
    { connection: redisConnection(), prefix: `${env.redisPrefix}bull` },
  );
  const notifier = new Worker(
    NOTIFICATIONS_QUEUE,
    async (job: Job) => app.get(NotificationsService).deliver(job.data),
    { connection: redisConnection(), prefix: `${env.redisPrefix}bull` },
  );
  const q = app.get(QueueService).queue(SCHEDULED_QUEUE);
  for (const j of SCHEDULED_JOBS) await q.upsertJobScheduler(j.name, { pattern: j.cron, tz: TZ }, { name: j.name });
  console.log(`kv-worker started (${SCHEDULED_JOBS.length} scheduled jobs)`);
  const stop = async () => { await Promise.all([worker.close(), scheduled.close(), notifier.close()]); await app.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
main();

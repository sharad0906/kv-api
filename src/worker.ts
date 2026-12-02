import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Job, Worker } from 'bullmq';
import { AppModule } from './app.module';
import { env } from './common/env';
import { redisConnection, SYSTEM_QUEUE } from './jobs/queues';

/** Worker process: BullMQ processors. Job handlers register here as milestones land (see AGENTS-BE §6). */
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const worker = new Worker(
    SYSTEM_QUEUE,
    async (job: Job) => (job.name === 'ping' ? { pong: true } : undefined),
    { connection: redisConnection(), prefix: `${env.redisPrefix}bull` },
  );
  console.log('kv-worker started');
  const stop = async () => { await worker.close(); await app.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
main();

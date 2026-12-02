import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { env } from '../common/env';

export const SYSTEM_QUEUE = 'system';

export function redisConnection() {
  const u = new URL(env.redisUrl);
  return {
    host: u.hostname, port: Number(u.port || 6379), password: u.password ? decodeURIComponent(u.password) : undefined,
    username: u.username || undefined, maxRetriesPerRequest: null as null, keyPrefix: undefined,
  };
}

/** Producer side of BullMQ. Job processors live in the worker process (src/worker.ts). */
@Injectable()
export class QueueService implements OnModuleDestroy {
  private queues = new Map<string, Queue>();
  queue(name: string): Queue {
    let q = this.queues.get(name);
    if (!q) { q = new Queue(name, { connection: redisConnection(), prefix: `${env.redisPrefix}bull` }); this.queues.set(name, q); }
    return q;
  }
  async onModuleDestroy() { await Promise.all([...this.queues.values()].map((q) => q.close())); }
}

import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { env } from './env';
import { AppError } from './problem';

@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client = new Redis(env.redisUrl, { keyPrefix: env.redisPrefix, maxRetriesPerRequest: 2, lazyConnect: false });

  /** Fixed-window counter. Throws RATE_LIMITED when the count exceeds `limit` inside `windowSec`. */
  async hit(key: string, limit: number, windowSec: number, detail = 'Too many requests'): Promise<number> {
    const n = await this.client.incr(key);
    if (n === 1) await this.client.expire(key, windowSec);
    if (n > limit) {
      const ttl = await this.client.ttl(key);
      throw new AppError('RATE_LIMITED', `${detail}. Try again in ${Math.max(ttl, 1)}s`, 429);
    }
    return n;
  }
  async onModuleDestroy() { await this.client.quit().catch(() => undefined); }
}

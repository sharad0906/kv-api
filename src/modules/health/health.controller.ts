import { Controller, Get } from '@nestjs/common';
import { Public } from '../../common/auth';
import { PrismaService } from '../../common/prisma.service';
import { RedisService } from '../../common/redis.service';

@Controller('healthz')
export class HealthController {
  constructor(private readonly prisma: PrismaService, private readonly redis: RedisService) {}
  @Public() @Get()
  async health() {
    const [db, cache] = await Promise.all([
      this.prisma.$queryRaw`SELECT 1`.then(() => 'up').catch(() => 'down'),
      this.redis.client.ping().then(() => 'up').catch(() => 'down'),
    ]);
    return { status: db === 'up' && cache === 'up' ? 'ok' : 'degraded', db, redis: cache };
  }
}

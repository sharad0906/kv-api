import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { env } from './env';
import { RedisService } from './redis.service';

export interface RateRule { limit: number; windowSec: number; name?: string }
export const RATE_KEY = 'rateLimit';
/** Tighter per-route limit (per user, or per IP when anonymous). The global default still applies on top. */
export const RateLimit = (limit: number, windowSec: number, name?: string) => SetMetadata(RATE_KEY, { limit, windowSec, name } satisfies RateRule);

/** Generous global ceiling per caller; abusive clients get 429 RATE_LIMITED with the seconds to wait. */
export const DEFAULT_RULE: RateRule = { limit: 600, windowSec: 60 };
const ANON_LIMIT = 6000;

const off = () => process.env.RATE_LIMIT_DISABLED === 'true' && env.adapterMode === 'mock' && !env.isProd;

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly redis: RedisService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (off()) return true;
    const req = ctx.switchToHttp().getRequest();
    const who = req.user?.id ? `u:${req.user.id}` : `ip:${req.ip}`;
    const rule = this.reflector.getAllAndOverride<RateRule | undefined>(RATE_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (rule) await this.redis.hit(`rl:r:${rule.name ?? `${req.method}:${ctx.getClass().name}.${ctx.getHandler().name}`}:${who}`, rule.limit, rule.windowSec, 'Too many requests for this action');
    // anonymous callers share an IP (NAT, test rigs): a much higher ceiling; auth endpoints carry their own OTP limits
    await this.redis.hit(`rl:g:${who}`, req.user?.id ? DEFAULT_RULE.limit : ANON_LIMIT, DEFAULT_RULE.windowSec);
    return true;
  }
}

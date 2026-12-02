import { CallHandler, ExecutionContext, Injectable, NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'crypto';
import { Observable, from, mergeMap, catchError, throwError, of } from 'rxjs';
import { Clock } from './clock';
import { AppError } from './problem';
import { PrismaService } from './prisma.service';

export const IDEMPOTENT = 'idempotent';
/** Mark a POST that creates money movements, bookings, attendance or assessments. Header `Idempotency-Key` is then required. */
export const Idempotent = () => SetMetadata(IDEMPOTENT, true);

const TTL_MS = 24 * 3600 * 1000;

function stableStringify(v: any): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/**
 * Same key + same request -> replay stored response. Same key + different request -> 409 CONFLICT.
 * Key scope is per user (stored as `<userId>:<key>`). Failed handlers release the key so the client can retry.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector, private readonly prisma: PrismaService, private readonly clock: Clock) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<any> {
    if (!this.reflector.getAllAndOverride<boolean>(IDEMPOTENT, [ctx.getHandler(), ctx.getClass()])) return next.handle();
    const req = ctx.switchToHttp().getRequest();
    const res = ctx.switchToHttp().getResponse();
    const raw = req.headers['idempotency-key'];
    if (typeof raw !== 'string' || raw.length < 8 || raw.length > 64) {
      throw new AppError('VALIDATION_FAILED', 'Idempotency-Key header (8-64 chars) is required', 400, [{ field: 'Idempotency-Key', message: 'required' }]);
    }
    const userId: string | undefined = req.user?.id;
    if (!userId) throw new AppError('UNAUTHORIZED');
    const key = `${userId}:${raw}`;
    const hash = createHash('sha256').update(`${req.method} ${req.route?.path ?? req.path}\n${stableStringify(req.body ?? {})}`).digest('hex');

    return from(this.claim(key, userId, hash)).pipe(
      mergeMap((replay) => {
        if (replay) {
          res.status(replay.status);
          res.setHeader('Idempotent-Replayed', 'true');
          return of(replay.body);
        }
        return next.handle().pipe(
          mergeMap((body) => from(this.store(key, res.statusCode, body).then(() => body))),
          catchError((err) => from(this.prisma.idempotency_keys.deleteMany({ where: { key } }).catch(() => undefined)).pipe(mergeMap(() => throwError(() => err)))),
        );
      }),
    );
  }

  /** Returns a stored response to replay, or null when this request now owns the key. */
  private async claim(key: string, userId: string, hash: string): Promise<{ status: number; body: any } | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const inserted = await this.prisma.idempotency_keys.createMany({
        data: [{ key, user_id: userId, request_hash: hash, created_at: this.clock.now() }],
        skipDuplicates: true,
      });
      if (inserted.count === 1) return null;
      const row = await this.prisma.idempotency_keys.findUnique({ where: { key } });
      if (!row) continue; // released between calls
      if (this.clock.now().getTime() - row.created_at.getTime() > TTL_MS) {
        await this.prisma.idempotency_keys.deleteMany({ where: { key, created_at: row.created_at } });
        continue;
      }
      if (row.request_hash !== hash) throw new AppError('CONFLICT', 'Idempotency-Key was already used with a different request', 409);
      if (row.response_status == null) throw new AppError('CONFLICT', 'A request with this Idempotency-Key is still in progress', 409);
      return { status: row.response_status, body: row.response_body };
    }
    throw new AppError('CONFLICT', 'Could not claim Idempotency-Key', 409);
  }

  private async store(key: string, status: number, body: any) {
    await this.prisma.idempotency_keys.update({
      where: { key },
      data: { response_status: status, response_body: body === undefined ? {} : body },
    });
  }
}

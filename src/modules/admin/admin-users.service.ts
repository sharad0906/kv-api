import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';

const suspendSchema = z.object({ suspended: z.boolean(), reason: z.string().trim().min(3).max(500) });

@Injectable()
export class AdminUsersService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock) {}

  /** A02 user search by name, phone or e-mail (min 2 chars), 50 rows max. */
  async search(q: unknown) {
    const term = parse(z.string().trim().min(2).max(60), q);
    const digits = term.replace(/\D/g, '');
    const rows = await this.prisma.users.findMany({
      where: { deleted_at: null, OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }, ...(digits.length >= 3 ? [{ phone_e164: { contains: digits } }] : [])] },
      include: { user_roles: true, coaches: { select: { id: true } } }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 50,
    });
    return rows.map((u) => ({ id: u.id, name: u.name ?? '', phone: u.phone_e164, roles: u.user_roles.map((r) => r.role), coachId: u.coaches?.id ?? null, isSuspended: u.is_suspended, createdAt: u.created_at.toISOString() }));
  }

  /** Suspending signs the user out everywhere; the AuthGuard already refuses suspended accounts. */
  async suspend(admin: AuthUser, id: string, raw: unknown) {
    const b = parse(suspendSchema, raw);
    const u = await this.prisma.users.findUnique({ where: { id } });
    if (!u) throw new AppError('NOT_FOUND', 'User not found', 404);
    if (u.id === admin.id) throw new AppError('CONFLICT', 'You cannot suspend yourself', 409);
    const now = this.clock.now();
    await this.prisma.$transaction([
      this.prisma.users.update({ where: { id }, data: { is_suspended: b.suspended, updated_at: now } }),
      ...(b.suspended ? [this.prisma.refresh_tokens.updateMany({ where: { user_id: id, revoked_at: null }, data: { revoked_at: now } })] : []),
      this.prisma.audit_log.create({ data: { actor_user_id: admin.id, action: b.suspended ? 'USER_SUSPENDED' : 'USER_UNSUSPENDED', entity_type: 'user', entity_id: id, after: { reason: b.reason } as any, created_at: now } }),
    ]);
  }

  /** A05 demand: requests grouped by sport and city, biggest first. */
  async sportRequests() {
    const rows = await this.prisma.sport_requests.groupBy({ by: ['sport_code', 'sport_name', 'city_id'], _count: true });
    return rows.filter((r) => r.city_id && (r.sport_code || r.sport_name)).map((r) => ({ sport: (r.sport_code ?? r.sport_name)!, cityId: r.city_id!, count: r._count }))
      .sort((a, b) => b.count - a.count || a.sport.localeCompare(b.sport));
  }
}

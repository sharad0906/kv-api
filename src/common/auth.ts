import { CanActivate, createParamDecorator, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from './problem';
import { PrismaService } from './prisma.service';
import { TokenService } from '../modules/auth/token.service';

export type Role = 'STUDENT' | 'PARENT' | 'COACH' | 'ACADEMY_ADMIN' | 'PLATFORM_ADMIN' | 'SELECTOR';
export interface AuthUser { id: string; roles: Role[]; sid: string; activeRole?: Role; ageStatus?: string }

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);
export const ROLES_KEY = 'roles';
/** Require at least one of the roles (PRD §4 matrix). Enforced in RolesGuard, not in controllers. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext): AuthUser =>
  ctx.switchToHttp().getRequest().user);

const ALL_ROLES: Role[] = ['STUDENT', 'PARENT', 'COACH', 'ACADEMY_ADMIN', 'PLATFORM_ADMIN', 'SELECTOR'];

/** Global guard: verifies the bearer JWT, loads roles from DB, honours X-Active-Role. */
/** Endpoints a TEEN_PENDING / TEEN_SUSPENDED account may call. */
export function teenPendingAllowed(method: string, path: string): boolean {
  if (path === '/me') return ['GET', 'PATCH', 'DELETE'].includes(method);
  if (path === '/me/devices') return method === 'POST';
  if (path === '/me/age-check' || path.startsWith('/me/teen/')) return method === 'POST';
  return method === 'GET' && (path === '/cities' || path === '/sports' || path === '/geo/resolve');
}
/** Never for a teen: paying, AutoPay, refunds (the parent pays, D-206) and adult-only sign-ups (coach, academy, selector). */
export function teenBlocked(method: string, path: string): boolean {
  if (method === 'GET') return false;
  return path === '/payments/orders' || path.startsWith('/autopay/') || path === '/refunds' || path === '/coach/profile' || path === '/selector/apply' || (path === '/academies' && method === 'POST');
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly tokens: TokenService, private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;
    const req = ctx.switchToHttp().getRequest();
    const h: string | undefined = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) throw new AppError('UNAUTHORIZED', 'Missing bearer token');
    const claims = this.tokens.verifyAccess(h.slice(7));
    const user = await this.prisma.users.findUnique({ where: { id: claims.sub }, include: { user_roles: true } });
    if (!user || user.deleted_at || user.is_suspended) throw new AppError('UNAUTHORIZED', 'Account unavailable');
    const roles = user.user_roles.map((r) => r.role as Role);
    const header = req.headers['x-active-role'];
    let activeRole: Role | undefined;
    if (typeof header === 'string' && header) {
      if (!ALL_ROLES.includes(header as Role) || !roles.includes(header as Role)) {
        throw new AppError('FORBIDDEN', 'X-Active-Role is not one of your roles', 403);
      }
      activeRole = header as Role;
    }
    if (user.age_status !== 'ADULT') {
      // D-203..208: consent is server-enforced. A pending/suspended teen reaches only the onboarding and account endpoints;
      // every teen is kept off payment methods and adult-only onboarding.
      const path = String(req.originalUrl ?? req.url ?? '').split('?')[0].replace(/^\/v1(?=\/)/, '');
      const blocked = user.age_status !== 'TEEN_ACTIVE' && !teenPendingAllowed(req.method, path);
      if (blocked) throw new AppError('CONSENT_REQUIRED', user.age_status === 'TEEN_SUSPENDED' ? 'Your account is frozen: parent consent was withdrawn' : 'Parent approval is pending', 403);
      if (teenBlocked(req.method, path)) throw new AppError('TEEN_RESTRICTED', 'Not available on a teen account', 403);
    }
    req.user = { id: user.id, roles, sid: claims.sid, activeRole, ageStatus: user.age_status } satisfies AuthUser;
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (!required?.length) return true;
    const user: AuthUser | undefined = ctx.switchToHttp().getRequest().user;
    if (!user) throw new AppError('UNAUTHORIZED');
    const effective = user.activeRole ? [user.activeRole] : user.roles;
    if (!required.some((r) => effective.includes(r))) throw new AppError('FORBIDDEN', 'Your role cannot perform this action', 403);
    return true;
  }
}

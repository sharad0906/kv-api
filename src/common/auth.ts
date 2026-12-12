import { CanActivate, createParamDecorator, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from './problem';
import { PrismaService } from './prisma.service';
import { TokenService } from '../modules/auth/token.service';

export type Role = 'STUDENT' | 'PARENT' | 'COACH' | 'ACADEMY_ADMIN' | 'PLATFORM_ADMIN' | 'SELECTOR';
export interface AuthUser { id: string; roles: Role[]; sid: string; activeRole?: Role }

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);
export const ROLES_KEY = 'roles';
/** Require at least one of the roles (PRD §4 matrix). Enforced in RolesGuard, not in controllers. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext): AuthUser =>
  ctx.switchToHttp().getRequest().user);

const ALL_ROLES: Role[] = ['STUDENT', 'PARENT', 'COACH', 'ACADEMY_ADMIN', 'PLATFORM_ADMIN', 'SELECTOR'];

/** Global guard: verifies the bearer JWT, loads roles from DB, honours X-Active-Role. */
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
    req.user = { id: user.id, roles, sid: claims.sid, activeRole } satisfies AuthUser;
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

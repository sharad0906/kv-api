import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { addMonths, istToUtc } from '../../domain/time';
import { AppConfig } from '../../common/app-config.service';
import { computePayout } from '../../domain/payouts';
import { cityDto } from '../me/presenters';
import { buildPage, PageParams } from '../../common/pagination';
import { BatchesService } from '../batches/batches.service';
import { PlayersService } from '../players/players.service';
import { VenuesService } from '../venues/venues.service';
import { NotificationsService } from '../notifications/notifications.service';

const createSchema = z.object({ name: z.string().trim().min(2).max(80), cityId: z.string().uuid(), logoKey: z.string().max(300).optional(), payoutToAcademy: z.boolean().optional() });
const patchSchema = createSchema.partial();
const inviteSchema = z.object({ phone: z.string().regex(/^[6-9]\d{9}$/, 'ten-digit Indian mobile number') });
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const initials = (n: string) => n.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

/** US-ACAD-01: academy profile, coach invites by phone, membership, academy earnings. Venues are shared through venues.academy_id (BE-12). */
@Injectable()
export class AcademiesService {
  constructor(
    private readonly prisma: PrismaService, private readonly clock: Clock, private readonly config: AppConfig,
    private readonly notifications: NotificationsService, @Inject(STORAGE) private readonly storage: Storage,
    private readonly venues: VenuesService, private readonly batches: BatchesService, private readonly players: PlayersService,
  ) {}

  private async adminOf(user: AuthUser, id: string) {
    const a = await this.prisma.academies.findUnique({ where: { id }, include: { cities: true, coaches: true } });
    if (!a) throw new AppError('NOT_FOUND', 'Academy not found', 404);
    if (a.admin_user_id !== user.id) {
      const mine = await this.prisma.coaches.findUnique({ where: { user_id: user.id } });
      if (mine?.academy_id !== a.id) throw new AppError('NOT_FOUND', 'Academy not found', 404); // members may read, never write
      return { a, admin: false };
    }
    return { a, admin: true };
  }
  private async writable(user: AuthUser, id: string) {
    const r = await this.adminOf(user, id);
    if (!r.admin) throw new AppError('FORBIDDEN', 'Only the academy admin can do this', 403);
    return r.a;
  }

  private async dto(a: any) {
    const coaches = a.coaches ?? await this.prisma.coaches.findMany({ where: { academy_id: a.id } });
    return {
      id: a.id, name: a.name, city: cityDto(a.cities ?? undefined) ?? undefined, logoUrl: a.logo_key ? await this.storage.presignGet(a.logo_key) : null,
      coaches: await Promise.all(coaches.map(async (c: any) => ({ id: c.id, displayName: c.display_name, initials: initials(c.display_name), photoUrl: c.photo_key ? await this.storage.presignGet(c.photo_key) : null }))),
      payoutToAcademy: a.payout_to_academy,
    };
  }

  private async assertLogo(userId: string, key?: string) {
    if (key && !(await this.prisma.uploads.findFirst({ where: { key, owner_user_id: userId } }))) throw new AppError('VALIDATION_FAILED', 'logoKey must come from POST /uploads', 422, [{ field: 'logoKey', message: 'unknown upload key' }]);
  }

  async create(user: AuthUser, raw: unknown) {
    const b = parse(createSchema, raw);
    if (!(await this.prisma.cities.findUnique({ where: { id: b.cityId } }))) throw new AppError('VALIDATION_FAILED', 'Unknown city', 422, [{ field: 'cityId', message: 'unknown city' }]);
    if (await this.prisma.academies.count({ where: { admin_user_id: user.id } })) throw new AppError('CONFLICT', 'You already run an academy', 409);
    await this.assertLogo(user.id, b.logoKey);
    const id = newId(); const now = this.clock.now();
    await this.prisma.$transaction([
      this.prisma.academies.create({ data: { id, name: b.name, admin_user_id: user.id, city_id: b.cityId, logo_key: b.logoKey ?? null, payout_to_academy: b.payoutToAcademy ?? false, created_at: now } }),
      this.prisma.user_roles.upsert({ where: { user_id_role: { user_id: user.id, role: 'ACADEMY_ADMIN' } }, update: {}, create: { user_id: user.id, role: 'ACADEMY_ADMIN' } }),
    ]);
    return this.dto(await this.prisma.academies.findUniqueOrThrow({ where: { id }, include: { cities: true, coaches: true } }));
  }

  async mine(user: AuthUser) {
    const a = await this.prisma.academies.findFirst({ where: { admin_user_id: user.id }, include: { cities: true, coaches: true } });
    if (!a) throw new AppError('NOT_FOUND', 'No academy', 404);
    return this.dto(a);
  }

  async get(user: AuthUser, id: string) { return this.dto((await this.adminOf(user, id)).a); }

  async patch(user: AuthUser, id: string, raw: unknown) {
    const b = parse(patchSchema, raw);
    await this.writable(user, id);
    if (b.cityId && !(await this.prisma.cities.findUnique({ where: { id: b.cityId } }))) throw new AppError('VALIDATION_FAILED', 'Unknown city', 422, [{ field: 'cityId', message: 'unknown city' }]);
    await this.assertLogo(user.id, b.logoKey);
    const a = await this.prisma.academies.update({
      where: { id }, include: { cities: true, coaches: true },
      data: { ...(b.name ? { name: b.name } : {}), ...(b.cityId ? { city_id: b.cityId } : {}), ...(b.logoKey ? { logo_key: b.logoKey } : {}), ...(b.payoutToAcademy !== undefined ? { payout_to_academy: b.payoutToAcademy } : {}) },
    });
    return this.dto(a);
  }

  // ---------- invites ----------
  async invite(user: AuthUser, id: string, raw: unknown) {
    const { phone } = parse(inviteSchema, raw);
    const a = await this.writable(user, id);
    const e164 = `+91${phone}`;
    const target = await this.prisma.users.findUnique({ where: { phone_e164: e164 }, include: { coaches: true } });
    if (target?.coaches?.academy_id === a.id) throw new AppError('CONFLICT', 'This coach is already in your academy', 409);
    const existing = await this.prisma.academy_invites.findFirst({ where: { academy_id: id, phone_e164: e164, status: 'PENDING' } });
    const inv = existing ?? await this.prisma.academy_invites.create({ data: { id: newId(), academy_id: id, phone_e164: e164, invited_by_user_id: user.id, created_at: this.clock.now() } });
    if (!existing && target) await this.notifications.notify({ userId: target.id, event: 'ACADEMY_INVITE', title: `${a.name} invited you`, body: 'Join the academy to share venues and batches.', deepLink: 'khelveer://coach/academy-invites' }).catch(() => undefined);
    return { id: inv.id, status: inv.status, phone: e164 };
  }

  /** the signed-in coach's pending invites (matched by their phone number, so invites sent before sign-up still show) */
  async myInvites(user: AuthUser) {
    const u = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    const rows = await this.prisma.academy_invites.findMany({ where: { phone_e164: u.phone_e164, status: 'PENDING' }, include: { academies: { include: { cities: true } } }, orderBy: { created_at: 'desc' } });
    return rows.map((r) => ({ id: r.id, status: r.status, academy: { id: r.academies.id, name: r.academies.name, city: r.academies.cities?.name ?? null }, createdAt: r.created_at.toISOString() }));
  }

  async decide(user: AuthUser, inviteId: string, accept: boolean) {
    const u = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    const inv = await this.prisma.academy_invites.findUnique({ where: { id: inviteId } });
    if (!inv || inv.phone_e164 !== u.phone_e164) throw new AppError('NOT_FOUND', 'Invite not found', 404);
    if (inv.status !== 'PENDING') throw new AppError('CONFLICT', 'Invite already answered', 409);
    const now = this.clock.now();
    if (accept) {
      const coach = await this.prisma.coaches.findUnique({ where: { user_id: user.id } });
      if (!coach) throw new AppError('FORBIDDEN', 'Create your coach profile first', 403);
      if (coach.academy_id && coach.academy_id !== inv.academy_id) throw new AppError('CONFLICT', 'Leave your current academy first', 409);
      await this.prisma.$transaction([
        this.prisma.coaches.update({ where: { id: coach.id }, data: { academy_id: inv.academy_id } }),
        this.prisma.academy_invites.update({ where: { id: inviteId }, data: { status: 'ACCEPTED', decided_at: now } }),
      ]);
      const a = await this.prisma.academies.findUniqueOrThrow({ where: { id: inv.academy_id } });
      await this.notifications.notify({ userId: a.admin_user_id, event: 'ACADEMY_COACH_JOINED', title: 'A coach joined your academy', body: `${coach.display_name} accepted your invite.`, deepLink: 'khelveer://academy' }).catch(() => undefined);
    } else {
      await this.prisma.academy_invites.update({ where: { id: inviteId }, data: { status: 'DECLINED', decided_at: now } });
    }
  }

  /** admin removes a coach, or a coach leaves (own id) */
  async removeCoach(user: AuthUser, academyId: string, coachId: string) {
    const coach = await this.prisma.coaches.findFirst({ where: { id: coachId, academy_id: academyId } });
    if (!coach) throw new AppError('NOT_FOUND', 'Coach is not in this academy', 404);
    if (coach.user_id !== user.id) await this.writable(user, academyId);
    await this.prisma.coaches.update({ where: { id: coachId }, data: { academy_id: null } });
  }

  // ---------- owner console lists (CC-10, owner only) ----------
  async listVenues(user: AuthUser, id: string) { await this.writable(user, id); return this.venues.listForAcademy(id); }

  async listBatches(user: AuthUser, id: string, page: PageParams) { await this.writable(user, id); return this.batches.listForAcademy(id, page); }

  async listStudents(user: AuthUser, id: string, page: PageParams) {
    await this.writable(user, id);
    const c = page.cursor;
    const rows = await this.prisma.enrolments.findMany({
      where: { status: { in: ['ACTIVE', 'RENEWAL_DUE', 'LAPSED'] }, batches: { coaches: { academy_id: id } }, ...(c ? { id: { gt: c.id } } : {}) },
      include: { players: { include: { cities: true, player_sports: true } }, batches: { include: { coaches: { select: { id: true, display_name: true } } } } },
      orderBy: { id: 'asc' }, take: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, (r) => ({ id: r.id }));
    const dtos = new Map((await this.players.dtos(p.items.map((r) => r.players))).map((d: any) => [d.id, PlayersService.coachView(d)]));
    return {
      items: p.items.map((r) => ({
        enrolmentId: r.id, player: dtos.get(r.player_id), sportCode: r.batches.sport_code, batchId: r.batch_id, batchTitle: r.batches.title,
        coachId: r.batches.coaches.id, coachName: r.batches.coaches.display_name, enrolmentStatus: r.status, parentChatAvailable: !r.players.is_self,
      })),
      nextCursor: p.nextCursor,
    };
  }

  async listPendingInvites(user: AuthUser, id: string) {
    await this.writable(user, id);
    const rows = await this.prisma.academy_invites.findMany({ where: { academy_id: id, status: 'PENDING' }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }] });
    return rows.map((r) => ({ id: r.id, status: r.status, phone: r.phone_e164, createdAt: r.created_at.toISOString() }));
  }

  // ---------- earnings ----------
  async earnings(user: AuthUser, id: string, month: unknown) {
    const ym = parse(monthSchema, month);
    const a = await this.writable(user, id);
    const from = istToUtc(`${ym}-01`, '00:00'); const to = istToUtc(addMonths(`${ym}-01`, 1), '00:00');
    const coaches = await this.prisma.coaches.findMany({ where: { academy_id: a.id }, select: { id: true, display_name: true } });
    const ids = coaches.map((c) => c.id);
    const [pay, ref, gstPct] = await Promise.all([
      this.prisma.payments.groupBy({ by: ['coach_id'], where: { coach_id: { in: ids }, captured_at: { gte: from, lt: to } }, _sum: { amount_paise: true, commission_paise: true } }),
      this.prisma.refunds.findMany({ where: { status: 'PROCESSED', updated_at: { gte: from, lt: to }, payments: { coach_id: { in: ids } } }, select: { approved_paise: true, payments: { select: { coach_id: true } } } }),
      this.config.get<number>('GST_ON_COMMISSION_PCT', 18),
    ]);
    const per = coaches.map((c) => {
      const p = pay.find((x) => x.coach_id === c.id);
      const r = computePayout({ capturedPaise: [p?._sum.amount_paise ?? 0], commissionPaise: [p?._sum.commission_paise ?? 0], refundsPaise: ref.filter((x) => x.payments.coach_id === c.id).map((x) => x.approved_paise ?? 0), commissionPct: 0, gstOnCommissionPct: gstPct });
      return { coachId: c.id, displayName: c.display_name, ...r };
    });
    const total = computePayout({ capturedPaise: per.map((x) => x.grossPaise), commissionPaise: per.map((x) => x.commissionPaise), refundsPaise: per.map((x) => x.refundsPaise), commissionPct: 0, gstOnCommissionPct: gstPct });
    return { month: ym, ...total, coaches: per };
  }
}

import { Hooks } from '../../common/hooks';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { AppConfig } from '../../common/app-config.service';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock, istDate } from '../../common/clock';
import { newId } from '../../common/ids';
import { AppError } from '../../common/problem';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import { istDateOf } from '../../domain/time';
import { cityDto, dateStr, playerDto } from '../me/presenters';
import { NotificationsService } from '../notifications/notifications.service';

export const playerCreateSchema = z.object({
  firstName: z.string().trim().min(1).max(40),
  lastName: z.string().trim().min(1).max(40),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date'),
  gender: z.enum(['MALE', 'FEMALE', 'OTHER', 'UNDISCLOSED']),
  cityId: z.string().uuid().optional(),
  sports: z.array(z.object({
    sportCode: z.string().min(1),
    level: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'ELITE']).optional(),
    attributes: z.record(z.string(), z.string()).optional(),
  })).optional(),
});
const updateSchema = z.object({
  firstName: z.string().trim().min(1).max(40).optional(),
  lastName: z.string().trim().min(1).max(40).optional(),
  avatarKey: z.string().max(300).optional(),
  heightCm: z.number().int().min(50).max(250).optional(),
  weightKg: z.number().int().min(10).max(250).optional(),
  cityId: z.string().uuid().optional(),
}).strict();
const sportInputSchema = z.object({
  sportCode: z.string().optional(),
  level: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'ELITE']).optional(),
  attributes: z.record(z.string(), z.string().max(60)).optional(),
});
const CONSENT_TYPES = ['DATA_PROCESSING', 'LEADERBOARD_PUBLIC', 'MEDIA_PUBLIC'] as const;
const consentBody = z.object({
  textVersion: z.string().min(1).max(40),
  consents: z.array(z.object({ type: z.enum(CONSENT_TYPES), granted: z.boolean() })).min(1).max(3),
});
const COACH_VISIBILITY_DAYS = 180;

@Injectable()
export class PlayersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly notifications: NotificationsService,
    @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  private include = { cities: true, player_sports: true } as const;

  /** Owner view (dob included). */
  async dtos(players: any[]) {
    if (!players.length) return [];
    const ids = players.map((p) => p.id);
    const [ratings, consents, enrols] = await Promise.all([
      this.prisma.player_ratings.findMany({ where: { player_id: { in: ids } } }),
      this.prisma.consents.findMany({ where: { player_id: { in: ids }, type: 'DATA_PROCESSING' }, orderBy: { created_at: 'desc' } }),
      this.prisma.enrolments.findMany({ where: { player_id: { in: ids }, status: { in: ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'LAPSED', 'EXPIRED'] } }, select: { player_id: true, status: true, created_at: true, batches: { select: { sport_code: true, start_date: true } } } }),
    ]);
    const now = this.clock.now();
    return Promise.all(players.map(async (p) => {
      const rmap: Record<string, number | null> = {};
      ratings.filter((r) => r.player_id === p.id).forEach((r) => (rmap[r.sport_code] = r.rating));
      const ok = consents.find((c) => c.player_id === p.id)?.granted === true;
      // D-83: sport tabs come from enrolments only (ACTIVE > UPCOMING > PAST per sport)
      const rank = { ACTIVE: 3, UPCOMING: 2, PAST: 1 } as const; const by = new Map<string, { status: keyof typeof rank; firstEnrolledAt: Date }>();
      for (const e of enrols.filter((x) => x.player_id === p.id)) {
        const st: keyof typeof rank = e.status === 'LAPSED' || e.status === 'EXPIRED' ? 'PAST' : e.status === 'PENDING_PAYMENT' || e.batches.start_date.getTime() > now.getTime() ? 'UPCOMING' : 'ACTIVE';
        const cur = by.get(e.batches.sport_code);
        by.set(e.batches.sport_code, { status: !cur || rank[st] > rank[cur.status] ? st : cur.status, firstEnrolledAt: !cur || e.created_at < cur.firstEnrolledAt ? e.created_at : cur.firstEnrolledAt });
      }
      const enrolledSports = [...by].map(([sportCode, v]) => ({ sportCode, status: v.status, firstEnrolledAt: v.firstEnrolledAt.toISOString() })).sort((a, b) => a.firstEnrolledAt.localeCompare(b.firstEnrolledAt));
      return { ...playerDto({ ...p, city: p.cities, ratings: rmap }, now, p.avatar_key ? await this.storage.presignGet(p.avatar_key) : null, ok), enrolledSports };
    }));
  }

  async listOwned(userId: string) {
    const rows = await this.prisma.players.findMany({ where: { owner_user_id: userId, deleted_at: null }, include: this.include, orderBy: [{ is_self: 'desc' }, { created_at: 'asc' }] });
    return this.dtos(rows);
  }

  async createChild(user: AuthUser, body: unknown) {
    const b = parse(playerCreateSchema, body);
    const u = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    if (u.kyc_status !== 'PASSED') throw new AppError('KYC_REQUIRED', 'Verify your identity before adding a child', 403);
    const max = await this.cfg.get<number>('MAX_CHILDREN_PER_PARENT', 6);
    const n = await this.prisma.players.count({ where: { owner_user_id: user.id, is_self: false, deleted_at: null } });
    if (n >= max) throw new AppError('MAX_CHILDREN_REACHED', `You can add up to ${max} children`, 422);
    if (ageOn(b.dob, this.clock.now()) >= 18) throw new AppError('VALIDATION_FAILED', 'Children must be under 18. Adults sign up with their own account', 422, [{ field: 'dob', message: 'must be under 18' }]);
    if (b.dob > istDate(this.clock.now())) throw new AppError('VALIDATION_FAILED', 'dob is in the future', 422, [{ field: 'dob', message: 'cannot be in the future' }]);
    if (b.cityId) await this.assertCity(b.cityId);
    for (const s of b.sports ?? []) await this.assertSportInput(s.sportCode, s.attributes);
    const id = newId();
    await this.prisma.$transaction([
      this.prisma.players.create({ data: { id, owner_user_id: user.id, is_self: false, first_name: b.firstName, last_name: b.lastName, dob: new Date(`${b.dob}T00:00:00Z`), gender: b.gender, city_id: b.cityId ?? u.city_id } }),
      ...(b.sports ?? []).map((s) => this.prisma.player_sports.upsert({
        where: { player_id_sport_code: { player_id: id, sport_code: s.sportCode } }, update: {},
        create: { player_id: id, sport_code: s.sportCode, level: s.level, attributes: s.attributes ?? {} },
      })),
    ]);
    return (await this.dtos([await this.prisma.players.findUniqueOrThrow({ where: { id }, include: this.include })]))[0];
  }

  private async assertCity(id: string) {
    if (!(await this.prisma.cities.findFirst({ where: { id, is_active: true } }))) throw new AppError('VALIDATION_FAILED', 'Unknown city', 422, [{ field: 'cityId', message: 'unknown city' }]);
  }

  /** Sport must exist; attribute keys/values must match the sport's attribute definitions (ENUM options). */
  private async assertSportInput(sportCode: string, attributes?: Record<string, string>) {
    const sport = await this.prisma.sports.findFirst({ where: { code: sportCode, enabled: true } });
    if (!sport) throw new AppError('VALIDATION_FAILED', 'Unknown sport', 422, [{ field: 'sportCode', message: `unknown sport ${sportCode}` }]);
    const defs = sport.attributes as { code: string; type: string; options?: string[] }[];
    const errors: { field: string; message: string }[] = [];
    for (const [k, v] of Object.entries(attributes ?? {})) {
      const d = defs.find((x) => x.code === k);
      if (!d) errors.push({ field: `attributes.${k}`, message: 'unknown attribute' });
      else if (d.type === 'ENUM' && !d.options?.includes(v)) errors.push({ field: `attributes.${k}`, message: `must be one of ${d.options?.join(', ')}` });
      else if (d.type === 'NUMBER' && Number.isNaN(Number(v))) errors.push({ field: `attributes.${k}`, message: 'must be a number' });
    }
    if (errors.length) throw new AppError('VALIDATION_FAILED', 'Invalid sport attributes', 422, errors);
  }

  /** BR-03: a coach sees a player only with a live enrolment, or an enrolment/trial/1-on-1 within the last 180 days. */
  async coachHasRelationship(coachId: string, playerId: string): Promise<boolean> {
    const since = new Date(this.clock.now().getTime() - COACH_VISIBILITY_DAYS * 86_400_000);
    const [e, b] = await Promise.all([
      this.prisma.enrolments.count({ where: { player_id: playerId, batches: { coach_id: coachId }, status: { not: 'WAITLISTED' }, OR: [{ status: { in: ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT'] } }, { updated_at: { gte: since } }] } }),
      this.prisma.bookings.count({ where: { player_id: playerId, coach_id: coachId, status: { in: ['CONFIRMED', 'COMPLETED', 'NO_SHOW', 'CANCELLED_BY_STUDENT', 'CANCELLED_BY_COACH'] }, created_at: { gte: since } } }),
    ]);
    return e + b > 0;
  }

  /** Owner, or a coach with a BR-03 relationship. Everyone else gets 404 (existence is not revealed). */
  async access(user: AuthUser, playerId: string): Promise<{ player: any; owner: boolean }> {
    const player = await this.prisma.players.findFirst({ where: { id: playerId, deleted_at: null }, include: this.include });
    if (!player) throw new AppError('NOT_FOUND', 'Player not found', 404);
    if (player.owner_user_id === user.id) return { player, owner: true };
    const coach = await this.prisma.coaches.findUnique({ where: { user_id: user.id } });
    if (coach && (await this.coachHasRelationship(coach.id, playerId))) return { player, owner: false };
    throw new AppError('NOT_FOUND', 'Player not found', 404);
  }

  private async owned(user: AuthUser, id: string) {
    const r = await this.access(user, id);
    if (!r.owner) throw new AppError('FORBIDDEN', 'Only the parent or player can do this', 403);
    return r.player;
  }

  async get(user: AuthUser, id: string) {
    const { player, owner } = await this.access(user, id);
    const [dto] = await this.dtos([player]);
    if (owner) return dto;
    return PlayersService.coachView(dto);
  }

  /** What a coach may see: no dob, no consent flag, no full name; display name only (never a phone number). */
  static coachView(dto: any) {
    const { dob: _dob, consentsComplete: _c, firstName: _f, lastName: _l, ...rest } = dto;
    return rest;
  }

  async update(user: AuthUser, id: string, body: unknown) {
    const b = parse(updateSchema, body);
    await this.owned(user, id);
    if (b.cityId) await this.assertCity(b.cityId);
    if (b.avatarKey && !(await this.prisma.uploads.findFirst({ where: { key: b.avatarKey, owner_user_id: user.id, purpose: 'PLAYER_AVATAR' } }))) {
      throw new AppError('VALIDATION_FAILED', 'avatarKey must come from POST /uploads (PLAYER_AVATAR)', 422, [{ field: 'avatarKey', message: 'unknown upload' }]);
    }
    await this.prisma.players.update({ where: { id }, data: { first_name: b.firstName, last_name: b.lastName, avatar_key: b.avatarKey, height_cm: b.heightCm, weight_kg: b.weightKg, city_id: b.cityId, updated_at: this.clock.now() } });
    return this.get(user, id);
  }

  async putSport(user: AuthUser, playerId: string, sportCode: string, body: unknown) {
    const b = parse(sportInputSchema, body);
    if (b.sportCode && b.sportCode !== sportCode) throw new AppError('VALIDATION_FAILED', 'sportCode must match the path', 422, [{ field: 'sportCode', message: 'mismatch' }]);
    await this.owned(user, playerId);
    await this.assertSportInput(sportCode, b.attributes);
    await this.prisma.player_sports.upsert({
      where: { player_id_sport_code: { player_id: playerId, sport_code: sportCode } },
      update: { level: b.level, attributes: b.attributes ?? undefined },
      create: { player_id: playerId, sport_code: sportCode, level: b.level, attributes: b.attributes ?? {} },
    });
  }

  /** D-82: remove a sport from a player; blocked by a live enrolment or an upcoming trial; ratings and assessments are kept so re-adding restores them. */
  async removeSport(user: AuthUser, playerId: string, sportCode: string) {
    await this.owned(user, playerId);
    await removePlayerSport(this.prisma, playerId, sportCode, this.clock.now());
  }

  /** S07 per-sport summary. Rank and latest assessment arrive with the leaderboard and assessment modules. */
  // ---------- consents (BR-40) ----------

  /** Current state per consent type (latest record wins). */
  async consentState(playerId: string) {
    const rows = await this.prisma.consents.findMany({ where: { player_id: playerId }, orderBy: { created_at: 'desc' } });
    return CONSENT_TYPES.map((type) => {
      const r = rows.find((x) => x.type === type);
      return r ? { type, granted: r.granted, textVersion: r.text_version, at: r.created_at.toISOString() } : { type, granted: false };
    });
  }

  async getConsents(user: AuthUser, playerId: string) {
    await this.owned(user, playerId);
    return this.consentState(playerId);
  }

  /** Minor players need DATA_PROCESSING granted before any enrolment or booking (CONSENT_REQUIRED). */
  async assertConsentComplete(player: { id: string; dob: Date }) {
    if (ageOn(dateStr(player.dob), this.clock.now()) >= 18) return;
    const dp = (await this.consentState(player.id)).find((c) => c.type === 'DATA_PROCESSING');
    if (!dp?.granted) throw new AppError('CONSENT_REQUIRED', 'A parent must accept the data processing consent first', 422);
  }

  async setConsents(user: AuthUser, playerId: string, body: unknown, ip: string, deviceId?: string) {
    const b = parse(consentBody, body);
    const player = await this.owned(user, playerId);
    if (ageOn(dateStr(player.dob), this.clock.now()) >= 18) throw new AppError('VALIDATION_FAILED', 'Consents apply to child profiles', 422, [{ field: 'consents', message: 'adult profile' }]);
    const before = await this.consentState(playerId);
    const wasGranted = before.find((c) => c.type === 'DATA_PROCESSING')!.granted;
    const dp = b.consents.find((c) => c.type === 'DATA_PROCESSING');
    if (!wasGranted && !dp?.granted) throw new AppError('CONSENT_REQUIRED', 'DATA_PROCESSING consent is required', 422, [{ field: 'consents', message: 'DATA_PROCESSING must be granted' }]);
    const now = this.clock.now();
    const latest = new Map<string, boolean>(b.consents.map((c) => [c.type, c.granted]));
    await this.prisma.consents.createMany({
      data: [...latest.entries()].map(([type, granted]) => ({
        id: newId(), player_id: playerId, parent_user_id: user.id, type: type as any, granted, text_version: b.textVersion,
        method: 'IN_APP_CHECKBOX_AFTER_KYC', ip: ip && /^[0-9a-f:.]+$/i.test(ip) ? ip.replace(/^::ffff:/, '') : null, device_id: deviceId ?? null, created_at: now,
      })),
    });
    if (wasGranted && dp && !dp.granted) {
      // BR-40 effects are run by DpdpService via the hook below
      await this.prisma.audit_log.create({ data: { actor_user_id: user.id, action: 'CONSENT_DATA_PROCESSING_WITHDRAWN', entity_type: 'player', entity_id: playerId, after: { textVersion: b.textVersion }, created_at: now } });
      await Hooks.emit('consent.withdrawn', playerId); // end enrolments at cycle end, schedule deletion (BE-41)
    }
    return this.consentState(playerId);
  }
}

export async function removePlayerSport(prisma: PrismaService, playerId: string, sportCode: string, now: Date) {
  const [enr, trial] = await Promise.all([
    prisma.enrolments.count({ where: { player_id: playerId, status: { in: ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'OFFERED'] }, batches: { sport_code: sportCode } } }),
    prisma.bookings.count({ where: { player_id: playerId, sport_code: sportCode, type: 'TRIAL', status: { in: ['CONFIRMED', 'HELD'] }, OR: [{ sessions: { starts_at: { gt: now } } }, { slots: { starts_at: { gt: now } } }] } }),
  ]);
  if (enr || trial) throw new AppError('SPORT_IN_USE', 'Cancel the active enrolment or upcoming trial in this sport first', 409);
  await prisma.player_sports.deleteMany({ where: { player_id: playerId, sport_code: sportCode } });
}

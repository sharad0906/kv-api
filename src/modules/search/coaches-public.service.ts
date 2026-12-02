import { REVIEW_INCLUDE, reviewDto } from '../reviews/review.presenter';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { buildPage, parsePage } from '../../common/pagination';
import { AppError } from '../../common/problem';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import { addDays, istDateOf, IST_MS } from '../../domain/time';
import { BatchesService } from '../batches/batches.service';
import { VenuesService } from '../venues/venues.service';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date');
const slotsQuery = z.object({ sportCode: z.string().min(1), from: date.optional(), to: date.optional() });
const MAX_SLOT_DAYS = 31;
const initials = (n: string) => n.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
const CRED_LABEL: Record<string, string> = {
  NIS: 'NIS Diploma', SAI: 'SAI Certified', FEDERATION_LICENCE: 'Federation licence', PLAYING_CERTIFICATE: 'Playing certificate', FIRST_AID: 'First aid', POLICE_VERIFICATION: 'Police verified', OTHER: 'Certified',
};

/** US-COACH-04: public coach profile, batches, open slots and reviews. Reachable by direct link even if unverified (labelled via `verified`). */
@Injectable()
export class CoachesPublicService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly venues: VenuesService,
    private readonly batches: BatchesService,
    @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  private async coach(id: string) {
    const c = await this.prisma.coaches.findUnique({ where: { id }, include: { users: true, academies: true, coach_sports: true } });
    if (!c || c.users.deleted_at || c.users.is_suspended) throw new AppError('NOT_FOUND', 'Coach not found', 404);
    return c;
  }

  async profile(user: AuthUser, id: string) {
    const c = await this.coach(id);
    const now = this.clock.now();
    const [creds, venues, slots, trialBatch, trials, fav, ratings, scores, active] = await Promise.all([
      this.prisma.credentials.findMany({ where: { coach_id: id, verified: true }, orderBy: { created_at: 'asc' } }),
      this.prisma.venues.findMany({ where: { OR: [{ owner_coach_id: id }, ...(c.academy_id ? [{ academy_id: c.academy_id }] : [])] }, orderBy: { created_at: 'asc' }, select: { id: true } }),
      this.prisma.slots.findMany({ where: { coach_id: id, status: 'OPEN', starts_at: { gt: now, lte: new Date(now.getTime() + 7 * 86_400_000) } } }),
      this.prisma.batches.count({ where: { coach_id: id, status: 'ACTIVE', trial_allowed: true } }),
      this.prisma.bookings.findMany({ where: { coach_id: id, type: 'TRIAL', status: { in: ['HELD', 'CONFIRMED', 'COMPLETED', 'NO_SHOW'] }, players: { owner_user_id: user.id } }, select: { player_id: true } }),
      this.prisma.favourites.findUnique({ where: { user_id_coach_id: { user_id: user.id, coach_id: id } } }),
      this.prisma.reviews.groupBy({ by: ['sport_code'], where: { coach_id: id, status: 'PUBLISHED' }, _avg: { stars: true }, _count: true }),
      this.prisma.coach_scores.findMany({ where: { coach_id: id } }),
      this.prisma.enrolments.groupBy({ by: ['batch_id'], where: { status: { in: ['ACTIVE', 'RENEWAL_DUE'] }, batches: { coach_id: id } }, _count: true }),
    ]);
    const batchSport = new Map((await this.prisma.batches.findMany({ where: { coach_id: id }, select: { id: true, sport_code: true } })).map((b) => [b.id, b.sport_code]));
    const sports = await Promise.all(c.coach_sports.map(async (s) => {
      const sc = scores.find((x) => x.sport_code === s.sport_code);
      const r = ratings.find((x) => x.sport_code === s.sport_code);
      const rank = sc && s.status === 'VERIFIED' && c.users.city_id ? await this.cityRank(s.sport_code, c.users.city_id, sc.score) : null;
      return {
        sportCode: s.sport_code, verified: s.status === 'VERIFIED', ...(s.headline ? { headline: s.headline } : {}), yearsCoaching: s.years_coaching,
        coachScore: sc?.score ?? null, cityRank: rank, ratingAvg: r?._avg.stars != null ? Math.round(Number(r._avg.stars) * 10) / 10 : null,
        reviewCount: r?._count ?? 0, retentionPct: sc?.retention_pct ?? null,
        activeStudents: active.filter((a) => batchSport.get(a.batch_id) === s.sport_code).reduce((n, a) => n + a._count, 0),
      };
    }));
    const pills: { label: string; tone: 'blue' | 'green' | 'orange' }[] = creds.filter((x) => x.type !== 'POLICE_VERIFICATION')
      .map((x) => ({ label: CRED_LABEL[x.type] ?? x.type, tone: ['NIS', 'SAI', 'FEDERATION_LICENCE'].includes(x.type) ? 'blue' as const : 'green' as const }));
    if (c.police_verified) pills.push({ label: 'Police verified', tone: 'green' });
    if (!sports.some((s) => s.verified)) pills.push({ label: 'Unverified', tone: 'orange' });

    return {
      id: c.id, displayName: c.display_name, initials: initials(c.display_name), photoUrl: c.photo_key ? await this.storage.presignGet(c.photo_key) : null,
      ...(c.bio ? { bio: c.bio } : {}), languages: c.languages, credentialsSummary: pills, sports,
      venues: await Promise.all(venues.map((v) => this.venues.get(v.id))),
      oneOnOne: slots.length ? { fromPricePaise: Math.min(...slots.map((s) => s.price_paise)), slotsThisWeek: slots.length } : null,
      trialAvailable: sports.some((s) => s.verified) && (trialBatch > 0 || slots.length > 0),
      trialUsedByPlayerIds: [...new Set(trials.map((t) => t.player_id))], isFavourite: !!fav,
      academy: c.academies ? { id: c.academies.id, name: c.academies.name } : null,
    };
  }

  /** Rank (1 = best) of a score among verified coach-sports for the sport in the same city; ties share a rank. */
  private async cityRank(sportCode: string, cityId: string, score: number): Promise<number> {
    const r = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*)::bigint AS n FROM coach_scores s
      JOIN coach_sports cs ON cs.coach_id = s.coach_id AND cs.sport_code = s.sport_code AND cs.status = 'VERIFIED'
      JOIN coaches c ON c.id = s.coach_id JOIN users u ON u.id = c.user_id
      WHERE s.sport_code = ${sportCode} AND u.city_id = ${cityId}::uuid AND s.score > ${score}`;
    return Number(r[0].n) + 1;
  }

  async listBatches(user: AuthUser, id: string, sportCode?: string) {
    await this.coach(id);
    const rows = await this.prisma.batches.findMany({ where: { coach_id: id, status: 'ACTIVE', ...(sportCode ? { sport_code: sportCode } : {}) }, orderBy: { created_at: 'asc' }, select: { id: true } });
    return Promise.all(rows.map((r) => this.batches.dto(r.id)));
  }

  async listSlots(id: string, query: Record<string, any>) {
    const q = parse(slotsQuery, { sportCode: query.sportCode, from: query.from, to: query.to });
    await this.coach(id);
    const now = this.clock.now();
    const today = istDateOf(now);
    const from = q.from ?? today; const to = q.to ?? addDays(from, 13);
    if (to < from || (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > MAX_SLOT_DAYS) {
      throw new AppError('VALIDATION_FAILED', `Range must be 1-${MAX_SLOT_DAYS} days`, 400, [{ field: 'to', message: 'invalid range' }]);
    }
    const start = new Date(Math.max(now.getTime(), new Date(`${from}T00:00:00Z`).getTime() - IST_MS));
    const end = new Date(new Date(`${addDays(to, 1)}T00:00:00Z`).getTime() - IST_MS);
    const rows = await this.prisma.slots.findMany({ where: { coach_id: id, sport_code: q.sportCode, status: 'OPEN', starts_at: { gt: start, lt: end } }, orderBy: { starts_at: 'asc' } });
    return rows.map((s) => ({ id: s.id, sportCode: s.sport_code, venueId: s.venue_id, startsAt: s.starts_at.toISOString(), durationMin: s.duration_min, pricePaise: s.price_paise, status: s.status, repeatGroupId: s.repeat_group_id ?? null }));
  }

  async listReviews(id: string, query: Record<string, any>) {
    await this.coach(id);
    const { limit, cursor } = parsePage(query);
    const sport = query.sportCode ? String(query.sportCode) : undefined;
    const rows = await this.prisma.reviews.findMany({
      where: { coach_id: id, status: 'PUBLISHED', ...(sport ? { sport_code: sport } : {}),
        ...(cursor ? { OR: [{ created_at: { lt: new Date(cursor.t) } }, { created_at: new Date(cursor.t), id: { lt: String(cursor.id) } }] } : {}) },
      include: REVIEW_INCLUDE, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: limit + 1,
    });
    const page = buildPage(rows, limit, (r) => ({ t: r.created_at.toISOString(), id: r.id }));
    const where = { coach_id: id, status: 'PUBLISHED' as const, ...(sport ? { sport_code: sport } : {}) };
    const [agg, tagRows] = await Promise.all([
      this.prisma.reviews.aggregate({ where, _avg: { stars: true }, _count: true }),
      this.prisma.reviews.findMany({ where, select: { tags: true } }),
    ]);
    const tagCounts: Record<string, number> = {};
    for (const t of tagRows.flatMap((x) => x.tags)) tagCounts[t] = (tagCounts[t] ?? 0) + 1;
    const now = this.clock.now();
    return {
      items: page.items.map((r) => reviewDto(r, now)),
      summary: { avg: agg._avg.stars ? Math.round(agg._avg.stars * 100) / 100 : 0, count: agg._count, tagCounts },
      nextCursor: page.nextCursor,
    };
  }
}


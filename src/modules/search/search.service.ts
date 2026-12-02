import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { Clock } from '../../common/clock';
import { decodeCursor, encodeCursor } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import { seatsLeft } from '../../domain/seats';
import { haversineKm, sortCards, SortKey } from '../../domain/search-rank';
import { istDateOf, istTimeOf, isoWeekday } from '../../domain/time';
import { ReferenceService } from '../reference/reference.service';

const bool = z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]);
const num = z.coerce.number();
const querySchema = z.object({
  lat: num.min(-90).max(90), lng: num.min(-180).max(180),
  sportCode: z.string().optional(),
  radiusKm: z.coerce.number().refine((n) => [2, 5, 10, 20].includes(n), 'must be 2, 5, 10 or 20').default(10),
  q: z.string().trim().max(80).optional(),
  level: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'ELITE']).optional(),
  age: z.coerce.number().int().min(3).max(99).optional(),
  gender: z.enum(['OPEN', 'GIRLS', 'BOYS', 'WOMEN', 'MEN']).optional(),
  timeOfDay: z.enum(['MORNING', 'AFTERNOON', 'EVENING']).optional(),
  days: z.enum(['WEEKDAYS', 'WEEKEND']).optional(),
  venueType: z.string().max(40).optional(),
  mode: z.enum(['BATCH', 'ONE_ON_ONE']).optional(),
  feeMaxPaise: z.coerce.number().int().min(0).optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  trialOnly: bool.optional(),
  sort: z.enum(['RELEVANCE', 'DISTANCE', 'FEE_ASC', 'RATING']).default('RELEVANCE'),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
type Q = z.infer<typeof querySchema>;

const LIVE = ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'OFFERED'] as const;
const NEAREST_CITY_KM = 60;

interface Cand { coach_id: string; sport_code: string; headline: string | null; years_coaching: number; specialisations: string[]; min_age: number | null; max_age: number | null;
  display_name: string; photo_key: string | null; academy_name: string | null; venue_id: string; lat: number; lng: number; area: string | null; city_name: string; venue_type: string; dist: number }

const initials = (n: string) => n.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
const tod = (hhmm: string) => (hhmm < '12:00' ? 'MORNING' : hhmm < '16:00' ? 'AFTERNOON' : 'EVENING');

@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly reference: ReferenceService,
    @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  /** US-DISC-01: verified coach-sports near a point, filtered, ranked by BR-55 (or another sort), offset-cursor paginated. */
  /** `opts.coachIds` narrows the search to given coaches and skips BR-01 (used for saved coaches). */
  async searchCoaches(query: Record<string, any>, opts: { coachIds?: string[]; radiusKm?: number } = {}) {
    const q: Q = parse(querySchema, { ...query, ...(opts.radiusKm ? { radiusKm: 10 } : {}) });
    if (opts.radiusKm) q.radiusKm = opts.radiusKm; // internal callers may search wider than the public 2/5/10/20 steps
    const now = this.clock.now();

    // BR-01: hide sports that are not live in the city this search is in
    let sportFilter: Set<string> | null = null;
    const cities = await this.prisma.cities.findMany({ where: { is_active: true } });
    const nearest = cities.map((c) => ({ c, d: haversineKm(q.lat, q.lng, Number(c.lat), Number(c.lng)) })).sort((a, b) => a.d - b.d)[0];
    if (!opts.coachIds && nearest && nearest.d <= NEAREST_CITY_KM) sportFilter = await this.reference.availableSportCodes(nearest.c.id);
    if (q.sportCode && sportFilter && !sportFilter.has(q.sportCode)) return { items: [], nextCursor: null };

    const latDeg = q.radiusKm / 111; const lngDeg = q.radiusKm / (111 * Math.max(0.2, Math.cos((q.lat * Math.PI) / 180)));
    const sportSql = Prisma.sql`${q.sportCode ? Prisma.sql`AND cs.sport_code = ${q.sportCode}` : Prisma.empty} ${opts.coachIds ? Prisma.sql`AND cs.coach_id = ANY(${opts.coachIds}::uuid[])` : Prisma.empty}`;
    const cands = await this.prisma.$queryRaw<Cand[]>`
      SELECT * FROM (
        SELECT cs.coach_id::text AS coach_id, cs.sport_code, cs.headline, cs.years_coaching, cs.specialisations, cs.min_age, cs.max_age,
               c.display_name, c.photo_key, a.name AS academy_name,
               v.id::text AS venue_id, v.lat::float8 AS lat, v.lng::float8 AS lng, v.area, ci.name AS city_name, vs.venue_type,
               6371 * 2 * asin(least(1, sqrt(power(sin(radians(v.lat::float8 - ${q.lat}) / 2), 2)
                 + cos(radians(${q.lat})) * cos(radians(v.lat::float8)) * power(sin(radians(v.lng::float8 - ${q.lng}) / 2), 2)))) AS dist
        FROM coach_sports cs
        JOIN coaches c ON c.id = cs.coach_id
        JOIN users u ON u.id = c.user_id
        LEFT JOIN academies a ON a.id = c.academy_id
        JOIN venues v ON (v.owner_coach_id = c.id OR (v.academy_id IS NOT NULL AND v.academy_id = c.academy_id))
        JOIN venue_sports vs ON vs.venue_id = v.id AND vs.sport_code = cs.sport_code
        JOIN cities ci ON ci.id = v.city_id
        WHERE cs.status = 'VERIFIED' AND u.deleted_at IS NULL AND NOT u.is_suspended ${sportSql}
          AND v.lat BETWEEN ${q.lat - latDeg} AND ${q.lat + latDeg} AND v.lng BETWEEN ${q.lng - lngDeg} AND ${q.lng + lngDeg}
      ) t WHERE dist <= ${q.radiusKm}`;
    const rows = cands.filter((r) => !sportFilter || sportFilter.has(r.sport_code));
    if (!rows.length) return { items: [], nextCursor: null };

    const coachIds = [...new Set(rows.map((r) => r.coach_id))];
    const venueIds = [...new Set(rows.map((r) => r.venue_id))];
    const [batches, slots, ratings, scores] = await Promise.all([
      this.prisma.batches.findMany({ where: { coach_id: { in: coachIds }, status: 'ACTIVE', venue_id: { in: venueIds } } }),
      this.prisma.slots.findMany({ where: { coach_id: { in: coachIds }, status: 'OPEN', venue_id: { in: venueIds }, starts_at: { gt: now, lte: new Date(now.getTime() + 14 * 86_400_000) } } }),
      this.prisma.reviews.groupBy({ by: ['coach_id', 'sport_code'], where: { coach_id: { in: coachIds }, status: 'PUBLISHED' }, _avg: { stars: true }, _count: true }),
      this.prisma.coach_scores.findMany({ where: { coach_id: { in: coachIds } } }),
    ]);
    const batchIds = batches.map((b) => b.id);
    const [schedules, enrol] = await Promise.all([
      this.prisma.batch_schedule.findMany({ where: { batch_id: { in: batchIds } } }),
      this.prisma.enrolments.findMany({ where: { batch_id: { in: batchIds }, status: { in: [...LIVE] } }, select: { batch_id: true, status: true, hold_expires_at: true } }),
    ]);

    const venueTypeOf = new Map(rows.map((r) => [`${r.coach_id}|${r.sport_code}|${r.venue_id}`, r.venue_type]));
    const batchOnly = !!(q.level || q.gender || q.trialOnly);
    const wantBatches = q.mode !== 'ONE_ON_ONE'; const wantSlots = q.mode !== 'BATCH' && !batchOnly;

    const groups = new Map<string, Cand[]>();
    for (const r of rows) groups.set(`${r.coach_id}|${r.sport_code}`, [...(groups.get(`${r.coach_id}|${r.sport_code}`) ?? []), r]);

    const text = q.q?.toLowerCase();
    const cards: any[] = [];
    for (const [key, vrows] of groups) {
      const base = vrows[0];
      if (text && ![base.display_name, base.academy_name ?? '', base.headline ?? '', ...base.specialisations].some((x) => x.toLowerCase().includes(text))) continue;
      const rating = ratings.find((r) => r.coach_id === base.coach_id && r.sport_code === base.sport_code);
      const ratingAvg = rating?._avg.stars != null ? Math.round(Number(rating._avg.stars) * 10) / 10 : null;
      if (q.minRating != null && (ratingAvg == null || ratingAvg < q.minRating)) continue;

      const dist = (venueId: string) => vrows.find((v) => v.venue_id === venueId)!.dist;
      const mBatches = !wantBatches ? [] : batches.filter((b) => {
        if (b.coach_id !== base.coach_id || b.sport_code !== base.sport_code || !venueTypeOf.has(`${key}|${b.venue_id}`)) return false;
        if (q.level && b.level !== q.level) return false;
        if (q.age != null && (q.age < b.min_age || q.age > b.max_age)) return false;
        if (q.gender && b.gender !== q.gender) return false;
        if (q.feeMaxPaise != null && b.fee_paise > q.feeMaxPaise) return false;
        if (q.trialOnly && !b.trial_allowed) return false;
        if (q.venueType && venueTypeOf.get(`${key}|${b.venue_id}`) !== q.venueType) return false;
        const sched = schedules.filter((s) => s.batch_id === b.id);
        if (q.timeOfDay && !sched.some((s) => tod(s.start_time.toISOString().slice(11, 16)) === q.timeOfDay)) return false;
        if (q.days && !sched.some((s) => (q.days === 'WEEKDAYS' ? s.weekday <= 5 : s.weekday >= 6))) return false;
        return true;
      });
      const mSlots = !wantSlots ? [] : slots.filter((s) => {
        if (s.coach_id !== base.coach_id || s.sport_code !== base.sport_code || !venueTypeOf.has(`${key}|${s.venue_id}`)) return false;
        if (q.age != null && ((base.min_age != null && q.age < base.min_age) || (base.max_age != null && q.age > base.max_age))) return false;
        if (q.feeMaxPaise != null && s.price_paise > q.feeMaxPaise) return false;
        if (q.venueType && venueTypeOf.get(`${key}|${s.venue_id}`) !== q.venueType) return false;
        const ist = istTimeOf(s.starts_at); const wd = isoWeekday(istDateOf(s.starts_at));
        if (q.timeOfDay && tod(ist) !== q.timeOfDay) return false;
        if (q.days && (q.days === 'WEEKDAYS' ? wd > 5 : wd < 6)) return false;
        return true;
      });
      if (!mBatches.length && !mSlots.length) continue;

      const left = new Map(mBatches.map((b) => [b.id, seatsLeft(b.capacity, enrol.filter((e) => e.batch_id === b.id).map((e) => ({ status: e.status, holdExpiresAt: e.hold_expires_at })), now)]));
      const slotsWeek = mSlots.filter((s) => s.starts_at <= new Date(now.getTime() + 7 * 86_400_000));
      const hasAvailability = [...left.values()].some((n) => n > 0) || slotsWeek.length > 0;

      const venuesHit = [...new Set([...mBatches.map((b) => b.venue_id), ...mSlots.map((s) => s.venue_id)])];
      const nearestId = venuesHit.sort((a, b) => dist(a) - dist(b))[0];
      const nv = vrows.find((v) => v.venue_id === nearestId)!;

      let fromFee: number | null = null; let feeUnit: 'MONTH' | 'SESSION' | 'PACKAGE' = 'MONTH';
      if (mBatches.length) {
        const cheapest = [...mBatches].sort((a, b) => a.fee_paise - b.fee_paise)[0];
        fromFee = cheapest.fee_paise; feeUnit = cheapest.fee_type === 'MONTHLY' ? 'MONTH' : cheapest.fee_type === 'PACKAGE' ? 'PACKAGE' : 'SESSION';
      } else { fromFee = Math.min(...mSlots.map((s) => s.price_paise)); feeUnit = 'SESSION'; }

      let line: string; let tone: 'success' | 'warning' | 'info';
      const open = mBatches.filter((b) => (left.get(b.id) ?? 0) > 0).sort((a, b) => left.get(a.id)! - left.get(b.id)!)[0];
      if (open) { const n = left.get(open.id)!; line = `${n} seat${n === 1 ? '' : 's'} left in ${open.title}`; tone = n <= 3 ? 'warning' : 'success'; }
      else if (slotsWeek.length) { line = `${slotsWeek.length} 1-on-1 slot${slotsWeek.length === 1 ? '' : 's'} this week`; tone = 'success'; }
      else if (mBatches.length) { line = `Full · join waitlist for ${mBatches[0].title}`; tone = 'info'; }
      else { line = `${mSlots.length} 1-on-1 slot${mSlots.length === 1 ? '' : 's'} coming up`; tone = 'info'; }

      const sc = scores.find((s) => s.coach_id === base.coach_id && s.sport_code === base.sport_code);
      cards.push({
        coachId: base.coach_id, displayName: base.display_name, initials: initials(base.display_name),
        photoUrl: base.photo_key ? await this.storage.presignGet(base.photo_key) : null, verified: true, sportCode: base.sport_code,
        ...(base.headline ? { headline: base.headline } : {}), yearsCoaching: base.years_coaching,
        area: nv.area ? `${nv.area}, ${nv.city_name}` : nv.city_name, distanceKm: Math.round(dist(nearestId) * 10) / 10,
        ratingAvg, reviewCount: rating?._count ?? 0, coachScore: sc?.score ?? null, fromFeePaise: fromFee, feeUnit,
        availabilityLine: line, availabilityTone: tone,
        venuePins: vrows.map((v) => ({ venueId: v.venue_id, lat: v.lat, lng: v.lng })),
        // ranking inputs (stripped before returning)
        _rank: { coachScore: sc?.score ?? null, distanceKm: dist(nearestId), hasAvailability },
      });
    }

    const ranked = sortCards(cards.map((c) => ({ ...c, ...c._rank })), q.sort as SortKey);
    const offset = q.cursor ? Number(decodeCursor(q.cursor).o) || 0 : 0;
    const slice = ranked.slice(offset, offset + q.limit);
    const items = slice.map((c: any) => { const { _rank, hasAvailability: _h, distanceKm: _d, coachScore: _s, ...card } = c; return { ...card, distanceKm: c._rank.distanceKm === undefined ? card.distanceKm : Math.round(c._rank.distanceKm * 10) / 10, coachScore: c._rank.coachScore }; });
    return { items, nextCursor: offset + q.limit < ranked.length ? encodeCursor({ o: offset + q.limit }) : null };
  }
}


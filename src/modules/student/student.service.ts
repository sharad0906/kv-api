import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { buildPage, parsePage } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { seatsLeft } from '../../domain/seats';
import { EnrolmentsService } from '../enrolments/enrolments.service';
import { SearchService } from '../search/search.service';
import { dateStr } from '../me/presenters';

const LIVE = ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'OFFERED'] as const;
const sessionsQuery = z.object({ tab: z.enum(['UPCOMING', 'PAST']), playerId: z.string().uuid().optional() });
const favBody = z.object({ seatAlertBatchId: z.string().uuid().nullable().optional() }).optional();
const initials = (n: string) => n.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

@Injectable()
export class StudentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly search: SearchService,
    private readonly enrolments: EnrolmentsService,
    @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  private async mini(c: { id: string; display_name: string; photo_key: string | null }) {
    return { id: c.id, displayName: c.display_name, initials: initials(c.display_name), photoUrl: c.photo_key ? await this.storage.presignGet(c.photo_key) : null };
  }

  // ---------- /me/sessions ----------
  async sessions(user: AuthUser, query: Record<string, any>) {
    const q = parse(sessionsQuery, query);
    const { limit, cursor } = parsePage(query);
    const mine = await this.prisma.players.findMany({ where: { owner_user_id: user.id, deleted_at: null }, select: { id: true } });
    const ids = mine.map((p) => p.id);
    if (q.playerId && !ids.includes(q.playerId)) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const now = this.clock.now();
    const upcoming = q.tab === 'UPCOMING';
    const keyset = cursor?.t
      ? (upcoming
        ? { OR: [{ sessions: { starts_at: { gt: new Date(cursor.t) } } }, { sessions: { starts_at: new Date(cursor.t) }, session_id: { gt: String(cursor.s) } }] }
        : { OR: [{ sessions: { starts_at: { lt: new Date(cursor.t) } } }, { sessions: { starts_at: new Date(cursor.t) }, session_id: { lt: String(cursor.s) } }] })
      : {};
    const rows = await this.prisma.session_participants.findMany({
      where: { player_id: q.playerId ?? { in: ids }, sessions: upcoming ? { ends_at: { gt: now } } : { ends_at: { lte: now } }, ...keyset } as any,
      include: { players: true, bookings: true, sessions: { include: { venues: true, batches: true, coaches: true, attendance: true } } },
      orderBy: [{ sessions: { starts_at: upcoming ? 'asc' : 'desc' } }, { session_id: upcoming ? 'asc' : 'desc' }, { player_id: 'asc' }], take: limit + 1,
    });
    const page = buildPage(rows, limit, (r) => ({ t: r.sessions.starts_at.toISOString(), s: r.session_id }));
    return { items: await Promise.all(page.items.map((r) => this.sessionItem(r, now))), nextCursor: page.nextCursor };
  }

  private async sessionItem(r: any, now: Date) {
    const s = r.sessions;
    const att = s.attendance.find((a: any) => a.player_id === r.player_id);
    const startsIn = s.starts_at.getTime() - now.getTime();
    const bk = r.bookings;
    return {
      session: {
        id: s.id, kind: s.kind, batchId: s.batch_id, title: s.batches?.title ?? '1-on-1 session', sportCode: s.sport_code,
        venue: { id: s.venues.id, name: s.venues.name, lat: Number(s.venues.lat), lng: Number(s.venues.lng) },
        startsAt: s.starts_at.toISOString(), endsAt: s.ends_at.toISOString(), status: s.status, cancelReason: s.cancel_reason ?? null,
      },
      player: { id: r.players.id, displayName: `${r.players.first_name} ${r.players.last_name.charAt(0)}` },
      coach: await this.mini(s.coaches),
      attendance: att?.status ?? null,
      // BR-45: QR window runs 15 min before to 30 min after start
      canCheckIn: s.status === 'SCHEDULED' && !att && startsIn <= 15 * 60_000 && startsIn >= -30 * 60_000,
      bookingId: bk?.id ?? null,
      canCancel: !!bk && s.kind === 'ONE_ON_ONE' && bk.status === 'CONFIRMED' && s.status === 'SCHEDULED' && startsIn > 0,
    };
  }

  // ---------- /me/home ----------
  async home(user: AuthUser) {
    const now = this.clock.now();
    const players = await this.prisma.players.findMany({ where: { owner_user_id: user.id, deleted_at: null }, include: { player_sports: true }, orderBy: [{ is_self: 'desc' }, { created_at: 'asc' }] });
    const ids = players.map((p) => p.id);
    const next = ids.length ? await this.prisma.session_participants.findFirst({
      where: { player_id: { in: ids }, sessions: { ends_at: { gt: now }, status: 'SCHEDULED' } },
      include: { players: true, bookings: true, sessions: { include: { venues: true, batches: true, coaches: true, attendance: true } } },
      orderBy: [{ sessions: { starts_at: 'asc' } }, { session_id: 'asc' }],
    }) : null;
    const enrolSports = ids.length ? await this.prisma.enrolments.findMany({ where: { player_id: { in: ids }, status: { in: [...LIVE] } }, select: { batches: { select: { sport_code: true } } } }) : [];
    const sports = [...new Set([...players.flatMap((p) => p.player_sports.map((x) => x.sport_code)), ...enrolSports.map((e) => e.batches.sport_code)])];
    const assess = ids.length ? await this.prisma.assessments.findFirst({ where: { player_id: { in: ids } }, orderBy: { created_at: 'desc' }, include: { assessment_scores: true, coaches: true } }) : null;
    const renewals = ids.length ? await this.prisma.enrolments.findMany({ where: { player_id: { in: ids }, status: 'RENEWAL_DUE' }, select: { id: true }, orderBy: { cycle_end: 'asc' } }) : [];
    return {
      nextSession: next ? await this.sessionItem(next, now) : null,
      sports,
      latestAssessment: assess ? await this.assessmentDto(assess) : null,
      recommended: await this.recommended(user, sports[0]),
      renewalsDue: await Promise.all(renewals.map((r) => this.enrolments.dto(r.id))),
    };
  }

  private async assessmentDto(a: any) {
    const skills = await this.prisma.sport_skills.findMany({ where: { sport_code: a.sport_code } });
    const label = new Map(skills.map((k) => [k.code, k.label]));
    const prev = await this.prisma.assessments.findFirst({
      where: { player_id: a.player_id, sport_code: a.sport_code, coach_id: a.coach_id, period_month: { lt: a.period_month } }, orderBy: { period_month: 'desc' }, include: { assessment_scores: true },
    });
    return {
      id: a.id, sportCode: a.sport_code, coach: await this.mini(a.coaches), periodMonth: dateStr(a.period_month), createdAt: a.created_at.toISOString(), note: a.note ?? null,
      scores: a.assessment_scores.map((s: any) => {
        const before = prev?.assessment_scores.find((p) => p.skill_code === s.skill_code)?.score ?? null;
        return { skillCode: s.skill_code, label: label.get(s.skill_code) ?? s.skill_code, score: s.score, previous: before, delta: before == null ? null : s.score - before, isCustom: s.is_custom };
      }),
    };
  }

  private async cityOf(userId: string) {
    const u = await this.prisma.users.findUnique({ where: { id: userId }, include: { cities: true } });
    return u?.cities ?? (await this.prisma.cities.findFirst({ where: { is_active: true, name: 'Kochi' } })) ?? (await this.prisma.cities.findFirst({ where: { is_active: true }, orderBy: { name: 'asc' } })); // Kochi is the default city
  }

  /** Top 5 for the first sport near the user's city (S27). */
  private async recommended(user: AuthUser, sportCode?: string) {
    const city = await this.cityOf(user.id);
    if (!city || !sportCode) return [];
    const res = await this.search.searchCoaches({ lat: Number(city.lat), lng: Number(city.lng), sportCode, limit: 5 }, { radiusKm: 50 });
    return res.items;
  }

  // ---------- favourites ----------
  async listFavourites(user: AuthUser) {
    const favs = await this.prisma.favourites.findMany({ where: { user_id: user.id }, orderBy: { created_at: 'desc' } });
    if (!favs.length) return [];
    const city = await this.cityOf(user.id);
    const coachIds = favs.map((f) => f.coach_id);
    const found = city ? (await this.search.searchCoaches({ lat: Number(city.lat), lng: Number(city.lng), limit: 50, sort: 'DISTANCE' }, { coachIds, radiusKm: 100 })).items : [];
    const out: any[] = [];
    for (const f of favs) {
      const card = found.find((c: any) => c.coachId === f.coach_id);
      out.push(card ?? (await this.fallbackCard(f.coach_id)));
    }
    return out;
  }

  /** A saved coach with nothing bookable right now (or outside the radius) still shows as a card. */
  private async fallbackCard(coachId: string) {
    const c = await this.prisma.coaches.findUniqueOrThrow({ where: { id: coachId }, include: { coach_sports: true, venues: { include: { cities: true }, take: 3 } } });
    const sport = c.coach_sports.find((s) => s.status === 'VERIFIED') ?? c.coach_sports[0];
    const rating = sport ? await this.prisma.reviews.aggregate({ where: { coach_id: coachId, sport_code: sport.sport_code, status: 'PUBLISHED' }, _avg: { stars: true }, _count: true }) : null;
    const score = sport ? await this.prisma.coach_scores.findUnique({ where: { coach_id_sport_code: { coach_id: coachId, sport_code: sport.sport_code } } }) : null;
    const v = c.venues[0];
    return {
      coachId, displayName: c.display_name, initials: initials(c.display_name), photoUrl: c.photo_key ? await this.storage.presignGet(c.photo_key) : null,
      verified: sport?.status === 'VERIFIED', sportCode: sport?.sport_code ?? null, ...(sport?.headline ? { headline: sport.headline } : {}),
      yearsCoaching: sport?.years_coaching ?? 0, area: v ? (v.area ? `${v.area}, ${v.cities.name}` : v.cities.name) : '', distanceKm: 0,
      ratingAvg: rating?._avg.stars != null ? Math.round(Number(rating._avg.stars) * 10) / 10 : null, reviewCount: rating?._count ?? 0, coachScore: score?.score ?? null,
      fromFeePaise: 0, feeUnit: 'MONTH', availabilityLine: 'No openings right now', availabilityTone: 'info',
      venuePins: c.venues.map((x) => ({ venueId: x.id, lat: Number(x.lat), lng: Number(x.lng) })),
    };
  }

  async saveFavourite(user: AuthUser, coachId: string, body: unknown) {
    const b = parse(favBody, body ?? {}) ?? {};
    const coach = await this.prisma.coaches.findUnique({ where: { id: coachId } });
    if (!coach) throw new AppError('NOT_FOUND', 'Coach not found', 404);
    const alert: string | null | undefined = b.seatAlertBatchId;
    if (alert) {
      const batch = await this.prisma.batches.findUnique({ where: { id: alert } });
      if (!batch || batch.coach_id !== coachId || batch.status !== 'ACTIVE') throw new AppError('VALIDATION_FAILED', 'Batch not found for this coach', 422, [{ field: 'seatAlertBatchId', message: 'unknown or inactive batch for this coach' }]);
      const rows = await this.prisma.enrolments.findMany({ where: { batch_id: alert, status: { in: [...LIVE] } }, select: { status: true, hold_expires_at: true } });
      if (seatsLeft(batch.capacity, rows.map((r) => ({ status: r.status, holdExpiresAt: r.hold_expires_at })), this.clock.now()) > 0) {
        throw new AppError('VALIDATION_FAILED', 'This batch still has seats', 422, [{ field: 'seatAlertBatchId', message: 'seat alerts are for full batches' }]);
      }
    }
    await this.prisma.favourites.upsert({
      where: { user_id_coach_id: { user_id: user.id, coach_id: coachId } },
      update: alert === undefined ? {} : { seat_alert_batch_id: alert },
      create: { user_id: user.id, coach_id: coachId, seat_alert_batch_id: alert ?? null, created_at: this.clock.now() },
    });
  }

  async removeFavourite(user: AuthUser, coachId: string) {
    await this.prisma.favourites.deleteMany({ where: { user_id: user.id, coach_id: coachId } });
  }
}

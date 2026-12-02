import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { AppConfig } from '../../common/app-config.service';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { buildPage, encodeCursor, PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { addMonths, DAY_MS, istDateOf, istToUtc } from '../../domain/time';
import { AssessmentsService } from '../assessments/assessments.service';
import { statementLink } from '../payments/statement-link';
import { PlayersService } from '../players/players.service';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const istMonthRange = (ym: string) => ({ from: istToUtc(`${ym}-01`, '00:00'), to: istToUtc(addMonths(`${ym}-01`, 1), '00:00') });

@Injectable()
export class CoachDashboardService {
  constructor(
    private readonly prisma: PrismaService, private readonly clock: Clock, private readonly cfg: AppConfig, private readonly players: PlayersService,
    private readonly assessments: AssessmentsService, @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  private async coachOf(user: AuthUser) {
    const c = await this.prisma.coaches.findUnique({ where: { user_id: user.id } });
    if (!c) throw new AppError('FORBIDDEN', 'Coach profile required', 403);
    return c;
  }

  /** gross/commission/refunds for payments captured in an IST month (refunds counted when processed in that month) */
  private async money(coachId: string, ym: string) {
    const { from, to } = istMonthRange(ym);
    const [pay, ref] = await Promise.all([
      this.prisma.payments.aggregate({ where: { coach_id: coachId, captured_at: { gte: from, lt: to } }, _sum: { amount_paise: true, commission_paise: true } }),
      this.prisma.refunds.aggregate({ where: { status: 'PROCESSED', updated_at: { gte: from, lt: to }, payments: { coach_id: coachId } }, _sum: { approved_paise: true } }),
    ]);
    return { gross: pay._sum.amount_paise ?? 0, commission: pay._sum.commission_paise ?? 0, refunds: ref._sum.approved_paise ?? 0 };
  }

  // ---------- US-DASH-01 ----------
  async dashboard(user: AuthUser, sportCode?: string) {
    const coach = await this.coachOf(user);
    const now = this.clock.now(); const today = istDateOf(now); const ym = today.slice(0, 7);
    const sports = await this.prisma.coach_sports.findMany({ where: { coach_id: coach.id }, orderBy: [{ status: 'asc' }, { sport_code: 'asc' }] });
    const primary = sportCode ?? (sports.find((s) => s.status === 'VERIFIED') ?? sports[0])?.sport_code ?? null;
    if (sportCode && !sports.some((s) => s.sport_code === sportCode)) throw new AppError('VALIDATION_FAILED', 'You do not coach this sport', 422, [{ field: 'sportCode', message: 'not on your profile' }]);
    const dayStart = istToUtc(today, '00:00'); const dayEnd = new Date(dayStart.getTime() + DAY_MS);
    const [cur, prev, payout, batches, seatRows, enquiries, score, sessions, due, user0] = await Promise.all([
      this.money(coach.id, ym), this.money(coach.id, addMonths(`${ym}-01`, -1).slice(0, 7)),
      this.prisma.payouts.findFirst({ where: { coach_id: coach.id, status: { in: ['PENDING', 'APPROVED', 'PROCESSING'] }, scheduled_for: { gte: new Date(`${today}T00:00:00Z`) } }, orderBy: { scheduled_for: 'asc' } }),
      this.prisma.batches.findMany({ where: { coach_id: coach.id, status: 'ACTIVE' }, select: { id: true, capacity: true } }),
      this.prisma.enrolments.groupBy({ by: ['batch_id'], where: { status: { in: ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT'] }, batches: { coach_id: coach.id, status: 'ACTIVE' } }, _count: true }),
      this.prisma.chat_threads.count({ where: { coach_id: coach.id, started_by_user_id: { not: user.id }, created_at: { gte: new Date(now.getTime() - 7 * DAY_MS) } } }),
      primary ? this.prisma.coach_scores.findUnique({ where: { coach_id_sport_code: { coach_id: coach.id, sport_code: primary } } }) : null,
      this.prisma.sessions.findMany({
        where: { coach_id: coach.id, starts_at: { gte: dayStart, lt: dayEnd }, status: { not: 'CANCELLED' } }, orderBy: { starts_at: 'asc' },
        include: { venues: true, batches: true, session_participants: { include: { players: true } }, attendance: true },
      }),
      this.assessments.dueFor(coach.id),
      this.prisma.users.findUnique({ where: { id: user.id } }),
    ]);
    const enrolled = seatRows.reduce((a, r) => a + r._count, 0); const capacity = batches.reduce((a, b) => a + b.capacity, 0);
    const name = (coach.display_name || user0?.name || '').trim();
    return {
      greetingName: name.split(/\s+/)[0] || name,
      collectedThisMonthPaise: cur.gross,
      changeVsLastMonthPct: prev.gross > 0 ? Math.round(((cur.gross - prev.gross) / prev.gross) * 100) : 0,
      nextPayout: payout ? { amountPaise: payout.net_paise, date: payout.scheduled_for.toISOString().slice(0, 10) } : null,
      occupancyPct: capacity ? Math.min(100, Math.round((enrolled / capacity) * 100)) : 0,
      newEnquiries7d: enquiries,
      coachScore: score?.score ?? null,
      ...(primary ? { sportCode: primary } : {}),
      today: sessions.map((s) => {
        const one = s.kind === 'ONE_ON_ONE' ? s.session_participants[0]?.players : null;
        return {
          session: {
            id: s.id, kind: s.kind, batchId: s.batch_id, title: s.batches?.title ?? '1-on-1 session', sportCode: s.sport_code,
            venue: { id: s.venues.id, name: s.venues.name, lat: Number(s.venues.lat), lng: Number(s.venues.lng) },
            startsAt: s.starts_at.toISOString(), endsAt: s.ends_at.toISOString(), status: s.status, cancelReason: s.cancel_reason ?? null,
          },
          isLive: s.starts_at <= now && now < s.ends_at,
          checkedIn: s.attendance.filter((a) => a.status === 'PRESENT').length,
          expected: s.session_participants.length,
          oneOnOnePlayer: one ? `${one.first_name} ${one.last_name.charAt(0)}` : null,
          isTrial: s.session_participants.some((p) => p.is_trial),
        };
      }),
      assessmentsDue: due.length,
    };
  }

  // ---------- US-DASH-03 ----------
  private async attendancePct(coachId: string, playerId: string, now: Date) {
    const rows = await this.prisma.attendance.groupBy({
      by: ['status'], where: { player_id: playerId, status: { in: ['PRESENT', 'ABSENT'] }, sessions: { coach_id: coachId, starts_at: { gte: new Date(now.getTime() - 30 * DAY_MS), lte: now } } }, _count: true,
    });
    const present = rows.find((r) => r.status === 'PRESENT')?._count ?? 0; const absent = rows.find((r) => r.status === 'ABSENT')?._count ?? 0;
    return present + absent ? Math.round((present / (present + absent)) * 100) : null;
  }

  private async studentRows(coachId: string, f: { sportCode?: string; batchId?: string; status?: string }) {
    const now = this.clock.now();
    const rows: { playerId: string; sportCode: string; batchTitle: string | null; status: string | null; name: string }[] = [];
    if (!f.status || f.status !== 'TRIAL') {
      const enr = await this.prisma.enrolments.findMany({
        where: { status: f.status ? (f.status as any) : { in: ['ACTIVE', 'RENEWAL_DUE', 'LAPSED'] }, batches: { coach_id: coachId, ...(f.sportCode ? { sport_code: f.sportCode } : {}) }, ...(f.batchId ? { batch_id: f.batchId } : {}) },
        include: { players: true, batches: { select: { title: true, sport_code: true } } },
      });
      for (const e of enr) rows.push({ playerId: e.player_id, sportCode: e.batches.sport_code, batchTitle: e.batches.title, status: e.status, name: `${e.players.first_name} ${e.players.last_name}` });
    }
    if (!f.status || f.status === 'TRIAL') {
      const trials = await this.prisma.bookings.findMany({
        where: {
          coach_id: coachId, type: 'TRIAL', status: { in: ['CONFIRMED', 'COMPLETED', 'NO_SHOW'] }, created_at: { gte: new Date(now.getTime() - 180 * DAY_MS) },
          sessions: { ...(f.sportCode ? { sport_code: f.sportCode } : {}), ...(f.batchId ? { batch_id: f.batchId } : {}) },
        },
        include: { players: true, sessions: { include: { batches: { select: { title: true } } } } },
      });
      const enrolled = new Set(rows.map((r) => `${r.playerId}:${r.sportCode}`));
      for (const t of trials) if (!enrolled.has(`${t.player_id}:${t.sessions!.sport_code}`)) rows.push({ playerId: t.player_id, sportCode: t.sessions!.sport_code, batchTitle: t.sessions!.batches?.title ?? null, status: 'TRIAL', name: `${t.players.first_name} ${t.players.last_name}` });
    }
    const seen = new Set<string>();
    return rows.filter((r) => { const k = `${r.playerId}:${r.sportCode}:${r.batchTitle}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => a.name.localeCompare(b.name) || a.playerId.localeCompare(b.playerId) || (a.batchTitle ?? '').localeCompare(b.batchTitle ?? ''));
  }

  private async toStudents(coachId: string, rows: { playerId: string; sportCode: string; batchTitle: string | null; status: string | null }[]) {
    if (!rows.length) return [];
    const now = this.clock.now();
    const ids = [...new Set(rows.map((r) => r.playerId))];
    const pl = await this.prisma.players.findMany({ where: { id: { in: ids } }, include: { cities: true, player_sports: true } });
    const dtos = new Map((await this.players.dtos(pl)).map((d: any) => [d.id, PlayersService.coachView(d)]));
    const owned = new Map(pl.map((p) => [p.id, p.is_self]));
    const last = await this.prisma.assessments.groupBy({ by: ['player_id', 'sport_code'], where: { coach_id: coachId, player_id: { in: ids } }, _max: { updated_at: true } });
    return Promise.all(rows.map(async (r) => ({
      player: dtos.get(r.playerId), sportCode: r.sportCode, batchTitle: r.batchTitle,
      enrolmentStatus: r.status === 'TRIAL' ? null : r.status,
      attendancePct30d: await this.attendancePct(coachId, r.playerId, now),
      lastAssessmentAt: last.find((l) => l.player_id === r.playerId && l.sport_code === r.sportCode)?._max.updated_at?.toISOString() ?? null,
      parentChatAvailable: owned.get(r.playerId) === false, // BR-42: a child is reached through the parent account
    })));
  }

  async students(user: AuthUser, q: Record<string, any>, page: PageParams) {
    const coach = await this.coachOf(user);
    if (q.status && !['ACTIVE', 'RENEWAL_DUE', 'LAPSED', 'TRIAL'].includes(q.status)) throw new AppError('VALIDATION_FAILED', 'Invalid status', 400, [{ field: 'status', message: 'ACTIVE, RENEWAL_DUE, LAPSED or TRIAL' }]);
    const rows = await this.studentRows(coach.id, { sportCode: q.sportCode, batchId: q.batchId, status: q.status });
    const offset = page.cursor?.o ? Number(page.cursor.o) : 0;
    const slice = rows.slice(offset, offset + page.limit);
    return { items: await this.toStudents(coach.id, slice), nextCursor: offset + page.limit < rows.length ? encodeCursor({ o: offset + page.limit }) : null };
  }

  async assessmentsDue(user: AuthUser) {
    const coach = await this.coachOf(user);
    const due = await this.assessments.dueFor(coach.id);
    return this.toStudents(coach.id, due.map((d) => ({ playerId: d.playerId, sportCode: d.sportCode, batchTitle: d.batchTitle, status: d.status })));
  }

  // ---------- US-DASH-02 ----------
  async earnings(user: AuthUser, month: unknown) {
    const ym = parse(monthSchema, month);
    const coach = await this.coachOf(user);
    const [m, gstPct, freeDays] = await Promise.all([this.money(coach.id, ym), this.cfg.get<number>('GST_ON_COMMISSION_PCT', 18), this.cfg.get<number>('COMMISSION_FREE_DAYS', 90)]);
    const gst = Math.round((m.commission * gstPct) / 100);
    const freeUntil = coach.first_verified_at ? istDateOf(new Date(coach.first_verified_at.getTime() + freeDays * DAY_MS)) : null;
    return {
      month: ym, grossPaise: m.gross, commissionPaise: m.commission, gstOnCommissionPaise: gst, refundsPaise: m.refunds, netPaise: m.gross - m.commission - gst - m.refunds,
      commissionFreeUntil: freeUntil && freeUntil >= istDateOf(this.clock.now()) ? freeUntil : null,
    };
  }

  async payouts(user: AuthUser, page: PageParams) {
    const coach = await this.coachOf(user);
    const c = page.cursor;
    const rows = await this.prisma.payouts.findMany({
      where: { coach_id: coach.id, ...(c ? { OR: [{ scheduled_for: { lt: new Date(c.d) } }, { scheduled_for: new Date(c.d), id: { lt: c.id } }] } : {}) },
      orderBy: [{ scheduled_for: 'desc' }, { id: 'desc' }], take: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, (r) => ({ d: r.scheduled_for.toISOString(), id: r.id }));
    return {
      items: await Promise.all(p.items.map(async (r) => ({
        id: r.id, periodStart: r.period_start.toISOString().slice(0, 10), periodEnd: r.period_end.toISOString().slice(0, 10), netPaise: r.net_paise, status: r.status,
        scheduledFor: r.scheduled_for.toISOString().slice(0, 10), paidAt: r.paid_at ? r.paid_at.toISOString() : null,
        statementUrl: r.statement_key ? statementLink(r.id, this.clock.now().getTime()) : null,
      }))),
      nextCursor: p.nextCursor,
    };
  }
}

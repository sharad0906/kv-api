import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { buildPage, PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { istDateOf } from '../../domain/time';
import { NotificationsService } from '../notifications/notifications.service';
import { PlayersService } from '../players/players.service';
import { BadgesService } from './badges.service';
import { RatingsService } from './ratings.service';

const inputSchema = z.object({
  playerId: z.string().uuid(), sportCode: z.string().min(2).max(40), batchId: z.string().uuid().optional(),
  scores: z.array(z.object({ skillCode: z.string().min(1).max(60), score: z.number().int().min(1).max(10) })).min(1).max(40),
  note: z.string().trim().max(300).optional(),
});

@Injectable()
export class AssessmentsService {
  constructor(
    private readonly prisma: PrismaService, private readonly clock: Clock, private readonly players: PlayersService,
    private readonly ratings: RatingsService, private readonly badges: BadgesService, private readonly notifications: NotificationsService,
  ) {}

  private async coachOf(user: AuthUser) {
    const c = await this.prisma.coaches.findUnique({ where: { user_id: user.id } });
    if (!c) throw new AppError('FORBIDDEN', 'Coach profile required', 403);
    return c;
  }

  /** BR-47 first day of the current IST month, as a Date at UTC midnight (DATE column) */
  private monthStart(): Date { return new Date(`${istDateOf(this.clock.now()).slice(0, 7)}-01T00:00:00Z`); }

  private async dto(a: any, coachMini: any) {
    const prevA = await this.prisma.assessments.findFirst({
      where: { player_id: a.player_id, sport_code: a.sport_code, OR: [{ period_month: { lt: a.period_month } }, { period_month: a.period_month, created_at: { lt: a.created_at }, id: { not: a.id } }] },
      orderBy: [{ period_month: 'desc' }, { updated_at: 'desc' }], include: { assessment_scores: true },
    });
    const prev = new Map((prevA?.assessment_scores ?? []).map((s) => [s.skill_code, s.score]));
    const [skills, batch] = await Promise.all([
      this.prisma.sport_skills.findMany({ where: { sport_code: a.sport_code } }),
      a.batch_id ? this.prisma.batches.findUnique({ where: { id: a.batch_id }, select: { custom_skills: true } }) : null,
    ]);
    const labels = new Map<string, string>(skills.map((s) => [s.code, s.label]));
    for (const c of ((batch?.custom_skills as any[]) ?? [])) labels.set(c.code, c.label);
    const order = new Map(skills.map((s) => [s.code, s.sort_order]));
    const scores = [...a.assessment_scores].sort((x: any, y: any) => (order.get(x.skill_code) ?? 999) - (order.get(y.skill_code) ?? 999) || x.skill_code.localeCompare(y.skill_code)).map((s: any) => ({
      skillCode: s.skill_code, label: labels.get(s.skill_code) ?? s.skill_code, score: s.score,
      previous: prev.get(s.skill_code) ?? null, delta: prev.has(s.skill_code) ? s.score - prev.get(s.skill_code)! : null, isCustom: s.is_custom,
    }));
    return { id: a.id, sportCode: a.sport_code, coach: coachMini, periodMonth: a.period_month.toISOString().slice(0, 10), createdAt: a.created_at.toISOString(), note: a.note ?? null, scores };
  }

  private async coachMini(coach: any) {
    return { id: coach.id, displayName: coach.display_name, initials: coach.display_name.split(/\s+/).filter(Boolean).slice(0, 2).map((w: string) => w[0].toUpperCase()).join(''), photoUrl: null as string | null };
  }

  async create(user: AuthUser, raw: unknown) {
    const b = parse(inputSchema, raw);
    const coach = await this.coachOf(user);
    const player = await this.prisma.players.findFirst({ where: { id: b.playerId, deleted_at: null } });
    if (!player || !(await this.players.coachHasRelationship(coach.id, player.id))) throw new AppError('NOT_FOUND', 'Player not found', 404); // BR-03
    if (!(await this.prisma.coach_sports.findUnique({ where: { coach_id_sport_code: { coach_id: coach.id, sport_code: b.sportCode } } }))) throw new AppError('VALIDATION_FAILED', 'You do not coach this sport', 422, [{ field: 'sportCode', message: 'not on your profile' }]);
    let custom: { code: string; label: string }[] = [];
    if (b.batchId) {
      const batch = await this.prisma.batches.findFirst({ where: { id: b.batchId, coach_id: coach.id, sport_code: b.sportCode } });
      if (!batch) throw new AppError('VALIDATION_FAILED', 'Batch not found for this sport', 422, [{ field: 'batchId', message: 'unknown batch' }]);
      custom = ((batch.custom_skills as any[]) ?? []).map((c) => ({ code: c.code, label: c.label }));
    }
    const skills = await this.prisma.sport_skills.findMany({ where: { sport_code: b.sportCode, active: true } });
    const tmpl = new Map(skills.map((s) => [s.code, s])); const cust = new Set(custom.map((c) => c.code));
    const errors: { field: string; message: string }[] = []; const seen = new Set<string>();
    for (const s of b.scores) {
      if (seen.has(s.skillCode)) errors.push({ field: 'scores.skillCode', message: `${s.skillCode} given twice` });
      seen.add(s.skillCode);
      if (!tmpl.has(s.skillCode) && !cust.has(s.skillCode)) errors.push({ field: 'scores.skillCode', message: `${s.skillCode} is not a skill of this sport or batch` });
    }
    for (const s of skills) if (!s.optional && !seen.has(s.code)) errors.push({ field: 'scores', message: `${s.code} is required` });
    if (errors.length) throw new AppError('VALIDATION_FAILED', 'Invalid assessment', 422, errors);

    const month = this.monthStart(); const now = this.clock.now();
    const key = { player_id_sport_code_coach_id_period_month: { player_id: player.id, sport_code: b.sportCode, coach_id: coach.id, period_month: month } };
    const existing = await this.prisma.assessments.findUnique({ where: key });
    const id = existing?.id ?? newId();
    await this.prisma.$transaction(async (tx) => {
      if (existing) {
        await tx.assessments.update({ where: { id }, data: { note: b.note ?? null, batch_id: b.batchId ?? existing.batch_id, updated_at: now } });
        await tx.assessment_scores.deleteMany({ where: { assessment_id: id } });
      } else {
        await tx.assessments.create({ data: { id, player_id: player.id, coach_id: coach.id, sport_code: b.sportCode, batch_id: b.batchId ?? null, period_month: month, note: b.note ?? null, created_at: now, updated_at: now } });
      }
      await tx.assessment_scores.createMany({ data: b.scores.map((s) => ({ assessment_id: id, skill_code: s.skillCode, score: s.score, is_custom: !tmpl.has(s.skillCode) })) });
    });
    await this.ratings.recompute(player.id, b.sportCode);
    await this.badges.evaluate(player.id, b.sportCode);
    await this.notifications.notify({
      userId: player.owner_user_id, event: 'ASSESSMENT_NEW', title: `${player.first_name} has a new assessment`, body: `${coach.display_name} shared the latest skill scores.`,
      deepLink: `khelveer://players/${player.id}/sports/${b.sportCode}`,
    }).catch(() => undefined);
    return this.dto(await this.prisma.assessments.findUniqueOrThrow({ where: { id }, include: { assessment_scores: true } }), await this.coachMini(coach));
  }

  async list(user: AuthUser, playerId: string, sportCode: string | undefined, page: PageParams) {
    if (!sportCode) throw new AppError('VALIDATION_FAILED', 'sportCode is required', 400, [{ field: 'sportCode', message: 'required' }]);
    await this.players.access(user, playerId);
    const c = page.cursor;
    const rows = await this.prisma.assessments.findMany({
      where: {
        player_id: playerId, sport_code: sportCode,
        ...(c ? { OR: [{ period_month: { lt: new Date(c.m) } }, { period_month: new Date(c.m), id: { lt: c.id } }] } : {}),
      },
      orderBy: [{ period_month: 'desc' }, { id: 'desc' }], take: page.limit + 1, include: { assessment_scores: true, coaches: true },
    });
    const p = buildPage(rows, page.limit, (r) => ({ m: r.period_month.toISOString(), id: r.id }));
    return { items: await Promise.all(p.items.map(async (a) => this.dto(a, await this.coachMini(a.coaches)))), nextCursor: p.nextCursor };
  }

  /** latest assessment dto for the summary */
  async latestDto(playerId: string, sportCode: string) {
    const a = await this.prisma.assessments.findFirst({ where: { player_id: playerId, sport_code: sportCode }, orderBy: [{ period_month: 'desc' }, { updated_at: 'desc' }], include: { assessment_scores: true, coaches: true } });
    return a ? this.dto(a, await this.coachMini(a.coaches)) : null;
  }

  /** US-ASSESS-02: players with an ACTIVE enrolment, >=4 attended sessions in that sport, no assessment by this coach this month. */
  async dueFor(coachId: string): Promise<{ playerId: string; sportCode: string; batchTitle: string; status: string }[]> {
    const month = this.monthStart();
    const enr = await this.prisma.enrolments.findMany({ where: { status: { in: ['ACTIVE', 'RENEWAL_DUE'] }, batches: { coach_id: coachId } }, include: { batches: { select: { sport_code: true, title: true } } } });
    const out: { playerId: string; sportCode: string; batchTitle: string; status: string }[] = []; const seen = new Set<string>();
    for (const e of enr) {
      const k = `${e.player_id}:${e.batches.sport_code}`; if (seen.has(k)) continue; seen.add(k);
      const [done, attended] = await Promise.all([
        this.prisma.assessments.count({ where: { player_id: e.player_id, sport_code: e.batches.sport_code, coach_id: coachId, period_month: month } }),
        this.ratings.attendedCount(e.player_id, e.batches.sport_code),
      ]);
      if (!done && attended >= 4) out.push({ playerId: e.player_id, sportCode: e.batches.sport_code, batchTitle: e.batches.title, status: e.status });
    }
    return out;
  }
}

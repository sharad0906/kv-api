import { buildPage, PageParams } from '../../common/pagination';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Hooks } from '../../common/hooks';
import { AppConfig } from '../../common/app-config.service';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { AppError } from '../../common/problem';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import { seatsLeft } from '../../domain/seats';
import { scheduleLabel, scheduleSelfOverlap } from '../../domain/sessions-gen';
import { addDays, istDateOf } from '../../domain/time';
import { CoachService } from '../coach/coach.service';
import { VenuesService } from '../venues/venues.service';
import { SessionsService } from './sessions.service';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date');
const scheduleEntry = z.object({
  weekday: z.number().int().min(1).max(7),
  startTime: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, 'Use HH:MM (IST)'),
  durationMin: z.number().int().min(30).max(240),
});
const batchBase = z.object({
  sportCode: z.string().min(1),
  venueId: z.string().uuid(),
  title: z.string().trim().min(1).max(40),
  level: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'ELITE']),
  minAge: z.number().int().min(3).max(90),
  maxAge: z.number().int().min(3).max(99),
  gender: z.enum(['OPEN', 'GIRLS', 'BOYS', 'WOMEN', 'MEN']),
  schedule: z.array(scheduleEntry).min(1).max(7),
  capacity: z.number().int().min(1).max(60),
  feeType: z.enum(['MONTHLY', 'PER_SESSION', 'PACKAGE']),
  feePaise: z.number().int().min(0).max(5_000_000),
  packageSessions: z.number().int().min(1).max(200).optional(),
  packageValidDays: z.number().int().min(1).max(730).optional(),
  quarterlyEnabled: z.boolean().optional(),
  quarterlyDiscountPct: z.number().int().min(0).max(30).optional(),
  trialAllowed: z.boolean().optional(),
  trialFeePaise: z.number().int().min(0).max(5_000_000).optional(),
  customSkills: z.array(z.object({ code: z.string().regex(/^[A-Z0-9_]{2,30}$/).optional(), label: z.string().trim().min(1).max(24) })).max(3).optional(),
  startDate: date,
  endDate: date.optional(),
  status: z.enum(['DRAFT', 'ACTIVE']).optional(),
});
const createSchema = batchBase;
const patchSchema = batchBase.partial();
const statusSchema = z.object({ status: z.enum(['ACTIVE', 'PAUSED', 'CLOSED']), endDate: date.optional(), reason: z.string().trim().max(300).optional() });
const sessionsQuery = z.object({ from: date.optional(), to: date.optional() });

const slug = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24) || 'SKILL';

@Injectable()
export class BatchesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly coach: CoachService,
    private readonly venues: VenuesService,
    private readonly sessions: SessionsService,
  ) {}

  private fail(errors: { field: string; message: string }[], detail = 'Batch validation failed'): never {
    throw new AppError('VALIDATION_FAILED', detail, 422, errors);
  }

  /** Cross-field rules of BR-15 / BR-13 that a plain schema cannot express. */
  private crossChecks(b: z.infer<typeof batchBase>) {
    const e: { field: string; message: string }[] = [];
    if (b.maxAge < b.minAge) e.push({ field: 'maxAge', message: 'maxAge must be >= minAge' });
    if (b.endDate && b.endDate < b.startDate) e.push({ field: 'endDate', message: 'endDate must be on or after startDate' });
    const overlap = scheduleSelfOverlap(b.schedule);
    if (overlap) e.push({ field: 'schedule', message: overlap });
    if (b.feeType === 'PACKAGE' && (!b.packageSessions || !b.packageValidDays)) {
      e.push({ field: 'packageSessions', message: 'packageSessions and packageValidDays are required for PACKAGE fees' });
    }
    if (b.quarterlyEnabled && b.feeType !== 'MONTHLY') e.push({ field: 'quarterlyEnabled', message: 'quarterly plan needs a MONTHLY fee' });
    if (b.customSkills) {
      const codes = b.customSkills.map((s) => s.code ?? `CUSTOM_${slug(s.label)}`);
      if (new Set(codes).size !== codes.length) e.push({ field: 'customSkills', message: 'duplicate custom skill' });
    }
    if (e.length) this.fail(e);
  }

  /** BR-41: a batch open to under-18s can only be published by a police-verified coach. */
  private assertMinorsAllowed(coach: { police_verified: boolean }, minAge: number) {
    if (minAge < 18 && !coach.police_verified) {
      throw new AppError('POLICE_VERIFICATION_REQUIRED', 'Batches open to players under 18 need a police verification certificate approved by KhelVeer', 422,
        [{ field: 'minAge', message: 'police verification required for under-18 batches' }]);
    }
  }

  private async assertCoachSport(coachId: string, sportCode: string) {
    if (!(await this.prisma.coach_sports.findUnique({ where: { coach_id_sport_code: { coach_id: coachId, sport_code: sportCode } } }))) {
      this.fail([{ field: 'sportCode', message: 'add this sport to your coach profile first' }]);
    }
  }

  async create(user: AuthUser, body: unknown) {
    const b = parse(createSchema, body);
    this.crossChecks(b);
    const coach = await this.coach.coachOf(user.id);
    await this.assertCoachSport(coach.id, b.sportCode);
    await this.coach.assertVenueForSport(coach, b.venueId, b.sportCode);
    const status = b.status ?? 'DRAFT';
    if (status === 'ACTIVE') this.assertMinorsAllowed(coach, b.minAge);
    const id = newId();
    const now = this.clock.now();
    await this.prisma.$transaction([
      this.prisma.batches.create({ data: {
        id, coach_id: coach.id, sport_code: b.sportCode, venue_id: b.venueId, title: b.title, level: b.level, min_age: b.minAge, max_age: b.maxAge,
        gender: b.gender, capacity: b.capacity, fee_type: b.feeType, fee_paise: b.feePaise, package_sessions: b.packageSessions ?? null,
        package_valid_days: b.packageValidDays ?? null, quarterly_enabled: b.quarterlyEnabled ?? false, quarterly_discount_pct: b.quarterlyDiscountPct ?? 0,
        trial_allowed: b.trialAllowed ?? true, trial_fee_paise: b.trialFeePaise ?? 0,
        custom_skills: (b.customSkills ?? []).map((s) => ({ code: s.code ?? `CUSTOM_${slug(s.label)}`, label: s.label })),
        start_date: new Date(`${b.startDate}T00:00:00Z`), end_date: b.endDate ? new Date(`${b.endDate}T00:00:00Z`) : null,
        status, created_at: now, updated_at: now,
      } }),
      this.prisma.batch_schedule.createMany({ data: b.schedule.map((s) => ({ id: newId(), batch_id: id, weekday: s.weekday, start_time: new Date(`1970-01-01T${s.startTime}:00Z`), duration_min: s.durationMin })) }),
    ]);
    if (status === 'ACTIVE') await this.sessions.generateForBatch(id);
    return this.dto(id);
  }

  private async owned(user: AuthUser, id: string) {
    const coach = await this.coach.coachOf(user.id);
    const b = await this.prisma.batches.findUnique({ where: { id } });
    if (!b) throw new AppError('NOT_FOUND', 'Batch not found', 404);
    if (b.coach_id !== coach.id) throw new AppError('FORBIDDEN', 'This is not your batch', 403);
    return { batch: b, coach };
  }

  async update(user: AuthUser, id: string, body: unknown) {
    const b = parse(patchSchema, body);
    const { batch, coach } = await this.owned(user, id);
    if (batch.status === 'CLOSED') throw new AppError('CONFLICT', 'A closed batch cannot be edited', 409);
    const cur = await this.sessions.scheduleOf(id);
    const merged = {
      sportCode: b.sportCode ?? batch.sport_code, venueId: b.venueId ?? batch.venue_id, title: b.title ?? batch.title, level: b.level ?? batch.level,
      minAge: b.minAge ?? batch.min_age, maxAge: b.maxAge ?? batch.max_age, gender: b.gender ?? batch.gender, schedule: b.schedule ?? cur,
      capacity: b.capacity ?? batch.capacity, feeType: b.feeType ?? batch.fee_type, feePaise: b.feePaise ?? batch.fee_paise,
      packageSessions: b.packageSessions ?? batch.package_sessions ?? undefined, packageValidDays: b.packageValidDays ?? batch.package_valid_days ?? undefined,
      quarterlyEnabled: b.quarterlyEnabled ?? batch.quarterly_enabled, quarterlyDiscountPct: b.quarterlyDiscountPct ?? batch.quarterly_discount_pct,
      trialAllowed: b.trialAllowed ?? batch.trial_allowed, trialFeePaise: b.trialFeePaise ?? batch.trial_fee_paise,
      customSkills: b.customSkills ?? (batch.custom_skills as any[]),
      startDate: b.startDate ?? istDateOf(batch.start_date), endDate: b.endDate ?? (batch.end_date ? istDateOf(batch.end_date) : undefined),
    } as z.infer<typeof batchBase>;
    this.crossChecks(merged);
    if (b.status === 'DRAFT' && batch.status !== 'DRAFT') throw new AppError('CONFLICT', 'Use POST /batches/{id}/status to pause or close', 409);
    if (merged.sportCode !== batch.sport_code && batch.status !== 'DRAFT') this.fail([{ field: 'sportCode', message: 'sport cannot change after publishing' }]);
    if (merged.sportCode !== batch.sport_code) await this.assertCoachSport(coach.id, merged.sportCode);
    if (merged.venueId !== batch.venue_id || merged.sportCode !== batch.sport_code) await this.coach.assertVenueForSport(coach, merged.venueId, merged.sportCode);
    const publishing = b.status === 'ACTIVE' && batch.status === 'DRAFT';
    if (publishing || batch.status === 'ACTIVE') this.assertMinorsAllowed(coach, merged.minAge);
    const enrolledCount = await this.prisma.enrolments.count({ where: { batch_id: id, status: { in: ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'OFFERED'] } } });
    if (merged.capacity < enrolledCount) this.fail([{ field: 'capacity', message: `capacity cannot go below current enrolments (${enrolledCount})` }]);

    const scheduleChanged = !!b.schedule && JSON.stringify([...b.schedule].sort(cmp)) !== JSON.stringify([...cur].sort(cmp));
    const ops: any[] = [this.prisma.batches.update({ where: { id }, data: {
      sport_code: merged.sportCode, venue_id: merged.venueId, title: merged.title, level: merged.level, min_age: merged.minAge, max_age: merged.maxAge,
      gender: merged.gender, capacity: merged.capacity, fee_type: merged.feeType, fee_paise: merged.feePaise, // fee applies from the next cycle: enrolments snapshot the fee when they renew
      package_sessions: merged.packageSessions ?? null, package_valid_days: merged.packageValidDays ?? null,
      quarterly_enabled: merged.quarterlyEnabled, quarterly_discount_pct: merged.quarterlyDiscountPct, trial_allowed: merged.trialAllowed,
      trial_fee_paise: merged.trialFeePaise,
      custom_skills: merged.customSkills!.map((s) => ({ code: s.code ?? `CUSTOM_${slug(s.label)}`, label: s.label })),
      start_date: new Date(`${merged.startDate}T00:00:00Z`), end_date: merged.endDate ? new Date(`${merged.endDate}T00:00:00Z`) : null,
      status: publishing ? 'ACTIVE' : undefined, updated_at: this.clock.now(),
    } })];
    if (scheduleChanged) {
      ops.push(this.prisma.batch_schedule.deleteMany({ where: { batch_id: id } }));
      ops.push(this.prisma.batch_schedule.createMany({ data: merged.schedule.map((s) => ({ id: newId(), batch_id: id, weekday: s.weekday, start_time: new Date(`1970-01-01T${s.startTime}:00Z`), duration_min: s.durationMin })) }));
    }
    await this.prisma.$transaction(ops);
    if (publishing || batch.status === 'ACTIVE') await this.sessions.generateForBatch(id, { regenerate: scheduleChanged || !!b.startDate || !!b.endDate });
    return this.dto(id);
  }

  /** DRAFT->ACTIVE publish, ACTIVE<->PAUSED, ACTIVE|PAUSED|DRAFT->CLOSED (needs endDate; future sessions after it are cancelled). */
  async setStatus(user: AuthUser, id: string, body: unknown) {
    const s = parse(statusSchema, body);
    const { batch, coach } = await this.owned(user, id);
    const ok: Record<string, string[]> = { DRAFT: ['ACTIVE', 'CLOSED'], ACTIVE: ['PAUSED', 'CLOSED'], PAUSED: ['ACTIVE', 'CLOSED'], CLOSED: [] };
    if (!ok[batch.status].includes(s.status)) throw new AppError('CONFLICT', `Cannot move a ${batch.status} batch to ${s.status}`, 409);
    const now = this.clock.now();
    if (s.status === 'ACTIVE') this.assertMinorsAllowed(coach, batch.min_age);
    if (s.status === 'CLOSED') {
      if (!s.endDate) this.fail([{ field: 'endDate', message: 'closing a batch requires an end date' }], 'endDate required');
      if (s.endDate < istDateOf(now)) this.fail([{ field: 'endDate', message: 'endDate cannot be in the past' }], 'endDate invalid');
      if (s.endDate < istDateOf(batch.start_date)) this.fail([{ field: 'endDate', message: 'endDate must be on or after startDate' }], 'endDate invalid');
    }
    await this.prisma.batches.update({
      where: { id },
      data: { status: s.status, updated_at: now, ...(s.status === 'CLOSED' ? { end_date: new Date(`${s.endDate}T00:00:00Z`) } : {}) },
    });
    await this.prisma.audit_log.create({ data: { actor_user_id: user.id, action: `BATCH_${s.status}`, entity_type: 'batch', entity_id: id, before: { status: batch.status }, after: { status: s.status, reason: s.reason ?? null }, created_at: now } });
    if (s.status === 'ACTIVE') await this.sessions.generateForBatch(id);
    if (s.status === 'CLOSED') {
      const cutoff = new Date(new Date(`${addDays(s.endDate!, 1)}T00:00:00Z`).getTime() - 330 * 60_000); // first instant after endDate (IST)
      const late = await this.prisma.sessions.findMany({ where: { batch_id: id, status: 'SCHEDULED', starts_at: { gte: cutoff } }, select: { id: true } });
      await this.sessions.cancelSessions(late.map((x) => x.id), s.reason ?? 'Batch closed');
      await Hooks.emit('batch.closed', id); // BR-38: refund the unused portion automatically (BE-26)
    }
    return this.dto(id);
  }

  async get(user: AuthUser, id: string) {
    const b = await this.prisma.batches.findUnique({ where: { id }, include: { coaches: true } });
    if (!b) throw new AppError('NOT_FOUND', 'Batch not found', 404);
    if (b.status === 'DRAFT' && b.coaches.user_id !== user.id) throw new AppError('NOT_FOUND', 'Batch not found', 404);
    return this.dto(id);
  }

  async listForCoach(user: AuthUser, status?: string) {
    const st = status ? parse(z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'CLOSED']), status) : undefined;
    const coach = await this.coach.coachOf(user.id);
    const rows = await this.prisma.batches.findMany({ where: { coach_id: coach.id, ...(st ? { status: st } : {}) }, orderBy: { created_at: 'desc' }, select: { id: true } });
    return Promise.all(rows.map((r) => this.dto(r.id)));
  }

  /** Batches run by the academy's member coaches, newest first (keyset on created_at,id). */
  async listForAcademy(academyId: string, page: PageParams) {
    const c = page.cursor;
    const rows = await this.prisma.batches.findMany({
      where: { coaches: { academy_id: academyId }, ...(c ? { OR: [{ created_at: { lt: new Date(c.d) } }, { created_at: new Date(c.d), id: { lt: c.id } }] } : {}) },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: page.limit + 1, select: { id: true, created_at: true },
    });
    const p = buildPage(rows, page.limit, (r) => ({ d: r.created_at.toISOString(), id: r.id }));
    return { items: await Promise.all(p.items.map((r) => this.dto(r.id))), nextCursor: p.nextCursor };
  }

  /** Upcoming sessions (S17 trial booking). Default window: today .. +8 weeks. */
  async listSessions(user: AuthUser, id: string, query: Record<string, any>) {
    const q = parse(sessionsQuery, { from: query.from, to: query.to });
    const b = await this.get(user, id);
    const today = istDateOf(this.clock.now());
    const from = q.from ?? today; const to = q.to ?? addDays(today, 56);
    if (to < from) this.fail([{ field: 'to', message: 'to must be on or after from' }], 'Invalid range');
    const rows = await this.prisma.sessions.findMany({
      where: { batch_id: id, starts_at: { gte: new Date(new Date(`${from}T00:00:00Z`).getTime() - 330 * 60_000), lt: new Date(new Date(`${addDays(to, 1)}T00:00:00Z`).getTime() - 330 * 60_000) } },
      include: { venues: true }, orderBy: { starts_at: 'asc' },
    });
    return rows.map((s) => ({
      id: s.id, kind: s.kind, batchId: s.batch_id, title: b.title, sportCode: s.sport_code,
      venue: { id: s.venues.id, name: s.venues.name, lat: Number(s.venues.lat), lng: Number(s.venues.lng) },
      startsAt: s.starts_at.toISOString(), endsAt: s.ends_at.toISOString(), status: s.status, cancelReason: s.cancel_reason ?? null,
      seatsLeftForTrial: b.status === 'ACTIVE' && (b as any).trialAllowed !== false ? b.seatsLeft : 0,
    }));
  }

  async dto(id: string) {
    const b = await this.prisma.batches.findUniqueOrThrow({ where: { id }, include: { coaches: true } });
    const now = this.clock.now();
    const [schedule, enrol, waitlist, venue] = await Promise.all([
      this.sessions.scheduleOf(id),
      this.prisma.enrolments.findMany({ where: { batch_id: id, status: { in: ['ACTIVE', 'RENEWAL_DUE', 'PENDING_PAYMENT', 'OFFERED'] } }, select: { status: true, hold_expires_at: true } }),
      this.prisma.enrolments.count({ where: { batch_id: id, status: 'WAITLISTED' } }),
      this.venues.get(b.venue_id),
    ]);
    const rows = enrol.map((e) => ({ status: e.status, holdExpiresAt: e.hold_expires_at }));
    const left = seatsLeft(b.capacity, rows, now);
    const c = b.coaches;
    return {
      id: b.id, sportCode: b.sport_code, venueId: b.venue_id, title: b.title, level: b.level, minAge: b.min_age, maxAge: b.max_age, gender: b.gender,
      schedule, capacity: b.capacity, feeType: b.fee_type, feePaise: b.fee_paise,
      ...(b.package_sessions != null ? { packageSessions: b.package_sessions } : {}), ...(b.package_valid_days != null ? { packageValidDays: b.package_valid_days } : {}),
      quarterlyEnabled: b.quarterly_enabled, quarterlyDiscountPct: b.quarterly_discount_pct, trialAllowed: b.trial_allowed, trialFeePaise: b.trial_fee_paise,
      customSkills: b.custom_skills, startDate: istDateOf(b.start_date), ...(b.end_date ? { endDate: istDateOf(b.end_date) } : {}),
      status: b.status,
      coach: { id: c.id, displayName: c.display_name, initials: c.display_name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase(), photoUrl: null },
      venue, scheduleLabel: scheduleLabel(schedule),
      enrolledCount: rows.length, seatsLeft: left, waitlistCount: waitlist,
      ...(b.quarterly_enabled && b.fee_type === 'MONTHLY' ? { quarterlyPricePaise: Math.round(b.fee_paise * 3 * (100 - b.quarterly_discount_pct) / 100) } : {}),
    };
  }
}

const cmp = (a: any, b: any) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime);

import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { buildPage, PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { RedisService } from '../../common/redis.service';
import { parse } from '../../common/validation';
import { hasProfanity } from '../../domain/profanity';
import { NotificationsService } from '../notifications/notifications.service';
import { REVIEW_INCLUDE, reviewDto } from './review.presenter';

const TAGS = ['PUNCTUAL', 'TECHNICAL', 'MOTIVATING', 'SAFE', 'GOOD_WITH_KIDS', 'VALUE_FOR_MONEY'] as const;
const MIN_ATTENDED = 4; const EDIT_DAYS = 7;
const tagsSchema = z.array(z.enum(TAGS)).max(6).transform((t) => [...new Set(t)]);
const createSchema = z.object({ enrolmentId: z.string().uuid(), stars: z.number().int().min(1).max(5), tags: tagsSchema.optional(), body: z.string().trim().max(500).optional() });
const patchSchema = z.object({ stars: z.number().int().min(1).max(5).optional(), tags: tagsSchema.optional(), body: z.string().trim().max(500).optional() });
const replySchema = z.object({ body: z.string().trim().min(1).max(300) });
const moderateSchema = z.object({ status: z.enum(['PUBLISHED', 'FLAGGED', 'HIDDEN']), note: z.string().trim().max(500).optional() });
const resolveSchema = z.object({ status: z.enum(['ACTIONED', 'DISMISSED']), note: z.string().trim().max(500).optional() });

@Injectable()
export class ReviewsService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly notifications: NotificationsService, private readonly redis: RedisService) {}

  private load(id: string) { return this.prisma.reviews.findUnique({ where: { id }, include: REVIEW_INCLUDE }); }

  /** sessions of the enrolment's batch the player attended */
  attended(playerId: string, batchId: string) {
    return this.prisma.attendance.count({ where: { player_id: playerId, status: 'PRESENT', sessions: { batch_id: batchId } } });
  }

  async create(user: AuthUser, raw: unknown) {
    const b = parse(createSchema, raw);
    const e = await this.prisma.enrolments.findUnique({ where: { id: b.enrolmentId }, include: { players: true, batches: true } });
    if (!e || e.players.owner_user_id !== user.id) throw new AppError('NOT_FOUND', 'Enrolment not found', 404); // a parent reviews for a child (BR-30)
    if (await this.prisma.reviews.count({ where: { enrolment_id: e.id } })) throw new AppError('CONFLICT', 'You already reviewed this enrolment. Edit the review instead.', 409);
    const attended = await this.attended(e.player_id, e.batch_id);
    if (attended < MIN_ATTENDED) throw new AppError('VALIDATION_FAILED', `Reviews open after ${MIN_ATTENDED} attended sessions (${attended} so far)`, 422, [{ field: 'enrolmentId', message: `needs ${MIN_ATTENDED} attended sessions` }]);
    const now = this.clock.now();
    const flagged = hasProfanity(b.body);
    const r = await this.prisma.reviews.create({
      data: {
        id: newId(), coach_id: e.batches.coach_id, sport_code: e.batches.sport_code, player_id: e.player_id, author_user_id: user.id, enrolment_id: e.id,
        stars: b.stars, tags: b.tags ?? [], body: b.body || null, status: flagged ? 'FLAGGED' : 'PUBLISHED', editable_until: new Date(now.getTime() + EDIT_DAYS * 86_400_000), created_at: now,
      },
      include: REVIEW_INCLUDE,
    });
    return reviewDto(r, now);
  }

  async edit(user: AuthUser, id: string, raw: unknown) {
    const b = parse(patchSchema, raw);
    const r = await this.load(id);
    if (!r || r.author_user_id !== user.id) throw new AppError('NOT_FOUND', 'Review not found', 404);
    const now = this.clock.now();
    if (now > r.editable_until) throw new AppError('CONFLICT', 'Reviews can be edited for 7 days only', 409);
    const body = b.body !== undefined ? (b.body || null) : r.body;
    // an edit that trips the filter goes back to the admin queue; hidden stays hidden; flagged stays flagged until an admin approves
    const status = r.status === 'PUBLISHED' && hasProfanity(body) ? 'FLAGGED' : r.status;
    const u = await this.prisma.reviews.update({ where: { id }, data: { stars: b.stars ?? r.stars, tags: b.tags ?? r.tags, body, status }, include: REVIEW_INCLUDE });
    return reviewDto(u, now);
  }

  async reply(user: AuthUser, id: string, raw: unknown) {
    const b = parse(replySchema, raw);
    const coach = await this.prisma.coaches.findUnique({ where: { user_id: user.id } });
    const r = await this.load(id);
    if (!coach || !r || r.coach_id !== coach.id || r.status === 'HIDDEN') throw new AppError('NOT_FOUND', 'Review not found', 404);
    if (hasProfanity(b.body)) throw new AppError('VALIDATION_FAILED', 'Please keep replies respectful', 422, [{ field: 'body', message: 'contains language we do not allow' }]);
    const done = await this.prisma.reviews.updateMany({ where: { id, coach_reply: null }, data: { coach_reply: b.body } });
    if (!done.count) throw new AppError('CONFLICT', 'You already replied to this review', 409);
    return reviewDto(await this.load(id), this.clock.now());
  }

  // ---------- admin ----------
  async adminList(status: string | undefined, page: PageParams) {
    if (status && !['PUBLISHED', 'FLAGGED', 'HIDDEN'].includes(status)) throw new AppError('VALIDATION_FAILED', 'Invalid status', 400, [{ field: 'status', message: 'PUBLISHED, FLAGGED or HIDDEN' }]);
    const c = page.cursor;
    const rows = await this.prisma.reviews.findMany({
      where: { ...(status ? { status: status as any } : {}), ...(c ? { OR: [{ created_at: { lt: new Date(c.t) } }, { created_at: new Date(c.t), id: { lt: c.id } }] } : {}) },
      include: REVIEW_INCLUDE, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, (r) => ({ t: r.created_at.toISOString(), id: r.id }));
    const now = this.clock.now();
    return { items: p.items.map((r) => reviewDto(r, now)), nextCursor: p.nextCursor };
  }

  async moderate(admin: AuthUser, id: string, raw: unknown) {
    const b = parse(moderateSchema, raw);
    const r = await this.load(id);
    if (!r) throw new AppError('NOT_FOUND', 'Review not found', 404);
    const now = this.clock.now();
    await this.prisma.$transaction([
      this.prisma.reviews.update({ where: { id }, data: { status: b.status } }),
      this.prisma.audit_log.create({ data: { actor_user_id: admin.id, action: 'REVIEW_MODERATED', entity_type: 'review', entity_id: id, before: { status: r.status } as any, after: { status: b.status, note: b.note ?? null } as any, created_at: now } }),
      // reports against this review are closed by the decision
      this.prisma.reports.updateMany({ where: { target_type: 'REVIEW', target_id: id, status: 'OPEN' }, data: { status: b.status === 'HIDDEN' ? 'ACTIONED' : 'DISMISSED', resolution_note: b.note ?? null } }),
    ]);
    return reviewDto(await this.load(id), now);
  }

  async adminReports(status: string | undefined) {
    if (status && !['OPEN', 'ACTIONED', 'DISMISSED'].includes(status)) throw new AppError('VALIDATION_FAILED', 'Invalid status', 400, [{ field: 'status', message: 'OPEN, ACTIONED or DISMISSED' }]);
    const rows = await this.prisma.reports.findMany({ where: status ? { status: status as any } : {}, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 200 });
    return rows.map((r) => ({ id: r.id, targetType: r.target_type, targetId: r.target_id, reason: r.reason, status: r.status, createdAt: r.created_at.toISOString() }));
  }

  async resolveReport(admin: AuthUser, id: string, raw: unknown) {
    const b = parse(resolveSchema, raw);
    const r = await this.prisma.reports.findUnique({ where: { id } });
    if (!r) throw new AppError('NOT_FOUND', 'Report not found', 404);
    if (r.status !== 'OPEN') throw new AppError('CONFLICT', 'Report already resolved', 409);
    const now = this.clock.now();
    const u = await this.prisma.reports.update({ where: { id }, data: { status: b.status, resolution_note: b.note ?? null } });
    await this.prisma.audit_log.create({ data: { actor_user_id: admin.id, action: 'REPORT_RESOLVED', entity_type: 'report', entity_id: id, after: { status: b.status, note: b.note ?? null } as any, created_at: now } });
    return { id: u.id, targetType: u.target_type, targetId: u.target_id, reason: u.reason, status: u.status, createdAt: u.created_at.toISOString() };
  }

  /** US-REVIEW-01 job: one push + inbox card per enrolment once the player has attended 4 sessions and has not reviewed. */
  async promptDue(opts: { batchId?: string } = {}) {
    const rows = await this.prisma.$queryRaw<{ id: string; owner: string; player: string; batch: string; coach: string }[]>`
      SELECT e.id, p.owner_user_id AS owner, p.first_name AS player, b.title AS batch, c.display_name AS coach
      FROM enrolments e
      JOIN players p ON p.id = e.player_id
      JOIN batches b ON b.id = e.batch_id
      JOIN coaches c ON c.id = b.coach_id
      WHERE e.status IN ('ACTIVE', 'RENEWAL_DUE')
        AND (${opts.batchId ?? null}::uuid IS NULL OR e.batch_id = ${opts.batchId ?? null}::uuid)
        AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.enrolment_id = e.id)
        AND (SELECT count(*) FROM attendance a JOIN sessions s ON s.id = a.session_id WHERE a.player_id = e.player_id AND a.status = 'PRESENT' AND s.batch_id = e.batch_id) >= ${MIN_ATTENDED}`;
    let n = 0;
    for (const r of rows) {
      if ((await this.redis.client.set(`rvprompt:${r.id}`, '1', 'EX', 90 * 86400, 'NX')) !== 'OK') continue;
      await this.notifications.notify({ userId: r.owner, event: 'REVIEW_PROMPT', title: `How is ${r.player}'s coaching going?`, body: `Rate ${r.coach} after ${MIN_ATTENDED} sessions in ${r.batch}.`, deepLink: `khelveer://review/${r.id}` }).catch(() => undefined);
      n++;
    }
    return n;
  }
}

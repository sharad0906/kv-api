import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { AppError } from '../../common/problem';
import { buildPage, parsePage } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import { CoachService } from '../coach/coach.service';
import { NotificationsService } from '../notifications/notifications.service';

const SLA_HOURS = 48;
const statusSchema = z.enum(['DRAFT', 'SUBMITTED', 'VERIFIED', 'REJECTED', 'SUSPENDED']);
const decisionSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT', 'REQUEST_INFO', 'SUSPEND']),
  reason: z.string().trim().min(3).max(500).optional(),
  policeVerified: z.boolean().optional(),
  verifiedCredentialIds: z.array(z.string().uuid()).max(30).optional(),
});

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly coach: CoachService,
    private readonly notifications: NotificationsService,
    @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  /** A01 queue: coach-sports by status (default SUBMITTED), oldest submission first. */
  async listVerifications(query: Record<string, any>) {
    const status = parse(statusSchema, query.status ?? 'SUBMITTED');
    const { limit, cursor } = parsePage(query);
    const after = cursor?.t && cursor?.k
      ? Prisma.sql`AND (COALESCE(a.created_at, cs.created_at), cs.coach_id::text || ':' || cs.sport_code) > (${new Date(cursor.t)}::timestamptz, ${String(cursor.k)})`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<{ coach_id: string; sport_code: string; submitted_at: Date }[]>`
      SELECT cs.coach_id::text AS coach_id, cs.sport_code, COALESCE(a.created_at, cs.created_at) AS submitted_at
      FROM coach_sports cs
      LEFT JOIN LATERAL (
        SELECT created_at FROM audit_log
        WHERE action = 'COACH_SPORT_SUBMITTED' AND entity_type = 'coach_sport' AND entity_id = cs.coach_id::text || ':' || cs.sport_code
        ORDER BY id DESC LIMIT 1) a ON true
      WHERE cs.status = ${status}::verification_status ${after}
      ORDER BY 3 ASC, cs.coach_id::text || ':' || cs.sport_code ASC
      LIMIT ${limit + 1}`;
    const page = buildPage(rows, limit, (r) => ({ t: r.submitted_at.toISOString(), k: `${r.coach_id}:${r.sport_code}` }));
    const now = this.clock.now().getTime();
    const items = await Promise.all(page.items.map(async (r) => {
      const docs = await this.prisma.credentials.findMany({ where: { coach_id: r.coach_id, OR: [{ sport_code: r.sport_code }, { sport_code: null }] }, orderBy: { created_at: 'asc' } });
      return {
        coach: await this.coach.self(r.coach_id),
        sportCode: r.sport_code,
        submittedAt: r.submitted_at.toISOString(),
        slaHoursLeft: SLA_HOURS - Math.floor((now - r.submitted_at.getTime()) / 3_600_000),
        documents: await Promise.all(docs.map(async (d) => ({ credentialId: d.id, type: d.type, url: await this.storage.presignGet(d.file_key, 900) }))),
      };
    }));
    return { items, nextCursor: page.nextCursor };
  }

  /**
   * PRD §6.1 transitions. APPROVE: SUBMITTED|SUSPENDED -> VERIFIED. REJECT: SUBMITTED -> REJECTED. SUSPEND: VERIFIED -> SUSPENDED.
   * REQUEST_INFO: SUBMITTED -> DRAFT with the note in rejection_reason (coach edits and resubmits).
   */
  async decide(admin: AuthUser, coachId: string, sportCode: string, body: unknown) {
    const b = parse(decisionSchema, body);
    if (b.decision !== 'APPROVE' && !b.reason) {
      throw new AppError('VALIDATION_FAILED', 'A reason is required', 422, [{ field: 'reason', message: 'required for this decision' }]);
    }
    const cs = await this.prisma.coach_sports.findUnique({ where: { coach_id_sport_code: { coach_id: coachId, sport_code: sportCode } }, include: { coaches: true } });
    if (!cs) throw new AppError('NOT_FOUND', 'Coach sport not found', 404);
    const allowed: Record<string, string[]> = {
      APPROVE: ['SUBMITTED', 'SUSPENDED'], REJECT: ['SUBMITTED'], REQUEST_INFO: ['SUBMITTED'], SUSPEND: ['VERIFIED'],
    };
    if (!allowed[b.decision].includes(cs.status)) {
      throw new AppError('CONFLICT', `${b.decision} is not allowed from ${cs.status}`, 409);
    }
    if (b.verifiedCredentialIds?.length) {
      const n = await this.prisma.credentials.count({ where: { id: { in: b.verifiedCredentialIds }, coach_id: coachId } });
      if (n !== new Set(b.verifiedCredentialIds).size) throw new AppError('VALIDATION_FAILED', 'Unknown credential for this coach', 422, [{ field: 'verifiedCredentialIds', message: 'not this coach\'s credential' }]);
    }
    const now = this.clock.now();
    const next = { APPROVE: 'VERIFIED', REJECT: 'REJECTED', REQUEST_INFO: 'DRAFT', SUSPEND: 'SUSPENDED' }[b.decision] as 'VERIFIED' | 'REJECTED' | 'DRAFT' | 'SUSPENDED';
    const ops: Prisma.PrismaPromise<any>[] = [
      this.prisma.coach_sports.update({
        where: { coach_id_sport_code: { coach_id: coachId, sport_code: sportCode } },
        data: { status: next, rejection_reason: b.decision === 'APPROVE' ? null : b.reason!, verified_at: next === 'VERIFIED' ? now : cs.verified_at },
      }),
      this.prisma.audit_log.create({ data: {
        actor_user_id: admin.id, action: { APPROVE: 'COACH_VERIFIED', REJECT: 'COACH_REJECTED', REQUEST_INFO: 'COACH_INFO_REQUESTED', SUSPEND: 'COACH_SUSPENDED' }[b.decision]!,
        entity_type: 'coach_sport', entity_id: `${coachId}:${sportCode}`,
        before: { status: cs.status }, after: { status: next, reason: b.reason ?? null, policeVerified: b.policeVerified ?? null }, created_at: now,
      } }),
    ];
    if (b.decision === 'APPROVE') {
      if (!cs.coaches.first_verified_at || b.policeVerified !== undefined) {
        // first_verified_at starts the BR-37 commission-free window; set once, never moved
        ops.push(this.prisma.coaches.update({ where: { id: coachId }, data: {
          first_verified_at: cs.coaches.first_verified_at ?? now,
          ...(b.policeVerified !== undefined ? { police_verified: b.policeVerified } : {}),
        } }));
      }
      if (b.verifiedCredentialIds?.length) ops.push(this.prisma.credentials.updateMany({ where: { id: { in: b.verifiedCredentialIds }, coach_id: coachId }, data: { verified: true } }));
    }
    await this.prisma.$transaction(ops);

    const sport = await this.prisma.sports.findUnique({ where: { code: sportCode } });
    const label = sport?.name ?? sportCode;
    const msg = {
      APPROVE: { event: 'COACH_VERIFIED', title: `You are verified for ${label}`, body: 'Your batches can now appear in search and take bookings.' },
      REJECT: { event: 'COACH_REJECTED', title: `${label} verification was not approved`, body: b.reason ?? '' },
      REQUEST_INFO: { event: 'COACH_INFO_REQUESTED', title: `More information needed for ${label}`, body: b.reason ?? '' },
      SUSPEND: { event: 'COACH_SUSPENDED', title: `${label} coaching is suspended`, body: b.reason ?? '' },
    }[b.decision];
    await this.notifications.notify({ userId: cs.coaches.user_id, ...msg, deepLink: `khelveer://coach/verification/${sportCode}` });
    return this.coach.sportDto(coachId, sportCode);
  }
}

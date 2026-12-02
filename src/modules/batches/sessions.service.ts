import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/app-config.service';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PrismaService } from '../../common/prisma.service';
import { generateSessions, ScheduleEntry } from '../../domain/sessions-gen';
import { istDateOf, overlaps } from '../../domain/time';
import { NotificationsService } from '../notifications/notifications.service';

const hhmm = (d: Date) => d.toISOString().slice(11, 16); // TIME columns come back as 1970-01-01T HH:MM Z

@Injectable()
export class SessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly notifications: NotificationsService,
  ) {}

  async scheduleOf(batchId: string): Promise<ScheduleEntry[]> {
    const rows = await this.prisma.batch_schedule.findMany({ where: { batch_id: batchId }, orderBy: [{ weekday: 'asc' }, { start_time: 'asc' }] });
    return rows.map((r) => ({ weekday: r.weekday, startTime: hhmm(r.start_time), durationMin: r.duration_min }));
  }

  /**
   * BR-16 (idempotent): bring the batch's future sessions in line with its weekly pattern for the next 8 weeks.
   * Creates missing sessions; with `regenerate` also removes future sessions that no longer match the pattern
   * (deleted when nobody is expected and nothing was marked, otherwise cancelled). Past sessions are never touched.
   * Sessions inside a coach time-off block are not created.
   */
  async generateForBatch(batchId: string, opts: { regenerate?: boolean } = {}) {
    const b = await this.prisma.batches.findUnique({ where: { id: batchId } });
    if (!b || b.status !== 'ACTIVE') return { created: 0, removed: 0, cancelled: 0 };
    const now = this.clock.now();
    const weeks = await this.cfg.get<number>('SESSION_GENERATION_WEEKS', 8);
    const schedule = await this.scheduleOf(batchId);
    const wanted = generateSessions(schedule, istDateOf(b.start_date), b.end_date ? istDateOf(b.end_date) : null, now, weeks);
    const off = await this.prisma.coach_time_off.findMany({
      where: { coach_id: b.coach_id, ends_at: { gt: now }, OR: [{ venue_id: null }, { venue_id: b.venue_id }] },
    });
    const allowed = wanted.filter((w) => !off.some((o) => overlaps(w.startsAt, w.endsAt, o.starts_at, o.ends_at)));

    let removed = 0; let cancelled = 0;
    if (opts.regenerate) {
      const keep = new Set(wanted.map((w) => `${w.startsAt.getTime()}:${w.endsAt.getTime()}`));
      const future = await this.prisma.sessions.findMany({
        where: { batch_id: batchId, status: 'SCHEDULED', starts_at: { gt: now } },
        include: { _count: { select: { attendance: true, session_participants: true } } },
      });
      for (const s of future) {
        if (keep.has(`${s.starts_at.getTime()}:${s.ends_at.getTime()}`)) continue;
        if (s._count.attendance === 0 && s._count.session_participants === 0) {
          await this.prisma.sessions.delete({ where: { id: s.id } });
          removed += 1;
        } else if (s._count.attendance === 0) {
          await this.cancelSessions([s.id], 'Schedule changed', { notify: true });
          cancelled += 1;
        }
      }
    }
    const res = await this.prisma.sessions.createMany({
      data: allowed.map((w) => ({
        id: newId(), kind: 'BATCH' as const, batch_id: b.id, coach_id: b.coach_id, sport_code: b.sport_code, venue_id: b.venue_id,
        starts_at: w.startsAt, ends_at: w.endsAt, created_at: now,
      })),
      skipDuplicates: true, // unique (batch_id, starts_at)
    });
    return { created: res.count, removed, cancelled };
  }

  /** Nightly job body (daily 01:00 IST): every ACTIVE batch. */
  async generateAll() {
    const batches = await this.prisma.batches.findMany({ where: { status: 'ACTIVE' }, select: { id: true } });
    let created = 0;
    for (const b of batches) created += (await this.generateForBatch(b.id)).created;
    return { batches: batches.length, created };
  }

  /** Cancel sessions (status CANCELLED + reason) and tell every expected player's parent/owner (BR-17). */
  async cancelSessions(ids: string[], reason: string, opts: { notify?: boolean } = { notify: true }) {
    if (!ids.length) return;
    await this.prisma.sessions.updateMany({ where: { id: { in: ids }, status: 'SCHEDULED' }, data: { status: 'CANCELLED', cancel_reason: reason } });
    if (opts.notify === false) return;
    const parts = await this.prisma.session_participants.findMany({
      where: { session_id: { in: ids } },
      include: { players: { select: { owner_user_id: true } }, sessions: { include: { batches: { select: { title: true } } } } },
    });
    const seen = new Set<string>();
    for (const p of parts) {
      const key = `${p.session_id}:${p.players.owner_user_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await this.notifications.notify({
        userId: p.players.owner_user_id, event: 'SESSION_CANCELLED',
        title: 'Session cancelled', body: `${p.sessions.batches?.title ?? '1-on-1 session'} on ${istDateOf(p.sessions.starts_at)} was cancelled: ${reason}`,
        deepLink: `khelveer://sessions/${p.session_id}`, sameDay: istDateOf(p.sessions.starts_at) === istDateOf(this.clock.now()),
      });
    }
  }
}

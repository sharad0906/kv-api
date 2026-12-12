import { Injectable } from '@nestjs/common';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../common/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

/** BR-48 badges: STREAK_10, FIRST_ASSESSMENT, SKILL_UP, SKILL_8 and per-sport skill thresholds (rule.type = SKILL_MIN). */
@Injectable()
export class BadgesService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly notifications: NotificationsService) {}

  /** longest run of consecutive PRESENT marks (EXCUSED and cancelled sessions are skipped, ABSENT breaks it) */
  static longestStreak(statuses: string[]): number {
    let best = 0; let run = 0;
    for (const s of statuses) { if (s === 'EXCUSED') continue; run = s === 'PRESENT' ? run + 1 : 0; best = Math.max(best, run); }
    return best;
  }

  async evaluate(playerId: string, sportCode: string): Promise<string[]> {
    const [all, owned, assessments, att] = await Promise.all([
      this.prisma.badges.findMany({ where: { OR: [{ sport_code: null }, { sport_code: sportCode }] } }),
      this.prisma.player_badges.findMany({ where: { player_id: playerId }, select: { badge_code: true } }),
      this.prisma.assessments.findMany({ where: { player_id: playerId, sport_code: sportCode }, orderBy: [{ period_month: 'asc' }, { updated_at: 'asc' }], include: { assessment_scores: true } }),
      this.prisma.attendance.findMany({ where: { player_id: playerId, sessions: { sport_code: sportCode, status: { not: 'CANCELLED' } } }, orderBy: { sessions: { starts_at: 'asc' } }, select: { status: true } }),
    ]);
    const have = new Set(owned.map((o) => o.badge_code));
    const tmpl = (a: (typeof assessments)[number]) => a.assessment_scores.filter((s) => !s.is_custom);
    const earned = new Set<string>();
    if (assessments.length) earned.add('FIRST_ASSESSMENT');
    if (assessments.some((a) => tmpl(a).some((s) => s.score >= 8))) earned.add('SKILL_8');
    for (let i = 1; i < assessments.length; i++) {
      const prev = new Map(tmpl(assessments[i - 1]).map((s) => [s.skill_code, s.score]));
      if (tmpl(assessments[i]).some((s) => prev.has(s.skill_code) && s.score - prev.get(s.skill_code)! >= 2)) earned.add('SKILL_UP');
    }
    if (BadgesService.longestStreak(att.map((a) => a.status)) >= 10) earned.add('STREAK_10');
    for (const b of all) {
      const r: any = b.rule;
      if (r?.type === 'SKILL_MIN' && assessments.some((a) => a.assessment_scores.some((s) => s.skill_code === r.skillCode && s.score >= r.minScore))) earned.add(b.code);
    }
    const known = new Set(all.map((b) => b.code));
    const fresh = [...earned].filter((c) => known.has(c) && !have.has(c));
    if (!fresh.length) return [];
    const now = this.clock.now();
    const owner = (await this.prisma.players.findUnique({ where: { id: playerId } }))?.owner_user_id;
    const created: string[] = [];
    for (const code of fresh) {
      const r = await this.prisma.player_badges.createMany({ data: [{ player_id: playerId, badge_code: code, sport_code: sportCode, awarded_at: now }], skipDuplicates: true });
      if (r.count && owner) {
        created.push(code);
        const label = all.find((b) => b.code === code)!.label;
        await this.notifications.notify({ userId: owner, event: 'BADGE_EARNED', title: 'New progress badge earned', body: label, deepLink: `khelveer://players/${playerId}/sports/${sportCode}` }).catch(() => undefined);
      }
    }
    return created;
  }

  /** nightly job: streaks need no assessment, so sweep every player with attendance in the last 40 days */
  async nightly() {
    const since = new Date(this.clock.now().getTime() - 40 * 86_400_000);
    const rows = await this.prisma.$queryRaw<{ player_id: string; sport_code: string }[]>`
      SELECT DISTINCT a.player_id, s.sport_code FROM attendance a JOIN sessions s ON s.id = a.session_id
      WHERE a.status = 'PRESENT' AND s.starts_at >= ${since}`;
    let n = 0;
    for (const r of rows) n += (await this.evaluate(r.player_id, r.sport_code)).length;
    return n;
  }
}

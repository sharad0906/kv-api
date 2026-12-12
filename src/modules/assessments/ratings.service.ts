import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/app-config.service';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../common/prisma.service';
import { DEFAULT_PLAYER_RATING, playerRating, PlayerRatingConfig } from '../../domain/scores';

const MIN_ATTENDED = 4;
const DAY = 86_400_000;

/** BR-22 Player Rating: stored in player_ratings (null rating = not yet eligible). */
@Injectable()
export class RatingsService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly config: AppConfig) {}

  attendedCount(playerId: string, sportCode: string) {
    return this.prisma.attendance.count({ where: { player_id: playerId, status: 'PRESENT', sessions: { sport_code: sportCode } } });
  }

  /** latest assessment (by month, then time) over all coaches for this player and sport */
  latestAssessment(playerId: string, sportCode: string) {
    return this.prisma.assessments.findFirst({ where: { player_id: playerId, sport_code: sportCode }, orderBy: [{ period_month: 'desc' }, { updated_at: 'desc' }], include: { assessment_scores: true } });
  }

  async recompute(playerId: string, sportCode: string) {
    const [attended, latest] = await Promise.all([this.attendedCount(playerId, sportCode), this.latestAssessment(playerId, sportCode)]);
    const now = this.clock.now();
    let data: { rating: number | null; mean_skill: number | null; verified_factor: number | null; attendance_factor: number | null } = { rating: null, mean_skill: null, verified_factor: null, attendance_factor: null };
    const template = latest?.assessment_scores.filter((s) => !s.is_custom).map((s) => s.score) ?? [];
    if (latest && template.length && attended >= MIN_ATTENDED) {
      const cs = await this.prisma.coach_sports.findUnique({ where: { coach_id_sport_code: { coach_id: latest.coach_id, sport_code: sportCode } } });
      const rows = await this.prisma.attendance.findMany({
        where: { player_id: playerId, status: { in: ['PRESENT', 'ABSENT'] }, sessions: { sport_code: sportCode, starts_at: { gte: new Date(now.getTime() - 60 * DAY), lte: now } } }, select: { status: true },
      });
      const rate = rows.length ? rows.filter((r) => r.status === 'PRESENT').length / rows.length : 1;
      const cfg = await this.config.get<PlayerRatingConfig>('PLAYER_RATING', DEFAULT_PLAYER_RATING);
      const r = playerRating({ templateScores: template, coachVerified: cs?.status === 'VERIFIED', attendanceRate60d: rate }, cfg);
      data = { rating: r.rating, mean_skill: Math.round(r.meanSkill * 100) / 100, verified_factor: r.v, attendance_factor: r.a };
    }
    await this.prisma.player_ratings.upsert({
      where: { player_id_sport_code: { player_id: playerId, sport_code: sportCode } },
      update: { ...data, computed_at: now }, create: { player_id: playerId, sport_code: sportCode, ...data, computed_at: now },
    });
    return data.rating;
  }

  /** score at the previous assessment (same attendance and verification factors as now); null without one, or when not rated yet */
  async previousRating(playerId: string, sportCode: string): Promise<number | null> {
    const row = await this.prisma.player_ratings.findUnique({ where: { player_id_sport_code: { player_id: playerId, sport_code: sportCode } } });
    if (!row || row.rating == null || row.verified_factor == null || row.attendance_factor == null) return null;
    const prev = await this.prisma.assessments.findMany({ where: { player_id: playerId, sport_code: sportCode }, orderBy: [{ period_month: 'desc' }, { updated_at: 'desc' }], skip: 1, take: 1, include: { assessment_scores: true } });
    const t = prev[0]?.assessment_scores.filter((x) => !x.is_custom).map((x) => x.score) ?? [];
    if (!t.length) return null;
    const cfg = await this.config.get<PlayerRatingConfig>('PLAYER_RATING', DEFAULT_PLAYER_RATING);
    const m = t.reduce((a, x) => a + x, 0) / t.length;
    return Math.round(cfg.base + cfg.perPoint * (m - 5) * Number(row.verified_factor) * Number(row.attendance_factor));
  }
  async progressMax(): Promise<number> {
    const cfg = await this.config.get<PlayerRatingConfig>('PLAYER_RATING', DEFAULT_PLAYER_RATING);
    return Math.round(cfg.base + cfg.perPoint * 5); // skill 10, fully verified, full attendance
  }

  /** nightly: every player-sport that has an assessment */
  async recomputeAll() {
    const pairs = await this.prisma.assessments.findMany({ distinct: ['player_id', 'sport_code'], select: { player_id: true, sport_code: true } });
    for (const p of pairs) await this.recompute(p.player_id, p.sport_code);
    return pairs.length;
  }
}

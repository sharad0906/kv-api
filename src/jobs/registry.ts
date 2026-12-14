import { INestApplicationContext } from '@nestjs/common';
import { BookingsService } from '../modules/bookings/bookings.service';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { EnrolmentsService } from '../modules/enrolments/enrolments.service';
import { RefundsService } from '../modules/payments/refunds.service';
import { RenewalsService } from '../modules/payments/renewals.service';
import { AttendanceService } from '../modules/attendance/attendance.service';
import { BadgesService } from '../modules/assessments/badges.service';
import { RatingsService } from '../modules/assessments/ratings.service';
import { ReviewsService } from '../modules/reviews/reviews.service';
import { CoachScoresService } from '../modules/scores/coach-scores.service';
import { LeaderboardsService } from '../modules/scores/leaderboards.service';
import { PayoutsService } from '../modules/payments/payouts.service';
import { DpdpService } from '../modules/dpdp/dpdp.service';
import { SettleService } from '../modules/matches/settle.service';
import { TeensService } from '../modules/teens/teens.service';
import { SessionsService } from '../modules/batches/sessions.service';

export const SCHEDULED_QUEUE = 'scheduled';
export const TZ = 'Asia/Kolkata';

export interface ScheduledJob {
  name: string;
  /** cron pattern evaluated in Asia/Kolkata */
  cron: string;
  run: (app: INestApplicationContext) => Promise<unknown>;
}

/** AGENTS-BE §6. Every handler is idempotent. Later milestones append their jobs here. */
export const SCHEDULED_JOBS: ScheduledJob[] = [
  { name: 'generate-sessions', cron: '0 1 * * *', run: (app) => app.get(SessionsService).generateAll() },
  { name: 'session-reminders', cron: '*/5 * * * *', run: (app) => app.get(NotificationsService).sendSessionReminders() },
  { name: 'expire-holds', cron: '* * * * *', run: (app) => app.get(BookingsService).expireHolds() },
  { name: 'expire-enrolments', cron: '* * * * *', run: (app) => app.get(EnrolmentsService).expireDue() },
  { name: 'renewals', cron: '0 9 * * *', run: (app) => app.get(RenewalsService).run() },
  { name: 'refunds', cron: '* * * * *', run: (app) => app.get(RefundsService).runPending() },
  { name: 'complete-sessions', cron: '*/15 * * * *', run: (app) => app.get(AttendanceService).completeEnded() },
  { name: 'review-prompts', cron: '0 * * * *', run: (app) => app.get(ReviewsService).promptDue() },
  { name: 'coach-scores', cron: '0 2 * * *', run: (app) => app.get(CoachScoresService).recomputeAll() }, // BR-20 nightly 02:00 IST
  { name: 'leaderboard-snapshots', cron: '0 0 * * 1', run: (app) => app.get(LeaderboardsService).snapshotAll() }, // BR-23 Monday 00:00 IST
  { name: 'payouts', cron: '0 6 * * 5', run: (app) => app.get(PayoutsService).build() }, // BR-39 Friday 06:00 IST, admin approves
  { name: 'dpdp-purge', cron: '30 3 * * *', run: (app) => app.get(DpdpService).purgeDue() }, // anonymise 30 days after a deletion request / consent withdrawal
  { name: 'player-ratings', cron: '0 2 * * *', run: (app) => app.get(RatingsService).recomputeAll() }, // BR-22 nightly
  { name: 'match-auto-confirm', cron: '*/15 * * * *', run: (app) => app.get(SettleService).autoConfirmDue() }, // Phase 2: 48 h unanswered results
  { name: 'badges', cron: '30 2 * * *', run: (app) => app.get(BadgesService).nightly() }, // BR-48 nightly
  { name: 'parent-invite-expiry', cron: '*/15 * * * *', run: (app) => app.get(TeensService).expireInvites() }, // D-203 invites lapse after 48 h
  { name: 'teen-birthdays', cron: '15 6 * * *', run: (app) => app.get(TeensService).birthdays() }, // 13th: prompt the parent; 18th: convert to an adult account
];

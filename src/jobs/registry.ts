import { INestApplicationContext } from '@nestjs/common';
import { BookingsService } from '../modules/bookings/bookings.service';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { EnrolmentsService } from '../modules/enrolments/enrolments.service';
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
];

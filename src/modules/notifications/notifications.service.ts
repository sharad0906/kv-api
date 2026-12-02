import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';

export interface NotifyInput { userId: string; event: string; title: string; body: string; deepLink?: string }

/**
 * Notification entry point. For now it writes the in-app inbox row; push/SMS/WhatsApp fan-out, quiet hours and
 * preferences are added in BE-28 behind this same method so callers do not change.
 */
@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock) {}
  async notify(n: NotifyInput) {
    await this.prisma.notifications.create({
      data: { id: newId(), user_id: n.userId, event: n.event, title: n.title, body: n.body, deep_link: n.deepLink ?? null, channels: ['INBOX'], created_at: this.clock.now() },
    });
  }
}

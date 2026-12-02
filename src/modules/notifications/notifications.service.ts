import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PUSH_SENDER, PushSender } from '../../adapters/push/push.sender';
import { SMS_SENDER, SmsSender } from '../../adapters/sms/sms.sender';
import { WHATSAPP_SENDER, WhatsAppSender } from '../../adapters/whatsapp/whatsapp.sender';
import { AppConfig } from '../../common/app-config.service';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PrismaService } from '../../common/prisma.service';
import { RedisService } from '../../common/redis.service';
import { buildPage, parsePage } from '../../common/pagination';

import { parse } from '../../common/validation';
import { istDateOf, istToUtc, addDays } from '../../domain/time';
import { QueueService } from '../../jobs/queues';
import { CATEGORIES, Channel, TEMPLATES } from './templates';

export const NOTIFICATIONS_QUEUE = 'notifications';
const QUIET_DEFAULT = { start: '21:30', end: '07:30' };

export interface NotifyInput {
  userId: string;
  event: string;
  title?: string;
  body?: string;
  deepLink?: string;
  /** values for the template renderer */
  vars?: Record<string, string>;
  /** same-day cancellation: exempt from quiet hours (PRD §10) */
  sameDay?: boolean;
  /** a deferred push/WhatsApp is dropped if it would be sent after this instant (e.g. session start) */
  expiresAt?: Date;
  /** idempotency key: the same key is delivered once (7 days) */
  dedupeKey?: string;
}
export interface DeferredDelivery { userId: string; channels: Channel[]; title: string; body: string; deepLink?: string; smsTemplateId?: string }
export interface NotifyResult { sent: Channel[]; deferred: Channel[]; skipped: boolean }

const prefsSchema = z.array(z.object({ category: z.enum(CATEGORIES as [string, ...string[]]), enabled: z.boolean() })).min(1).max(6);
const PREF_DEFAULTS: Record<string, boolean> = { REMINDERS: true, PAYMENTS: true, ATTENDANCE: true, ASSESSMENTS: true, MESSAGES: true, MARKETING: false };

const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

/** Pure: is `at` inside quiet hours (wraps midnight), IST. */
export function inQuietHours(at: Date, q: { start: string; end: string }): boolean {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const m = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const s = mins(q.start); const e = mins(q.end);
  return s > e ? m >= s || m < e : m >= s && m < e;
}
/** Pure: the next instant quiet hours end (07:30 IST by default). */
export function quietHoursEnd(at: Date, q: { start: string; end: string }): Date {
  const today = istDateOf(at);
  const candidate = istToUtc(today, q.end);
  return candidate > at ? candidate : istToUtc(addDays(today, 1), q.end);
}

/**
 * One entry point for every notification (PRD §10): resolves channels from the template registry, honours the user's
 * category preferences and WhatsApp opt-in, defers push/WhatsApp out of quiet hours (21:30-07:30 IST) except OTP and
 * same-day cancellations, writes the inbox row, and fans out through the push/SMS/WhatsApp adapters.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly redis: RedisService,
    private readonly queues: QueueService,
    @Inject(PUSH_SENDER) private readonly push: PushSender,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    @Inject(WHATSAPP_SENDER) private readonly whatsapp: WhatsAppSender,
  ) {}

  async notify(n: NotifyInput): Promise<NotifyResult> {
    if (n.dedupeKey) {
      const first = await this.redis.client.set(`notif:dedupe:${n.dedupeKey}`, '1', 'EX', 7 * 86400, 'NX');
      if (first !== 'OK') return { sent: [], deferred: [], skipped: true };
    }
    const tpl = TEMPLATES[n.event];
    const rendered = tpl?.render?.(n.vars ?? {});
    const title = n.title ?? rendered?.title ?? n.event;
    const body = n.body ?? rendered?.body ?? '';
    const wanted: Channel[] = tpl?.channels ?? ['INBOX'];
    const user = await this.prisma.users.findUnique({ where: { id: n.userId }, select: { whatsapp_opt_in: true, deleted_at: true } });
    if (!user || user.deleted_at) return { sent: [], deferred: [], skipped: true };

    const prefs = await this.prefsMap(n.userId);
    const category = tpl?.category ?? null;
    const muted = category !== null && prefs[category] === false;
    if (category === 'MARKETING' && muted) return { sent: [], deferred: [], skipped: true }; // marketing is opt-in: nothing at all
    let channels = wanted.filter((c) => (c === 'WHATSAPP' ? user.whatsapp_opt_in : true));
    if (muted) channels = channels.filter((c) => c === 'INBOX'); // muted category keeps the in-app inbox only

    const now = this.clock.now();
    const quiet = inQuietHours(now, await this.cfg.get('QUIET_HOURS_IST', QUIET_DEFAULT));
    const exempt = n.sameDay === true && n.event === 'SESSION_CANCELLED';
    const immediate: Channel[] = []; const deferred: Channel[] = [];
    for (const c of channels) {
      if (quiet && !exempt && (c === 'PUSH' || c === 'WHATSAPP')) deferred.push(c); else immediate.push(c);
    }

    if (immediate.includes('INBOX')) {
      await this.prisma.notifications.create({
        data: { id: newId(), user_id: n.userId, event: n.event, title, body, deep_link: n.deepLink ?? null, channels: channels, created_at: now },
      });
    }
    const payload: DeferredDelivery = { userId: n.userId, channels: immediate.filter((c) => c !== 'INBOX'), title, body, deepLink: n.deepLink, smsTemplateId: tpl?.smsTemplateId };
    await this.deliver(payload);

    let sentDeferred: Channel[] = [];
    if (deferred.length) {
      const at = quietHoursEnd(now, await this.cfg.get('QUIET_HOURS_IST', QUIET_DEFAULT));
      if (!n.expiresAt || at < n.expiresAt) {
        await this.queues.queue(NOTIFICATIONS_QUEUE).add('deliver', { ...payload, channels: deferred } satisfies DeferredDelivery, {
          delay: Math.max(0, at.getTime() - now.getTime()), removeOnComplete: true, removeOnFail: 100,
        });
        sentDeferred = deferred;
      }
    }
    return { sent: immediate, deferred: sentDeferred, skipped: false };
  }

  /** Fan out to the channel adapters (used inline and by the delayed-delivery worker). */
  async deliver(d: DeferredDelivery) {
    if (!d.channels.length) return;
    if (d.channels.includes('PUSH')) {
      const tokens = (await this.prisma.devices.findMany({ where: { user_id: d.userId }, select: { push_token: true } })).map((x) => x.push_token);
      if (tokens.length) await this.push.send(tokens, { title: d.title, body: d.body, deepLink: d.deepLink });
    }
    if (d.channels.includes('SMS') || d.channels.includes('WHATSAPP')) {
      const u = await this.prisma.users.findUnique({ where: { id: d.userId }, select: { phone_e164: true } });
      if (u && d.channels.includes('SMS')) await this.sms.send({ phoneE164: u.phone_e164, templateId: d.smsTemplateId ?? 'KV_GENERIC', text: `${d.title}: ${d.body}`.slice(0, 300) });
      if (u && d.channels.includes('WHATSAPP')) await this.whatsapp.send({ phoneE164: u.phone_e164, templateName: d.smsTemplateId ?? 'kv_generic', text: `${d.title}: ${d.body}` });
    }
  }

  // ---------- preferences ----------
  private async prefsMap(userId: string): Promise<Record<string, boolean>> {
    const rows = await this.prisma.notification_prefs.findMany({ where: { user_id: userId } });
    return { ...PREF_DEFAULTS, ...Object.fromEntries(rows.map((r) => [r.category, r.enabled])) };
  }
  async getPrefs(userId: string) {
    const m = await this.prefsMap(userId);
    return CATEGORIES.map((category) => ({ category, enabled: m[category] }));
  }
  async setPrefs(userId: string, body: unknown) {
    const items = parse(prefsSchema, body);
    await this.prisma.$transaction(items.map((i) => this.prisma.notification_prefs.upsert({
      where: { user_id_category: { user_id: userId, category: i.category } }, update: { enabled: i.enabled }, create: { user_id: userId, category: i.category, enabled: i.enabled },
    })));
  }

  // ---------- inbox ----------
  async list(userId: string, query: Record<string, any>) {
    const { limit, cursor } = parsePage(query);
    const rows = await this.prisma.notifications.findMany({
      where: { user_id: userId, ...(cursor ? { OR: [{ created_at: { lt: new Date(cursor.t) } }, { created_at: new Date(cursor.t), id: { lt: String(cursor.id) } }] } : {}) },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: limit + 1,
    });
    const page = buildPage(rows, limit, (r) => ({ t: r.created_at.toISOString(), id: r.id }));
    return {
      items: page.items.map((r) => ({ id: r.id, event: r.event, title: r.title, body: r.body, deepLink: r.deep_link, readAt: r.read_at?.toISOString() ?? null, createdAt: r.created_at.toISOString() })),
      nextCursor: page.nextCursor,
    };
  }
  async readAll(userId: string) {
    await this.prisma.notifications.updateMany({ where: { user_id: userId, read_at: null }, data: { read_at: this.clock.now() } });
  }

  // ---------- session reminders (job: every 5 min) ----------
  /** 2 h before each SCHEDULED session, once per recipient (parent for children). Quiet hours defer, dropping if the session has started by then. */
  async sendSessionReminders(): Promise<{ sessions: number; sent: number }> {
    const now = this.clock.now();
    const sessions = await this.prisma.sessions.findMany({
      where: { status: 'SCHEDULED', starts_at: { gt: now, lte: new Date(now.getTime() + 2 * 3600_000) } },
      include: { venues: { select: { name: true } }, batches: { select: { title: true } }, session_participants: { include: { players: { select: { owner_user_id: true } } } } },
    });
    let sent = 0;
    for (const s of sessions) {
      const time = new Date(s.starts_at.getTime() + 330 * 60_000).toISOString().slice(11, 16);
      const hh = Number(time.slice(0, 2));
      const label = `${hh % 12 === 0 ? 12 : hh % 12}:${time.slice(3)} ${hh < 12 ? 'AM' : 'PM'}`;
      for (const owner of new Set(s.session_participants.map((p) => p.players.owner_user_id))) {
        const r = await this.notify({
          userId: owner, event: 'SESSION_REMINDER', vars: { what: s.batches?.title ?? '1-on-1 session', time: label, venue: s.venues.name },
          deepLink: `khelveer://sessions/${s.id}`, dedupeKey: `reminder:${s.id}:${owner}`, expiresAt: s.starts_at,
        });
        if (!r.skipped) sent += 1;
      }
    }
    return { sessions: sessions.length, sent };
  }
}


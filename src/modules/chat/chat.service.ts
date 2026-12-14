import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { buildPage, PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { maskContact } from '../../domain/contact-mask';
import { activeParentId } from '../../domain/teen';
import { NotificationsService } from '../notifications/notifications.service';
import { PlayersService } from '../players/players.service';

const startSchema = z.object({
  coachId: z.string().uuid().optional(),
  memberUserId: z.string().uuid().optional(),
  sportCode: z.string().min(2).max(40).optional(),
}).refine((b) => !!b.coachId !== !!b.memberUserId, { message: 'send exactly one of coachId or memberUserId' });
const sendSchema = z.object({ body: z.string().trim().min(1).max(2000).optional(), imageKey: z.string().min(3).max(300).optional() })
  .refine((b) => b.body || b.imageKey, { message: 'body or imageKey is required' });
const reportSchema = z.object({ targetType: z.enum(['REVIEW', 'CHAT_THREAD', 'COACH', 'USER']), targetId: z.string().uuid(), reason: z.string().trim().min(3).max(500) });
const MAX_IMAGE = 5 * 1024 * 1024;

const initialsOf = (n: string) => n.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly players: PlayersService,
    private readonly notifications: NotificationsService,
    @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  /** The thread if `user` is the coach or the member of it; 404 otherwise (existence stays hidden). */
  private async mine(user: AuthUser, threadId: string) {
    const t = await this.prisma.chat_threads.findUnique({ where: { id: threadId }, include: { coaches: true } });
    if (!t) throw new AppError('NOT_FOUND', 'Thread not found', 404);
    const isMember = t.member_user_id === user.id || t.participant_user_ids.includes(user.id); const isCoach = t.coaches.user_id === user.id;
    if (!isMember && !isCoach) throw new AppError('NOT_FOUND', 'Thread not found', 404);
    return { t, isCoach: isCoach && !isMember };
  }

  /** BR-42, D-204: a thread with a teen is held by the linked parent; the teen is an extra participant in the shared thread. */
  private async holder(memberUserId: string): Promise<{ memberUserId: string; extra: string[] }> {
    const m = await this.prisma.users.findUnique({ where: { id: memberUserId }, select: { age_status: true } });
    if (!m || m.age_status === 'ADULT') return { memberUserId, extra: [] };
    const parent = await activeParentId(this.prisma, memberUserId);
    if (!parent) throw new AppError('NOT_FOUND', 'Member not found', 404); // pending or frozen teens cannot chat
    return { memberUserId: parent, extra: [memberUserId] };
  }

  /** BR-03 for chat: the coach has (or had within 180 days) a relationship with any player owned by this member. */
  private async coachKnowsMember(coachId: string, memberUserId: string) {
    const owned = await this.prisma.players.findMany({ where: { owner_user_id: memberUserId, deleted_at: null }, select: { id: true } });
    for (const p of owned) if (await this.players.coachHasRelationship(coachId, p.id)) return true;
    return false;
  }

  private async dto(t: any, viewer: string) {
    const amCoach = t.coaches.user_id === viewer;
    const [last, unread, ownsChild] = await Promise.all([
      this.prisma.chat_messages.findFirst({ where: { thread_id: t.id }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }] }),
      this.prisma.chat_messages.count({ where: { thread_id: t.id, sender_user_id: { not: viewer }, read_at: null } }),
      amCoach ? this.prisma.players.count({ where: { owner_user_id: t.member_user_id, is_self: false, deleted_at: null } }) : Promise.resolve(0),
    ]);
    let name: string; let avatar: string | null; let role: 'COACH' | 'PARENT' | 'STUDENT';
    if (amCoach) {
      const m = await this.prisma.users.findUniqueOrThrow({ where: { id: t.member_user_id } });
      name = m.name?.trim() || 'Member'; avatar = m.avatar_key; role = ownsChild > 0 ? 'PARENT' : 'STUDENT'; // BR-42: a child is always reached via the parent
    } else {
      name = t.coaches.display_name; avatar = t.coaches.photo_key; role = 'COACH';
    }
    return {
      id: t.id,
      counterpart: { name, initials: initialsOf(name), avatarUrl: avatar ? await this.storage.presignGet(avatar) : null, role },
      sportCode: t.sport_code ?? null,
      lastMessage: last ? (last.body ?? '[image]') : null,
      lastMessageAt: last ? last.created_at.toISOString() : null,
      unread,
      blocked: !!t.blocked_by_user_id,
    };
  }

  async start(user: AuthUser, raw: unknown) {
    const b = parse(startSchema, raw);
    if (b.sportCode && !(await this.prisma.sports.findUnique({ where: { code: b.sportCode } }))) throw new AppError('VALIDATION_FAILED', 'Unknown sport', 422, [{ field: 'sportCode', message: 'unknown sport' }]);
    let coachId: string; let memberUserId: string; let extra: string[] = [];
    if (b.coachId) {
      const c = await this.prisma.coaches.findUnique({ where: { id: b.coachId }, include: { users: true } });
      if (!c || !c.first_verified_at || c.users.is_suspended || c.users.deleted_at) throw new AppError('NOT_FOUND', 'Coach not found', 404);
      if (c.user_id === user.id) throw new AppError('VALIDATION_FAILED', 'You cannot message yourself', 422);
      coachId = c.id; memberUserId = user.id;
      ({ memberUserId, extra } = await this.holder(memberUserId));
    } else {
      const me = await this.prisma.coaches.findUnique({ where: { user_id: user.id } });
      if (!me || !user.roles.includes('COACH')) throw new AppError('FORBIDDEN', 'Only coaches can start a chat with a member', 403);
      const member = await this.prisma.users.findFirst({ where: { id: b.memberUserId!, deleted_at: null } });
      if (!member || member.id === user.id || !(await this.coachKnowsMember(me.id, member.id))) throw new AppError('NOT_FOUND', 'Member not found', 404); // BR-03/BR-42
      coachId = me.id; memberUserId = member.id;
      ({ memberUserId, extra } = await this.holder(memberUserId));
    }
    const existing = await this.prisma.chat_threads.findUnique({ where: { coach_id_member_user_id: { coach_id: coachId, member_user_id: memberUserId } }, include: { coaches: true } });
    if (existing) {
      const add = extra.filter((x) => !existing.participant_user_ids.includes(x));
      if (add.length) existing.participant_user_ids = (await this.prisma.chat_threads.update({ where: { id: existing.id }, data: { participant_user_ids: [...existing.participant_user_ids, ...add] } })).participant_user_ids;
      return this.dto(existing, user.id);
    }
    const now = this.clock.now();
    const t = await this.prisma.chat_threads.create({
      data: { id: newId(), coach_id: coachId, member_user_id: memberUserId, sport_code: b.sportCode ?? null, started_by_user_id: user.id, last_message_at: now, created_at: now, participant_user_ids: extra },
      include: { coaches: true },
    }).catch(async (e) => { // concurrent double start
      if (e?.code !== 'P2002') throw e;
      return this.prisma.chat_threads.findUniqueOrThrow({ where: { coach_id_member_user_id: { coach_id: coachId, member_user_id: memberUserId } }, include: { coaches: true } });
    });
    return this.dto(t, user.id);
  }

  async list(user: AuthUser, page: PageParams) {
    const c = page.cursor;
    const rows = await this.prisma.chat_threads.findMany({
      where: {
        OR: [{ member_user_id: user.id }, { participant_user_ids: { has: user.id } }, { coaches: { user_id: user.id } }],
        ...(c ? { AND: [{ OR: [{ last_message_at: { lt: new Date(c.t) } }, { last_message_at: new Date(c.t), id: { lt: c.id } }] }] } : {}),
      },
      orderBy: [{ last_message_at: 'desc' }, { id: 'desc' }], take: page.limit + 1, include: { coaches: true },
    });
    const p = buildPage(rows, page.limit, (r) => ({ t: r.last_message_at!.toISOString(), id: r.id }));
    return { items: await Promise.all(p.items.map((t) => this.dto(t, user.id))), nextCursor: p.nextCursor };
  }

  private async msgDto(m: any, viewer: string) {
    return {
      id: m.id, threadId: m.thread_id, mine: m.sender_user_id === viewer, body: m.body ?? null,
      imageUrl: m.image_key ? await this.storage.presignGet(m.image_key) : null,
      masked: m.masked, createdAt: m.created_at.toISOString(), readAt: m.read_at ? m.read_at.toISOString() : null,
    };
  }

  async messages(user: AuthUser, threadId: string, page: PageParams) {
    await this.mine(user, threadId);
    const c = page.cursor;
    const rows = await this.prisma.chat_messages.findMany({
      where: { thread_id: threadId, ...(c ? { OR: [{ created_at: { lt: new Date(c.t) } }, { created_at: new Date(c.t), id: { lt: c.id } }] } : {}) },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, (r) => ({ t: r.created_at.toISOString(), id: r.id }));
    return { items: await Promise.all(p.items.map((m) => this.msgDto(m, user.id))), nextCursor: p.nextCursor };
  }

  async send(user: AuthUser, threadId: string, raw: unknown) {
    const b = parse(sendSchema, raw);
    const { t, isCoach } = await this.mine(user, threadId);
    if (t.blocked_by_user_id) throw new AppError('FORBIDDEN', 'This conversation is blocked', 403);
    if (b.imageKey) {
      const up = await this.prisma.uploads.findFirst({ where: { key: b.imageKey, owner_user_id: user.id, purpose: 'CHAT_IMAGE' } });
      if (!up || !['image/jpeg', 'image/png'].includes(up.content_type)) throw new AppError('VALIDATION_FAILED', 'imageKey must come from POST /uploads (CHAT_IMAGE, JPEG or PNG)', 422, [{ field: 'imageKey', message: 'unknown or unsupported upload' }]);
      if (up.size_bytes > MAX_IMAGE) throw new AppError('VALIDATION_FAILED', 'Images must be 5 MB or smaller', 422, [{ field: 'imageKey', message: 'image larger than 5 MB' }]);
    }
    // BR-50: until a booking/enrolment exists, a sender's first message may not carry a phone number or link
    let text = b.body ?? null; let masked = false;
    if (text) {
      const sentBefore = await this.prisma.chat_messages.count({ where: { thread_id: t.id, sender_user_id: user.id } });
      if (sentBefore === 0 && !(await this.coachKnowsMember(t.coach_id, t.member_user_id))) ({ text, masked } = maskContact(text));
    }
    const now = this.clock.now();
    const m = await this.prisma.chat_messages.create({ data: { id: newId(), thread_id: t.id, sender_user_id: user.id, body: text, image_key: b.imageKey ?? null, masked, created_at: now } });
    await this.prisma.chat_threads.update({
      where: { id: t.id },
      data: { last_message_at: now, ...(isCoach && !t.first_response_at && t.started_by_user_id !== user.id ? { first_response_at: now } : {}) },
    });
    const recipients = isCoach ? [t.member_user_id, ...t.participant_user_ids] : [t.coaches.user_id, ...[t.member_user_id, ...t.participant_user_ids].filter((x: string) => x !== user.id)];
    const sender = isCoach ? t.coaches.display_name : ((await this.prisma.users.findUnique({ where: { id: user.id } }))?.name?.trim() || 'A member');
    for (const recipient of recipients) {
      await this.notifications.notify({ userId: recipient, event: 'MESSAGE_NEW', title: `New message from ${sender}`, body: m.body ? (m.body.length > 80 ? `${m.body.slice(0, 77)}...` : m.body) : 'Sent an image', deepLink: `khelveer://chat/${t.id}` })
        .catch(() => undefined);
    }
    return this.msgDto(m, user.id);
  }

  async markRead(user: AuthUser, threadId: string) {
    const { t } = await this.mine(user, threadId);
    await this.prisma.chat_messages.updateMany({ where: { thread_id: t.id, sender_user_id: { not: user.id }, read_at: null }, data: { read_at: this.clock.now() } });
  }

  /** POST /reports. A report on a chat thread by one of its participants also blocks the thread (BR-50 "report and block"). */
  async report(user: AuthUser, raw: unknown) {
    const b = parse(reportSchema, raw);
    let thread: Awaited<ReturnType<ChatService['mine']>>['t'] | null = null;
    switch (b.targetType) {
      case 'CHAT_THREAD': thread = (await this.mine(user, b.targetId)).t; break;
      case 'COACH': if (!(await this.prisma.coaches.findUnique({ where: { id: b.targetId } }))) throw new AppError('NOT_FOUND', 'Target not found', 404); break;
      case 'USER': if (!(await this.prisma.users.findUnique({ where: { id: b.targetId } }))) throw new AppError('NOT_FOUND', 'Target not found', 404); break;
      case 'REVIEW': if (!(await this.prisma.reviews.findUnique({ where: { id: b.targetId } }))) throw new AppError('NOT_FOUND', 'Target not found', 404); break;
    }
    const now = this.clock.now();
    await this.prisma.reports.create({ data: { id: newId(), reporter_user_id: user.id, target_type: b.targetType, target_id: b.targetId, reason: b.reason, created_at: now } });
    if (thread && !thread.blocked_by_user_id) await this.prisma.chat_threads.update({ where: { id: thread.id }, data: { blocked_by_user_id: user.id } });
  }
}

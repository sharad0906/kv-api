import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { SMS_SENDER, SmsSender } from '../../adapters/sms/sms.sender';
import { AuthUser } from '../../common/auth';
import { AppConfig } from '../../common/app-config.service';
import { ageOn, Clock } from '../../common/clock';
import { Hooks } from '../../common/hooks';
import { newId } from '../../common/ids';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { CONSENT_TEXT_VERSION, TEEN_MIN_AGE } from '../../domain/teen';
import { dateStr, maskPhone } from '../me/presenters';
import { NotificationsService } from '../notifications/notifications.service';

const phoneSchema = z.string().regex(/^[6-9][0-9]{9}$/, 'Enter a 10-digit Indian mobile number');
const dobSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date');
const ageCheckSchema = z.object({
  over18: z.boolean(),
  dob: dobSchema.optional(),
  firstName: z.string().trim().min(1).max(40).optional(),
  lastName: z.string().trim().max(40).optional(),
  gender: z.enum(['MALE', 'FEMALE', 'OTHER', 'UNDISCLOSED']).optional(),
});
const inviteSchema = z.object({ parentPhone: phoneSchema });
const approveSchema = z.object({
  textVersion: z.string().min(1).max(40),
  consents: z.array(z.object({ type: z.enum(['DATA_PROCESSING', 'LEADERBOARD_PUBLIC', 'MEDIA_PUBLIC']), granted: z.boolean() })).min(1).max(3),
});
const giveLoginSchema = z.object({ phone: phoneSchema });
const claimSchema = z.object({ token: z.string().min(16).max(80) });
const DAY = 86_400_000;
const MAX_INVITES_PER_DAY = 5;

/** U-M1: teen sign-up, parent approval, revoke, "give own login" and the lifecycle jobs (D-203..D-208). */
@Injectable()
export class TeensService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly cfg: AppConfig,
    private readonly notifications: NotificationsService,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
  ) {}

  private async ttlMs() { return (await this.cfg.get<number>('PARENT_INVITE_TTL_HOURS', 48)) * 3_600_000; }
  private link(path: string, token: string) { return `https://app.khelveer.in/${path}/${token}`; }

  // ---------- age check (after OTP) ----------
  async ageCheck(user: AuthUser, body: unknown) {
    const b = parse(ageCheckSchema, body);
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    const now = this.clock.now();
    if (me.age_status !== 'ADULT') {
      if (b.over18) throw new AppError('CONFLICT', 'This account is a teen account', 409); // a teen cannot flip to adult through the API
      return { ageStatus: me.age_status };
    }
    if (b.dob && b.dob > now.toISOString().slice(0, 10)) throw new AppError('VALIDATION_FAILED', 'dob is in the future', 422, [{ field: 'dob', message: 'cannot be in the future' }]);
    if (b.over18) {
      if (b.dob && ageOn(b.dob, now) < 18) throw new AppError('VALIDATION_FAILED', 'Date of birth does not match "18 or older"', 422, [{ field: 'dob', message: 'under 18' }]);
      await this.prisma.users.update({ where: { id: me.id }, data: { age_declared_adult: true, updated_at: now } });
      return { ageStatus: 'ADULT' };
    }
    if (!b.dob) throw new AppError('VALIDATION_FAILED', 'dob is required', 422, [{ field: 'dob', message: 'required' }]);
    const age = ageOn(b.dob, now);
    if (age >= 18) throw new AppError('VALIDATION_FAILED', 'Date of birth does not match "under 18"', 422, [{ field: 'dob', message: '18 or older' }]);
    if (age < TEEN_MIN_AGE) throw new AppError('AGE_UNDER_13', 'Ask a parent to sign up and add you', 422); // nothing is stored for under 13
    if (!b.firstName) throw new AppError('VALIDATION_FAILED', 'firstName is required', 422, [{ field: 'firstName', message: 'required' }]);
    if (await this.prisma.players.findFirst({ where: { owner_user_id: me.id, deleted_at: null }, select: { id: true } })) {
      throw new AppError('CONFLICT', 'This account already has a player profile', 409);
    }
    const pid = newId();
    await this.prisma.$transaction([
      this.prisma.players.create({ data: { id: pid, owner_user_id: me.id, user_id: me.id, is_self: true, first_name: b.firstName, last_name: b.lastName ?? '', dob: new Date(`${b.dob}T00:00:00Z`), gender: b.gender ?? 'UNDISCLOSED', city_id: me.city_id } }),
      this.prisma.user_roles.upsert({ where: { user_id_role: { user_id: me.id, role: 'STUDENT' } }, update: {}, create: { user_id: me.id, role: 'STUDENT' } }),
      this.prisma.users.update({ where: { id: me.id }, data: { age_status: 'TEEN_PENDING', age_declared_adult: false, name: me.name ?? b.firstName, last_active_role: 'STUDENT', updated_at: now } }),
    ]);
    return { ageStatus: 'TEEN_PENDING' };
  }

  // ---------- teen asks a parent ----------
  async parentInvite(user: AuthUser, body: unknown) {
    const b = parse(inviteSchema, body);
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    if (me.age_status !== 'TEEN_PENDING') throw new AppError('CONFLICT', 'No parent approval is pending for this account', 409);
    const phone = `+91${b.parentPhone}`;
    if (phone === me.phone_e164) throw new AppError('VALIDATION_FAILED', 'Enter your parent\'s number, not yours', 422, [{ field: 'parentPhone', message: 'same as your number' }]);
    const now = this.clock.now();
    if ((await this.prisma.parent_link_invites.count({ where: { teen_user_id: me.id, created_at: { gt: new Date(now.getTime() - DAY) } } })) >= MAX_INVITES_PER_DAY) {
      throw new AppError('RATE_LIMITED', 'Too many invites today', 429);
    }
    const token = randomBytes(24).toString('hex');
    const expiresAt = new Date(now.getTime() + (await this.ttlMs()));
    await this.prisma.$transaction([
      this.prisma.parent_link_invites.updateMany({ where: { teen_user_id: me.id, kind: 'TEEN_SIGNUP', status: 'PENDING' }, data: { status: 'CANCELLED' } }),
      this.prisma.parent_link_invites.create({ data: { id: newId(), token, kind: 'TEEN_SIGNUP', teen_user_id: me.id, phone, expires_at: expiresAt, created_at: now } }),
    ]);
    const name = me.name ?? 'Your child';
    await this.sms.send({ phoneE164: phone, templateId: 'KV_PARENT_INVITE', text: `${name} wants to join KhelVeer and needs your approval. Open ${this.link('parent/approve', token)} (valid 48 hours).` }).catch(() => undefined);
    return { status: 'PENDING', parentPhoneMasked: maskPhone(phone), expiresAt: expiresAt.toISOString() };
  }

  private async openInvite(parent: AuthUser, token: string) {
    const inv = await this.prisma.parent_link_invites.findUnique({ where: { token } });
    const u = await this.prisma.users.findUniqueOrThrow({ where: { id: parent.id } });
    // an invite is visible only to the number it was sent to; everyone else sees 404
    if (!inv || inv.kind !== 'TEEN_SIGNUP' || inv.phone !== u.phone_e164) throw new AppError('NOT_FOUND', 'Invite not found', 404);
    if (inv.status !== 'PENDING' || inv.expires_at <= this.clock.now()) throw new AppError('INVITE_EXPIRED', 'This invite has expired. Ask your child to send a new one', 410);
    return { inv, parentUser: u };
  }

  async getInvite(parent: AuthUser, token: string) {
    const { inv, parentUser } = await this.openInvite(parent, token);
    const teen = await this.prisma.players.findFirst({ where: { owner_user_id: inv.teen_user_id!, is_self: true, deleted_at: null }, include: { cities: true } });
    if (!teen) throw new AppError('NOT_FOUND', 'Invite not found', 404);
    return {
      teen: { firstName: teen.first_name, age: ageOn(dateStr(teen.dob), this.clock.now()) },
      expiresAt: inv.expires_at.toISOString(), consentTextVersion: CONSENT_TEXT_VERSION, kycStatus: parentUser.kyc_status, requiresKyc: parentUser.kyc_status !== 'PASSED',
    };
  }

  /** Parent grants consent (server-enforced: the teen account activates only here). */
  async approve(parent: AuthUser, token: string, body: unknown, ip: string, deviceId?: string) {
    const b = parse(approveSchema, body);
    const { inv, parentUser } = await this.openInvite(parent, token);
    if (parentUser.age_status !== 'ADULT') throw new AppError('FORBIDDEN', 'Only an adult account can approve', 403);
    if (parentUser.kyc_status !== 'PASSED') throw new AppError('KYC_REQUIRED', 'Verify your identity before approving', 403);
    if (!b.consents.find((c) => c.type === 'DATA_PROCESSING')?.granted) throw new AppError('CONSENT_REQUIRED', 'DATA_PROCESSING consent is required', 422, [{ field: 'consents', message: 'DATA_PROCESSING must be granted' }]);
    const teen = await this.prisma.users.findUniqueOrThrow({ where: { id: inv.teen_user_id! } });
    const player = await this.prisma.players.findFirst({ where: { owner_user_id: teen.id, is_self: true, deleted_at: null } });
    if (teen.age_status !== 'TEEN_PENDING' || !player) throw new AppError('CONFLICT', 'This account no longer needs approval', 409);
    const now = this.clock.now();
    const cleanIp = ip && /^[0-9a-f:.]+$/i.test(ip) ? ip.replace(/^::ffff:/, '') : null;
    const claimed = await this.prisma.parent_link_invites.updateMany({ where: { id: inv.id, status: 'PENDING' }, data: { status: 'APPROVED' } });
    if (claimed.count !== 1) throw new AppError('INVITE_EXPIRED', 'This invite was already used', 410);
    await this.prisma.$transaction([
      this.prisma.parent_links.create({ data: { id: newId(), teen_user_id: teen.id, parent_user_id: parentUser.id, status: 'ACTIVE', consent_version: b.textVersion, created_at: now } }),
      this.prisma.consents.createMany({ data: b.consents.map((c) => ({ id: newId(), player_id: player.id, parent_user_id: parentUser.id, type: c.type as any, granted: c.granted, text_version: b.textVersion, method: 'PARENT_LINK_OTP_AFTER_KYC', ip: cleanIp, device_id: deviceId ?? null, created_at: now })) }),
      this.prisma.users.update({ where: { id: teen.id }, data: { age_status: 'TEEN_ACTIVE', updated_at: now } }),
      this.prisma.user_roles.upsert({ where: { user_id_role: { user_id: parentUser.id, role: 'PARENT' } }, update: {}, create: { user_id: parentUser.id, role: 'PARENT' } }),
      this.prisma.audit_log.create({ data: { actor_user_id: parentUser.id, action: 'TEEN_PARENT_APPROVED', entity_type: 'user', entity_id: teen.id, after: { textVersion: b.textVersion } as any, created_at: now } }),
    ]);
    await this.notifications.notify({ userId: teen.id, event: 'PARENT_APPROVED', title: 'Your parent approved', body: 'You can start using KhelVeer.' }).catch(() => undefined);
    return { teenUserId: teen.id, playerId: player.id, status: 'ACTIVE' };
  }

  // ---------- parent views / revokes ----------
  async listTeens(user: AuthUser) {
    const links = await this.prisma.parent_links.findMany({ where: { parent_user_id: user.id }, orderBy: { created_at: 'desc' } });
    const out = [];
    for (const l of links) {
      const [t, p] = await Promise.all([
        this.prisma.users.findUnique({ where: { id: l.teen_user_id } }),
        this.prisma.players.findFirst({ where: { owner_user_id: l.teen_user_id, is_self: true } }),
      ]);
      out.push({ teenUserId: l.teen_user_id, playerId: p?.id ?? null, name: p ? `${p.first_name} ${p.last_name}`.trim() : (t?.name ?? ''), ageStatus: t?.age_status ?? 'ADULT', status: l.status, linkedAt: l.created_at.toISOString() });
    }
    return out;
  }

  /** Revoke: the teen account is frozen at once, activity stops, data is purged after 30 days (DpdpService). */
  async revoke(user: AuthUser, teenUserId: string) {
    const l = await this.prisma.parent_links.findFirst({ where: { teen_user_id: teenUserId, parent_user_id: user.id, status: 'ACTIVE' } });
    if (!l) throw new AppError('NOT_FOUND', 'Linked teen not found', 404);
    const now = this.clock.now();
    const player = await this.prisma.players.findFirst({ where: { owner_user_id: teenUserId, is_self: true, deleted_at: null } });
    await this.prisma.$transaction([
      this.prisma.parent_links.update({ where: { id: l.id }, data: { status: 'REVOKED', revoked_at: now } }),
      this.prisma.users.update({ where: { id: teenUserId }, data: { age_status: 'TEEN_SUSPENDED', updated_at: now } }),
      this.prisma.refresh_tokens.updateMany({ where: { user_id: teenUserId, revoked_at: null }, data: { revoked_at: now } }),
      ...(player ? [this.prisma.consents.createMany({ data: (['DATA_PROCESSING', 'LEADERBOARD_PUBLIC', 'MEDIA_PUBLIC'] as const).map((type) => ({ id: newId(), player_id: player.id, parent_user_id: user.id, type: type as any, granted: false, text_version: l.consent_version, method: 'PARENT_REVOKE', created_at: now })) })] : []),
      this.prisma.audit_log.create({ data: { actor_user_id: user.id, action: 'TEEN_CONSENT_REVOKED', entity_type: 'user', entity_id: teenUserId, created_at: now } }),
    ]);
    if (player) await Hooks.emit('consent.withdrawn', player.id); // stop enrolments/AutoPay, schedule the 30 day purge
  }

  // ---------- give an existing managed child their own login ----------
  async giveLogin(user: AuthUser, playerId: string, body: unknown) {
    const b = parse(giveLoginSchema, body);
    const p = await this.prisma.players.findFirst({ where: { id: playerId, owner_user_id: user.id, is_self: false, deleted_at: null } });
    if (!p) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const parentUser = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    if (parentUser.kyc_status !== 'PASSED') throw new AppError('KYC_REQUIRED', 'Verify your identity first', 403);
    const age = ageOn(dateStr(p.dob), this.clock.now());
    if (age < TEEN_MIN_AGE || age >= 18) throw new AppError('NOT_ELIGIBLE_AGE', 'Only children aged 13 to 17 can have their own login', 422);
    const dp = await this.prisma.consents.findFirst({ where: { player_id: p.id, type: 'DATA_PROCESSING' }, orderBy: { created_at: 'desc' } });
    if (!dp?.granted) throw new AppError('CONSENT_REQUIRED', 'Grant the data processing consent first', 422);
    const phone = `+91${b.phone}`;
    if (phone === parentUser.phone_e164) throw new AppError('VALIDATION_FAILED', 'Enter your child\'s own number', 422, [{ field: 'phone', message: 'same as your number' }]);
    const now = this.clock.now(); const token = randomBytes(24).toString('hex'); const expiresAt = new Date(now.getTime() + (await this.ttlMs()));
    await this.prisma.$transaction([
      this.prisma.parent_link_invites.updateMany({ where: { player_id: p.id, kind: 'GIVE_LOGIN', status: 'PENDING' }, data: { status: 'CANCELLED' } }),
      this.prisma.parent_link_invites.create({ data: { id: newId(), token, kind: 'GIVE_LOGIN', parent_user_id: user.id, player_id: p.id, phone, expires_at: expiresAt, created_at: now } }),
    ]);
    await this.sms.send({ phoneE164: phone, templateId: 'KV_GIVE_LOGIN', text: `${parentUser.name ?? 'Your parent'} set up a KhelVeer login for you. Open ${this.link('teen/claim', token)} and verify this number (valid 48 hours).` }).catch(() => undefined);
    return { status: 'PENDING', phoneMasked: maskPhone(phone), expiresAt: expiresAt.toISOString() };
  }

  /** The teen logs in with the invited number and takes over the existing player (same id, stats, ratings, consents). */
  async claimLogin(user: AuthUser, body: unknown) {
    const b = parse(claimSchema, body);
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    const inv = await this.prisma.parent_link_invites.findUnique({ where: { token: b.token } });
    if (!inv || inv.kind !== 'GIVE_LOGIN' || inv.phone !== me.phone_e164) throw new AppError('NOT_FOUND', 'Invite not found', 404);
    const now = this.clock.now();
    if (inv.status !== 'PENDING' || inv.expires_at <= now) throw new AppError('INVITE_EXPIRED', 'This invite has expired. Ask your parent to send a new one', 410);
    if (me.age_status !== 'ADULT' || (await this.prisma.players.count({ where: { owner_user_id: me.id, deleted_at: null } }))) throw new AppError('CONFLICT', 'This number already has an account with a profile', 409);
    const p = await this.prisma.players.findFirst({ where: { id: inv.player_id!, owner_user_id: inv.parent_user_id!, is_self: false, deleted_at: null } });
    if (!p) throw new AppError('NOT_FOUND', 'Invite not found', 404);
    const age = ageOn(dateStr(p.dob), now);
    if (age < TEEN_MIN_AGE || age >= 18) throw new AppError('NOT_ELIGIBLE_AGE', 'Only children aged 13 to 17 can have their own login', 422);
    const dp = await this.prisma.consents.findFirst({ where: { player_id: p.id, type: 'DATA_PROCESSING' }, orderBy: { created_at: 'desc' } });
    if (!dp?.granted) throw new AppError('CONSENT_REQUIRED', 'The parent consent is no longer active', 422);
    const claimed = await this.prisma.parent_link_invites.updateMany({ where: { id: inv.id, status: 'PENDING' }, data: { status: 'APPROVED' } });
    if (claimed.count !== 1) throw new AppError('INVITE_EXPIRED', 'This invite was already used', 410);
    await this.prisma.$transaction([
      this.prisma.players.update({ where: { id: p.id }, data: { owner_user_id: me.id, user_id: me.id, is_self: true, updated_at: now } }),
      this.prisma.users.update({ where: { id: me.id }, data: { age_status: 'TEEN_ACTIVE', age_declared_adult: false, name: me.name ?? p.first_name, city_id: me.city_id ?? p.city_id, last_active_role: 'STUDENT', updated_at: now } }),
      this.prisma.user_roles.upsert({ where: { user_id_role: { user_id: me.id, role: 'STUDENT' } }, update: {}, create: { user_id: me.id, role: 'STUDENT' } }),
      this.prisma.parent_links.create({ data: { id: newId(), teen_user_id: me.id, parent_user_id: inv.parent_user_id!, status: 'ACTIVE', consent_version: dp.text_version, created_at: now } }),
      this.prisma.audit_log.create({ data: { actor_user_id: inv.parent_user_id, action: 'TEEN_LOGIN_GIVEN', entity_type: 'player', entity_id: p.id, after: { teenUserId: me.id } as any, created_at: now } }),
    ]);
    await this.notifications.notify({ userId: inv.parent_user_id!, event: 'TEEN_LOGIN_CLAIMED', title: `${p.first_name} now has their own login`, body: 'You stay linked as the parent.' }).catch(() => undefined);
    return { teenUserId: me.id, playerId: p.id, status: 'ACTIVE' };
  }

  // ---------- jobs (U-BE-04) ----------
  /** Invites unanswered after 48 h expire; the teen is told so they can resend. */
  async expireInvites() {
    const now = this.clock.now();
    const due = await this.prisma.parent_link_invites.findMany({ where: { status: 'PENDING', expires_at: { lte: now } } });
    for (const i of due) {
      const r = await this.prisma.parent_link_invites.updateMany({ where: { id: i.id, status: 'PENDING' }, data: { status: 'EXPIRED' } });
      if (r.count !== 1) continue;
      const target = i.kind === 'TEEN_SIGNUP' ? i.teen_user_id : i.parent_user_id;
      if (target) await this.notifications.notify({ userId: target, event: 'PARENT_INVITE_EXPIRED', title: 'Invite expired', body: i.kind === 'TEEN_SIGNUP' ? 'Your parent did not answer in time. Send a new request.' : 'The login invite was not used in time. Send it again.', dedupeKey: `INVX:${i.id}` }).catch(() => undefined);
    }
    return due.length;
  }

  /** Daily: prompt parents when a managed child turns 13; convert teen accounts to adult accounts at 18 (link ends, data kept). */
  async birthdays() {
    const now = this.clock.now(); const today = dateStr(new Date(now.getTime() + 5.5 * 3_600_000)); // IST calendar day
    const y = Number(today.slice(0, 4)); const md = today.slice(5);
    const thirteen = [`${y - TEEN_MIN_AGE}-${md}`];
    if (md === '02-28' && (y % 4 !== 0 || (y % 100 === 0 && y % 400 !== 0))) thirteen.push(`${y - TEEN_MIN_AGE}-02-29`);
    const kids = await this.prisma.players.findMany({ where: { is_self: false, deleted_at: null, dob: { in: thirteen.map((d) => new Date(`${d}T00:00:00Z`)) } } });
    for (const k of kids) {
      await this.notifications.notify({ userId: k.owner_user_id, event: 'CHILD_TURNED_13', title: `${k.first_name} is 13 today`, body: `You can give ${k.first_name} their own login from their profile.`, deepLink: `khelveer://players/${k.id}`, dedupeKey: `T13:${k.id}:${y}` }).catch(() => undefined);
    }
    let converted = 0;
    const teens = await this.prisma.users.findMany({ where: { age_status: { in: ['TEEN_PENDING', 'TEEN_ACTIVE'] } }, select: { id: true } });
    for (const t of teens) {
      const p = await this.prisma.players.findFirst({ where: { owner_user_id: t.id, is_self: true, deleted_at: null } });
      if (!p || ageOn(dateStr(p.dob), now) < 18) continue;
      const link = await this.prisma.parent_links.findFirst({ where: { teen_user_id: t.id, status: 'ACTIVE' } });
      await this.prisma.$transaction([
        this.prisma.users.update({ where: { id: t.id }, data: { age_status: 'ADULT', age_declared_adult: true, updated_at: now } }),
        ...(link ? [this.prisma.parent_links.update({ where: { id: link.id }, data: { status: 'ENDED', ended_at: now } })] : []),
        this.prisma.audit_log.create({ data: { actor_user_id: null, action: 'TEEN_CONVERTED_TO_ADULT', entity_type: 'user', entity_id: t.id, created_at: now } }),
      ]);
      converted++;
      await this.notifications.notify({ userId: t.id, event: 'TEEN_NOW_ADULT', title: 'Welcome to your full account', body: 'You are 18 now. Your parent link has ended and your data is kept.', dedupeKey: `T18:${t.id}` }).catch(() => undefined);
      if (link) await this.notifications.notify({ userId: link.parent_user_id, event: 'TEEN_NOW_ADULT', title: `${p.first_name} turned 18`, body: 'Their account is now a full adult account. The parent link has ended.', dedupeKey: `T18P:${t.id}` }).catch(() => undefined);
    }
    return { promptedParents: kids.length, converted };
  }
}

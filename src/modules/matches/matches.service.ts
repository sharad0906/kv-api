import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { buildPage, PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { RALLY_RULESETS } from '../../domain/match-rules';
import { toE164 } from '../auth/auth.service';
import { dateStr } from '../me/presenters';
import { NotificationsService } from '../notifications/notifications.service';
import { MatchViewService, MATCH_INCLUDE } from './match-view.service';
import { positionError } from '../../domain/volleyball';
import { vbPatchSchema, VolleyballService } from './volleyball.service';

const slotInput = z.object({
  sideNo: z.union([z.literal(1), z.literal(2)]).optional(), playerId: z.string().uuid().optional(),
  invitePhone: z.string().regex(/^[6-9][0-9]{9}$/).optional(), inviteName: z.string().trim().max(60).optional(),
}).refine((s) => !!s.playerId !== !!s.invitePhone, { message: 'give playerId or invitePhone' });
const createSchema = z.object({
  sportCode: z.string().min(2).max(40), category: z.enum(['SINGLES', 'DOUBLES', 'MIXED_DOUBLES']),
  format: z.enum(['SINGLE_GAME', 'BEST_OF_3', 'BEST_OF_5']).default('BEST_OF_3'), pointsPerGame: z.union([z.literal(11), z.literal(15), z.literal(21)]).default(21),
  deuce: z.boolean().default(true), funCommentary: z.boolean().default(true), locale: z.enum(['en', 'hi']).default('en'),
  myPlayerId: z.string().uuid().optional(), players: z.array(slotInput).max(3),
  scorerMode: z.enum(['SELF', 'USER']).default('SELF'), scorerUserId: z.string().uuid().optional(),
  court: z.string().trim().max(40).optional(), scheduledAt: z.string().datetime().optional(),
  scoringMode: z.enum(['QUICK', 'DETAILED']).optional(), visibility: z.enum(['PUBLIC', 'FOLLOWERS', 'PRIVATE']).optional(),
});
const patchSchema = z.object({
  format: z.enum(['SINGLE_GAME', 'BEST_OF_3', 'BEST_OF_5']).optional(), pointsPerGame: z.union([z.literal(11), z.literal(15), z.literal(21)]).optional(),
  deuce: z.boolean().optional(), funCommentary: z.boolean().optional(), locale: z.enum(['en', 'hi']).optional(),
  scorerMode: z.enum(['SELF', 'USER']).optional(), scorerUserId: z.string().uuid().optional(),
  court: z.string().trim().max(40).nullable().optional(), scheduledAt: z.string().datetime().nullable().optional(),
  scoringMode: z.enum(['QUICK', 'DETAILED']).optional(), visibility: z.enum(['PUBLIC', 'FOLLOWERS', 'PRIVATE']).optional(),
}).merge(vbPatchSchema);
const inviteSchema = z.object({
  sideNo: z.union([z.literal(1), z.literal(2)]), slotNo: z.number().int().min(1).max(14).optional(), playerId: z.string().uuid().optional(),
  invitePhone: z.string().regex(/^[6-9][0-9]{9}$/).optional(), inviteName: z.string().trim().max(60).optional(), guestName: z.string().trim().min(1).max(60).optional(), position: z.enum(['SETTER', 'OUTSIDE_HITTER', 'MIDDLE_BLOCKER', 'OPPOSITE', 'DEFENSIVE_SPECIALIST', 'LIBERO']).optional(),
}).refine((s) => [s.playerId, s.invitePhone, s.guestName].filter(Boolean).length === 1, { message: 'give playerId or invitePhone' });
const acceptSchema = z.object({ playerId: z.string().uuid().optional(), token: z.string().min(8).max(80).optional() });
const listSchema = z.object({ status: z.enum(['SCHEDULED', 'LIVE', 'SUBMITTED', 'CONFIRMED', 'DISPUTED', 'VOIDED']).optional(), sportCode: z.string().max(40).optional(), needsMyAction: z.enum(['true', 'false']).optional() });

@Injectable()
export class MatchesService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService, private readonly notifications: NotificationsService, private readonly vb: VolleyballService) {}

  private link(id: string) { return `whistleup://matches/${id}`; }
  private notify(userId: string, event: string, title: string, body: string, matchId: string, key: string) {
    return this.notifications.notify({ userId, event, title, body, deepLink: this.link(matchId), dedupeKey: `${event}:${matchId}:${key}` }).catch(() => undefined);
  }

  private async ensureConsent(player: { id: string; dob: Date }, ownerId: string) {
    if (ageOn(dateStr(player.dob), this.clock.now()) >= 18) return;
    // a teen's consent is granted by the linked parent (D-203); a managed child's by the owning parent
    const teenOwner = (await this.prisma.parent_links.count({ where: { teen_user_id: ownerId, status: 'ACTIVE' } })) > 0;
    const c = await this.prisma.consents.findFirst({ where: { player_id: player.id, type: 'DATA_PROCESSING', ...(teenOwner ? {} : { parent_user_id: ownerId }) }, orderBy: { created_at: 'desc' } });
    if (!c?.granted) throw new AppError('CONSENT_REQUIRED', 'Parent consent is needed before a minor can play a match', 422);
  }
  private isMinor(p: { dob: Date }) { return ageOn(dateStr(p.dob), this.clock.now()) < 18; }
  private mixedOk(genders: string[]) { return !(genders.length === 2 && genders[0] === genders[1] && (genders[0] === 'MALE' || genders[0] === 'FEMALE')); }

  /** sport-aware validation (VB-BE-01): the sport must exist and have scoring enabled */
  private async scoringSport(code: string) {
    const sport = await this.prisma.sports.findUnique({ where: { code } });
    if (!sport) throw new AppError('NOT_FOUND', 'Sport not found', 404);
    if (!sport.scoring_enabled || (code !== 'VOLLEYBALL' && !RALLY_RULESETS[code])) throw new AppError('VALIDATION_FAILED', 'Match scoring is not available for this sport yet', 422, [{ field: 'sportCode', message: 'unsupported sport' }]);
  }

  async create(user: AuthUser, raw: unknown) {
    if ((raw as any)?.sportCode === 'VOLLEYBALL') return this.vb.create(user, raw);
    const b = parse(createSchema, raw);
    await this.scoringSport(b.sportCode);
    const per = b.category === 'SINGLES' ? 1 : 2;
    const mine = b.myPlayerId
      ? await this.prisma.players.findFirst({ where: { id: b.myPlayerId, owner_user_id: user.id, deleted_at: null } })
      : await this.prisma.players.findFirst({ where: { owner_user_id: user.id, is_self: true, deleted_at: null } });
    if (!mine) throw new AppError(b.myPlayerId ? 'NOT_FOUND' : 'VALIDATION_FAILED', b.myPlayerId ? 'Player not found' : 'Create your player profile first', b.myPlayerId ? 404 : 422);
    await this.ensureConsent(mine, user.id);
    // fill sides: explicit sideNo wins, else side 1 first
    const count = { 1: 1, 2: 0 } as Record<number, number>;
    const placed: { side: 1 | 2; input: z.infer<typeof slotInput> }[] = [];
    for (const p of b.players.filter((x) => x.sideNo)) { placed.push({ side: p.sideNo!, input: p }); count[p.sideNo!]++; }
    for (const p of b.players.filter((x) => !x.sideNo)) { const s: 1 | 2 = count[1] < per ? 1 : 2; placed.push({ side: s, input: p }); count[s]++; }
    if (count[1] !== per || count[2] !== per) throw new AppError('VALIDATION_FAILED', `${b.category} needs ${per} player(s) per side`, 400, [{ field: 'players', message: `need ${per} per side` }]);
    const ids = [mine.id, ...placed.map((p) => p.input.playerId).filter(Boolean) as string[]];
    if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION_FAILED', 'A player appears twice', 400, [{ field: 'players', message: 'duplicate player' }]);
    const phones = placed.map((p) => p.input.invitePhone).filter(Boolean) as string[];
    if (new Set(phones).size !== phones.length) throw new AppError('VALIDATION_FAILED', 'A phone is invited twice', 400, [{ field: 'players', message: 'duplicate invite' }]);
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    if (phones.includes(me.phone_e164.replace(/^\+91/, ''))) throw new AppError('VALIDATION_FAILED', 'You cannot invite yourself', 400, [{ field: 'players', message: 'self invite' }]);
    const found = await this.prisma.players.findMany({ where: { id: { in: ids }, deleted_at: null } });
    if (found.length !== ids.length) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const byId = new Map(found.map((p) => [p.id, p]));
    // slot rows
    const rows: any[] = [];
    const slotNo = { 1: 0, 2: 0 } as Record<number, number>;
    const push = (side: 1 | 2, r: any) => rows.push({ id: newId(), side_no: side, slot_no: ++slotNo[side], ...r });
    push(1, { player_id: mine.id, status: 'ACCEPTED', parent_approval: this.isMinor(mine) ? 'APPROVED' : 'NOT_REQUIRED', parent_user_id: this.isMinor(mine) ? user.id : null, accepted_at: this.clock.now() });
    for (const { side, input } of placed.sort((a, b) => a.side - b.side)) {
      if (input.playerId) {
        const p = byId.get(input.playerId)!;
        if (p.owner_user_id === user.id) { await this.ensureConsent(p, user.id); push(side, { player_id: p.id, status: 'ACCEPTED', parent_approval: this.isMinor(p) ? 'APPROVED' : 'NOT_REQUIRED', parent_user_id: this.isMinor(p) ? user.id : null, accepted_at: this.clock.now() }); }
        else push(side, { player_id: p.id, status: 'INVITED', parent_approval: this.isMinor(p) ? 'PENDING' : 'NOT_REQUIRED', parent_user_id: this.isMinor(p) ? p.owner_user_id : null });
      } else push(side, { status: 'INVITED', invite_phone: toE164(input.invitePhone!), invite_name: input.inviteName ?? null, invite_token: randomBytes(12).toString('base64url') });
    }
    if (b.category === 'MIXED_DOUBLES') {
      for (const side of [1, 2]) if (!this.mixedOk(rows.filter((r) => r.side_no === side && r.player_id).map((r) => byId.get(r.player_id)!.gender))) throw new AppError('VALIDATION_FAILED', 'Mixed doubles needs one man and one woman per side', 422, [{ field: 'players', message: 'mixed gender' }]);
    }
    let scorerUserId: string | null = null;
    if (b.scorerMode === 'USER') {
      if (!b.scorerUserId) throw new AppError('VALIDATION_FAILED', 'scorerUserId is required', 400, [{ field: 'scorerUserId', message: 'required' }]);
      await this.checkScorer(b.scorerUserId, rows.filter((r) => r.player_id).map((r) => byId.get(r.player_id)!.owner_user_id).concat(user.id === b.scorerUserId ? [user.id] : []));
      scorerUserId = b.scorerUserId;
    }
    const id = newId();
    await this.prisma.$transaction(async (tx) => {
      await tx.matches.create({ data: {
        id, kind: 'FRIENDLY', visibility: b.visibility ?? 'FOLLOWERS', scoring_mode: b.scoringMode ?? (scorerUserId ? 'DETAILED' : 'QUICK'), sport_code: b.sportCode, category: b.category, status: 'SCHEDULED', created_by_user_id: user.id, scorer_user_id: scorerUserId, court: b.court ?? null,
        scheduled_at: b.scheduledAt ? new Date(b.scheduledAt) : null, format: b.format, points_per_game: b.pointsPerGame, deuce_enabled: b.deuce, fun_commentary: b.funCommentary, locale: b.locale,
      } });
      await tx.match_sides.createMany({ data: [{ match_id: id, side_no: 1 }, { match_id: id, side_no: 2 }] });
      await tx.match_side_players.createMany({ data: rows.map((r) => ({ match_id: id, ...r })) });
    });
    // notify invited people
    for (const r of rows.filter((x) => x.status === 'INVITED')) {
      const target = r.player_id ? byId.get(r.player_id)!.owner_user_id : (await this.prisma.users.findUnique({ where: { phone_e164: r.invite_phone } }))?.id;
      if (target) await this.notify(target, 'MATCH_INVITE', r.parent_approval === 'PENDING' ? 'Parent approval needed' : 'Match invite', r.parent_approval === 'PENDING' ? 'Your child has been added to a match. Approve to let them play.' : 'You have been invited to a match.', id, `${r.side_no}${r.slot_no}`);
    }
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }

  private async checkScorer(scorerUserId: string, participantOwners: string[]) {
    const u = await this.prisma.users.findUnique({ where: { id: scorerUserId } });
    if (!u || u.deleted_at || u.is_suspended) throw new AppError('NOT_FOUND', 'Scorer not found', 404);
    if (participantOwners.includes(scorerUserId)) throw new AppError('VALIDATION_FAILED', 'The scorer cannot be a player in the match', 422, [{ field: 'scorerUserId', message: 'scorer plays in this match' }]);
  }

  async get(user: AuthUser, id: string) {
    const m = await this.view.load(id);
    if (!(await this.view.canView(m, user.id)) && !this.view.isAdmin(user.roles)) throw new AppError('NOT_FOUND', 'Match not found', 404);
    return this.view.dto(m, user.id, user.roles);
  }

  async list(user: AuthUser, q0: Record<string, any>, page: PageParams) {
    const q = parse(listSchema, { status: q0.status || undefined, sportCode: q0.sportCode || undefined, needsMyAction: q0.needsMyAction || undefined });
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    const rows = await this.prisma.matches.findMany({
      where: {
        ...(q.status ? { status: q.status } : {}), ...(q.sportCode ? { sport_code: q.sportCode } : {}),
        OR: [{ created_by_user_id: user.id }, { scorer_user_id: user.id }, { pending_scorer_user_id: user.id }, { match_side_players: { some: { players: { owner_user_id: user.id } } } }, { match_side_players: { some: { invite_phone: me.phone_e164, player_id: null } } }],
      },
      include: MATCH_INCLUDE, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 200,
    });
    const dtos = [];
    for (const m of rows) dtos.push(await this.view.dto(m, user.id, user.roles));
    const all = q.needsMyAction === 'true' ? dtos.filter((d) => d.me.needsMyAction) : dtos;
    const off = page.cursor?.o ? Number(page.cursor.o) : 0;
    return { ...buildPage(all.slice(off, off + page.limit + 1), page.limit, () => ({ o: off + page.limit })) };
  }

  /** PUBLIC same-city live matches plus every live match the viewer may see (D-96) */
  async live(user: AuthUser, q: Record<string, any>, page: PageParams) {
    const off = page.cursor?.o ? Number(page.cursor.o) : 0;
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    const rows = await this.prisma.matches.findMany({
      where: { status: 'LIVE', ...(q.sportCode ? { sport_code: String(q.sportCode) } : {}) }, include: MATCH_INCLUDE,
      orderBy: [{ started_at: 'desc' }, { id: 'desc' }], take: 300,
    });
    const cities = new Map((await this.prisma.users.findMany({ where: { id: { in: [...new Set(rows.map((r: any) => r.created_by_user_id))] as string[] } }, select: { id: true, city_id: true } })).map((u) => [u.id, u.city_id]));
    const seen: any[] = [];
    for (const m of rows) {
      const sameCity = !!me.city_id && (cities.get(m.created_by_user_id) === me.city_id || m.match_side_players.some((x: any) => x.players?.city_id === me.city_id));
      const ok = this.view.isAdmin(user.roles) || (sameCity && (await this.view.effectiveVisibility(m)) === 'PUBLIC') || (await this.view.canView(m, user.id));
      if (ok) seen.push(m);
    }
    const dtos = [];
    for (const m of seen.slice(off, off + page.limit + 1)) dtos.push(await this.view.dto(m, user.id, user.roles));
    return buildPage(dtos, page.limit, () => ({ o: off + page.limit }));
  }

  /** a parent (owner of a minor player in the match) opts the match in to PUBLIC, or withdraws */
  async publicConsent(user: AuthUser, id: string, raw: unknown) {
    const { allow } = parse(z.object({ allow: z.boolean() }), raw);
    const m = await this.view.load(id);
    const mine = m.match_side_players.filter((x: any) => x.players?.owner_user_id === user.id && ageOn(dateStr(x.players.dob), this.clock.now()) < 18);
    if (!mine.length) throw new AppError('NOT_FOUND', 'Match not found', 404);
    await this.prisma.match_side_players.updateMany({ where: { id: { in: mine.map((x: any) => x.id) } }, data: { public_ok: allow } });
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }

  async patch(user: AuthUser, id: string, raw: unknown) {
    const b = parse(patchSchema, raw);
    const m = await this.view.load(id);
    if (m.created_by_user_id !== user.id && !this.view.isAdmin(user.roles)) throw new AppError('FORBIDDEN', 'Only the organiser can change settings', 403);
    if (b.visibility && ['SCHEDULED', 'LIVE'].includes(m.status) && Object.keys(b).every((k) => ['scoringMode', 'visibility'].includes(k))) {
      if (b.scoringMode === 'QUICK' && m.scoring_mode === 'DETAILED') throw new AppError('CONFLICT', 'A match cannot switch back to quick scoring', 409);
      await this.prisma.matches.update({ where: { id }, data: { visibility: b.visibility, ...(b.scoringMode ? { scoring_mode: b.scoringMode } : {}), updated_at: this.clock.now() } });
      return this.view.dto(await this.view.load(id), user.id, user.roles);
    }
    if (b.scoringMode) {
      if (b.scoringMode === 'QUICK' && m.scoring_mode === 'DETAILED') throw new AppError('CONFLICT', 'A match cannot switch back to quick scoring', 409);
      if (!['SCHEDULED', 'LIVE'].includes(m.status)) throw new AppError('CONFLICT', 'The match is over', 409);
      if (m.status === 'LIVE' && Object.keys(b).some((k) => k !== 'scoringMode')) throw new AppError('CONFLICT', 'Only the scoring mode can change during a match', 409);
      if (m.status === 'LIVE' && !this.view.canScore(m, user.id) && m.created_by_user_id !== user.id && !this.view.isAdmin(user.roles)) throw new AppError('FORBIDDEN', 'Only the scorer can change the scoring mode', 403);
      if (m.status === 'LIVE') {
        await this.prisma.matches.update({ where: { id }, data: { scoring_mode: b.scoringMode, updated_at: this.clock.now() } });
        return this.view.dto(await this.view.load(id), user.id, user.roles);
      }
    }
    if (m.status !== 'SCHEDULED') throw new AppError('CONFLICT', 'Settings can only change before the match starts', 409);
    const isVb = m.sport_code === 'VOLLEYBALL';
    if (!isVb && (b.volleyball || b.teamNames)) throw new AppError('VALIDATION_FAILED', 'Volleyball settings apply to volleyball matches only', 422, [{ field: 'volleyball', message: 'not a volleyball match' }]);
    if (isVb && (b.format || b.pointsPerGame || b.deuce !== undefined)) throw new AppError('VALIDATION_FAILED', 'Use volleyball{setsToWin, pointsPerSet} for volleyball matches', 422, [{ field: 'format', message: 'use volleyball settings' }]);
    if (m.kind === 'TOURNAMENT' && (b.format || b.pointsPerGame || b.deuce !== undefined)) throw new AppError('CONFLICT', 'Tournament rules are set by the category', 409);
    const data: any = {};
    if (b.format) data.format = b.format; if (b.pointsPerGame) data.points_per_game = b.pointsPerGame;
    if (b.deuce !== undefined) data.deuce_enabled = b.deuce; if (b.funCommentary !== undefined) data.fun_commentary = b.funCommentary;
    if (b.locale) data.locale = b.locale; if (b.court !== undefined) data.court = b.court;
    if (b.scheduledAt !== undefined) data.scheduled_at = b.scheduledAt ? new Date(b.scheduledAt) : null;
    if (b.scoringMode) data.scoring_mode = b.scoringMode;
    if (b.visibility) data.visibility = b.visibility;
    if (isVb) { Object.assign(data, await this.vb.settingsPatch(m, b)); await this.vb.applyTeamNames(id, b.teamNames); }
    if (b.scorerMode === 'SELF') data.scorer_user_id = null;
    if (b.scorerMode === 'USER' || (!b.scorerMode && b.scorerUserId)) {
      if (!b.scorerUserId) throw new AppError('VALIDATION_FAILED', 'scorerUserId is required', 400, [{ field: 'scorerUserId', message: 'required' }]);
      await this.checkScorer(b.scorerUserId, m.match_side_players.map((s: any) => s.players?.owner_user_id).filter(Boolean));
      if (m.session_id && !(await this.prisma.session_members.count({ where: { session_id: m.session_id, user_id: b.scorerUserId, status: 'ACCEPTED' } }))) throw new AppError('VALIDATION_FAILED', 'The scorer must be an accepted member of the session', 422, [{ field: 'scorerUserId', message: 'not a session member' }]);
      data.scorer_user_id = b.scorerUserId;
    }
    await this.prisma.matches.update({ where: { id }, data: { ...data, updated_at: this.clock.now() } });
    if (data.scorer_user_id && data.scorer_user_id !== m.scorer_user_id) await this.notify(data.scorer_user_id, 'MATCH_SCORER_ASSIGNED', 'You are the scorer', 'You have been chosen to score a match.', id, 'scorer');
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }

  async addInvite(user: AuthUser, id: string, raw: unknown) {
    const b = parse(inviteSchema, raw);
    const m = await this.view.load(id);
    if (m.created_by_user_id !== user.id) throw new AppError('FORBIDDEN', 'Only the organiser can invite', 403);
    if (m.status !== 'SCHEDULED') throw new AppError('CONFLICT', 'Players can only change before the match starts', 409);
    const slot = m.match_side_players.find((s: any) => s.side_no === b.sideNo && (b.slotNo ? s.slot_no === b.slotNo : s.status !== 'ACCEPTED'));
    if (!slot) throw new AppError('CONFLICT', 'No open slot on that side', 409);
    if (slot.status === 'ACCEPTED') throw new AppError('CONFLICT', 'That slot is already accepted', 409);
    let data: any; let target: string | undefined;
    if (b.guestName && m.sport_code !== 'VOLLEYBALL') throw new AppError('VALIDATION_FAILED', 'Guests are for volleyball friendlies only', 422, [{ field: 'guestName', message: 'not allowed' }]);
    if (b.slotNo && b.slotNo > 2 && m.sport_code !== 'VOLLEYBALL') throw new AppError('CONFLICT', 'No open slot on that side', 409);
    if (b.guestName) {
      data = { player_id: null, is_guest: true, guest_name: b.guestName, status: 'ACCEPTED', parent_approval: 'NOT_REQUIRED', parent_user_id: null, invite_phone: null, invite_token: null, invite_name: null, accepted_at: this.clock.now() };
    } else if (b.playerId) {
      const p = await this.prisma.players.findFirst({ where: { id: b.playerId, deleted_at: null } });
      if (!p) throw new AppError('NOT_FOUND', 'Player not found', 404);
      if (m.match_side_players.some((s: any) => s.player_id === p.id && s.id !== slot.id)) throw new AppError('CONFLICT', 'Player is already in this match', 409);
      if (p.owner_user_id === user.id) { await this.ensureConsent(p, user.id); data = { player_id: p.id, status: 'ACCEPTED', parent_approval: this.isMinor(p) ? 'APPROVED' : 'NOT_REQUIRED', parent_user_id: this.isMinor(p) ? user.id : null, accepted_at: this.clock.now(), invite_phone: null, invite_token: null, invite_name: null }; } else {
        data = { player_id: p.id, status: 'INVITED', parent_approval: this.isMinor(p) ? 'PENDING' : 'NOT_REQUIRED', parent_user_id: this.isMinor(p) ? p.owner_user_id : null, invite_phone: null, invite_token: null, invite_name: null, accepted_at: null }; target = p.owner_user_id;
      }
    } else {
      const e164 = toE164(b.invitePhone!);
      if (m.match_side_players.some((s: any) => s.invite_phone === e164 && s.id !== slot.id)) throw new AppError('CONFLICT', 'That phone is already invited', 409);
      data = { player_id: null, status: 'INVITED', parent_approval: 'NOT_REQUIRED', parent_user_id: null, invite_phone: e164, invite_name: b.inviteName ?? null, invite_token: randomBytes(12).toString('base64url'), accepted_at: null };
      target = (await this.prisma.users.findUnique({ where: { phone_e164: e164 } }))?.id;
    }
    if (b.position) { if (m.sport_code !== 'VOLLEYBALL') throw new AppError('VALIDATION_FAILED', 'Playing positions are for volleyball', 422, [{ field: 'position', message: 'not allowed' }]); const pe = positionError(slot.role, b.position); if (pe) throw new AppError('VALIDATION_FAILED', pe, 422, [{ field: 'position', message: pe }]); data.playing_position = b.position; }
    await this.prisma.match_side_players.update({ where: { id: slot.id }, data });
    const after = await this.view.load(id);
    if (b.playerId && after.category === 'MIXED_DOUBLES') {
      const g = after.match_side_players.filter((s: any) => s.side_no === b.sideNo && s.players).map((s: any) => s.players.gender);
      if (!this.mixedOk(g)) { await this.prisma.match_side_players.update({ where: { id: slot.id }, data: { player_id: slot.player_id, status: slot.status, parent_approval: slot.parent_approval, parent_user_id: slot.parent_user_id, invite_phone: slot.invite_phone, invite_token: slot.invite_token, invite_name: slot.invite_name } }); throw new AppError('VALIDATION_FAILED', 'Mixed doubles needs one man and one woman per side', 422); }
    }
    if (target) await this.notify(target, 'MATCH_INVITE', 'Match invite', 'You have been invited to a match.', id, `${slot.side_no}${slot.slot_no}-${Date.now()}`);
    return this.view.dto(after, user.id, user.roles);
  }

  /** the slot the caller may act on (accept/decline) */
  private async mySlot(user: AuthUser, m: any, b: { playerId?: string; token?: string }) {
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    let slot: any;
    if (b.token) {
      slot = m.match_side_players.find((s: any) => s.invite_token && s.invite_token === b.token);
      if (!slot) throw new AppError('NOT_FOUND', 'Invite not found or already used', 404);
    } else {
      slot = m.match_side_players.find((s: any) => s.status === 'INVITED' && s.players?.owner_user_id === user.id && (!b.playerId || s.player_id === b.playerId))
        ?? m.match_side_players.find((s: any) => s.status === 'INVITED' && !s.player_id && s.invite_phone === me.phone_e164);
    }
    if (!slot) throw new AppError('NOT_FOUND', 'No pending invite for you in this match', 404);
    if (slot.status !== 'INVITED') throw new AppError('CONFLICT', 'This invite was already answered', 409);
    return slot;
  }

  async accept(user: AuthUser, id: string, raw: unknown) {
    const b = parse(acceptSchema, raw);
    const m = await this.view.load(id);
    if (m.status !== 'SCHEDULED') throw new AppError('CONFLICT', 'The match has already started', 409);
    const slot = await this.mySlot(user, m, b);
    let player = slot.players;
    if (!slot.player_id) {
      const pid = b.playerId ?? (await this.prisma.players.findFirst({ where: { owner_user_id: user.id, is_self: true, deleted_at: null } }))?.id;
      if (!pid) throw new AppError('VALIDATION_FAILED', 'Choose the player who will take this slot', 422, [{ field: 'playerId', message: 'required' }]);
      player = await this.prisma.players.findFirst({ where: { id: pid, owner_user_id: user.id, deleted_at: null } });
      if (!player) throw new AppError('NOT_FOUND', 'Player not found', 404);
      if (m.match_side_players.some((s: any) => s.player_id === player.id)) throw new AppError('CONFLICT', 'That player is already in this match', 409);
      if (m.scorer_user_id === user.id) throw new AppError('CONFLICT', 'You are the scorer of this match', 409);
      if (m.category === 'MIXED_DOUBLES') {
        const g = m.match_side_players.filter((s: any) => s.side_no === slot.side_no && s.players).map((s: any) => s.players.gender).concat(player.gender);
        if (!this.mixedOk(g)) throw new AppError('VALIDATION_FAILED', 'Mixed doubles needs one man and one woman per side', 422);
      }
    }
    const minor = this.isMinor(player);
    if (minor) await this.ensureConsent(player, user.id);
    await this.prisma.match_side_players.update({ where: { id: slot.id }, data: {
      player_id: player.id, status: 'ACCEPTED', accepted_at: this.clock.now(), invite_token: null, parent_approval: minor ? 'APPROVED' : 'NOT_REQUIRED', parent_user_id: minor ? user.id : null,
    } });
    if (m.session_id) await this.prisma.session_members.updateMany({ where: { session_id: m.session_id, user_id: user.id, status: 'INVITED' }, data: { status: 'ACCEPTED' } }); // accepting the match joins the session
    await this.notify(m.created_by_user_id, 'MATCH_INVITE_ACCEPTED', 'Player joined', 'A player accepted your match invite.', id, `acc-${slot.id}`);
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }

  async decline(user: AuthUser, id: string, raw: unknown) {
    const b = parse(acceptSchema, raw);
    const m = await this.view.load(id);
    if (m.status !== 'SCHEDULED') throw new AppError('CONFLICT', 'The match has already started', 409);
    const slot = await this.mySlot(user, m, b);
    await this.prisma.match_side_players.update({ where: { id: slot.id }, data: { status: 'DECLINED', parent_approval: slot.parent_approval === 'PENDING' ? 'DECLINED' : slot.parent_approval, invite_token: null } });
    await this.notify(m.created_by_user_id, 'MATCH_INVITE_DECLINED', 'Invite declined', 'A player declined your match invite.', id, `dec-${slot.id}`);
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }

  async invitePreview(user: AuthUser, token: string) {
    const slot = await this.prisma.match_side_players.findUnique({ where: { invite_token: token }, include: { matches: { include: { users_matches_created_by_user_idTousers: true } } } });
    if (!slot) throw new AppError('NOT_FOUND', 'Invite not found or already used', 404);
    const m = slot.matches; const c = m.users_matches_created_by_user_idTousers;
    return {
      matchId: m.id, sportCode: m.sport_code, category: m.category, sideNo: slot.side_no, slotNo: slot.slot_no, status: slot.status,
      invitedBy: c.name ? `${c.name.split(/\s+/)[0]} ${c.name.split(/\s+/)[1]?.charAt(0) ?? ''}`.trim() : 'A player', format: m.format, pointsPerGame: m.points_per_game,
    };
  }

  async start(user: AuthUser, id: string) {
    const m = await this.view.load(id);
    if (!this.view.canScore(m, user.id)) throw new AppError('FORBIDDEN', 'Only the scorer can start this match', 403);
    if (m.status !== 'SCHEDULED') throw new AppError('CONFLICT', 'The match was already started', 409);
    const dto = await this.view.dto(m, user.id, user.roles);
    if (!dto.ready) throw new AppError('PLAYERS_PENDING', 'Waiting for every player to accept (and a parent to approve minors)', 409);
    const now = this.clock.now();
    await this.prisma.$transaction(async (tx) => {
      await tx.matches.update({ where: { id }, data: { status: 'LIVE', started_at: now, updated_at: now, rally_version: { increment: 1 } } });
      await tx.match_games.upsert({ where: { match_id_game_no: { match_id: id, game_no: 1 } }, update: {}, create: { match_id: id, game_no: 1 } });
    });
    return this.view.liveDto(await this.view.load(id));
  }
}

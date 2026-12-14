import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { formatOf, lineupErrors, maxSets, POSITIONS, positionError, resolveSetup, rosterErrors, VbResolved, VbRole } from '../../domain/volleyball';
import { toE164 } from '../auth/auth.service';
import { dateStr } from '../me/presenters';
import { NotificationsService } from '../notifications/notifications.service';
import { MatchViewService } from './match-view.service';
import { TeamsService } from './teams.service';

const bad = (field: string, message: string, status = 422) => new AppError('VALIDATION_FAILED', message, status, [{ field, message }]);

const settingsShape = {
  mode: z.enum(['ROTATION', 'FIXED']), setsToWin: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  pointsPerSet: z.union([z.literal(15), z.literal(21), z.literal(25)]), decidingSetPoints: z.number().int().min(11).max(25), liberoEnabled: z.boolean(),
};
const teamNames = z.object({ side1: z.string().trim().min(1).max(40).optional(), side2: z.string().trim().min(1).max(40).optional() });
export const vbPatchSchema = z.object({ volleyball: z.object(settingsShape).partial().optional(), teamNames: teamNames.optional() });

const playerInput = z.object({
  sideNo: z.union([z.literal(1), z.literal(2)]), role: z.enum(['STARTER', 'BENCH', 'LIBERO']).default('STARTER'),
  playerId: z.string().uuid().optional(), invitePhone: z.string().regex(/^[6-9][0-9]{9}$/).optional(), inviteName: z.string().trim().max(60).optional(),
  guestName: z.string().trim().min(1).max(60).optional(), position: z.enum(POSITIONS).nullable().optional(),
}).refine((s) => [s.playerId, s.invitePhone, s.guestName].filter(Boolean).length === 1, { message: 'give exactly one of playerId, invitePhone, guestName' });
const createSchema = z.object({
  sportCode: z.literal('VOLLEYBALL'),
  volleyball: z.object({ ...settingsShape, mode: settingsShape.mode.optional(), setsToWin: settingsShape.setsToWin.default(2), pointsPerSet: settingsShape.pointsPerSet.optional(), decidingSetPoints: settingsShape.decidingSetPoints.optional(), liberoEnabled: settingsShape.liberoEnabled.default(false), teamSize: z.number().int().min(1).max(9) }),
  teamNames: teamNames.optional(),
  sides: z.array(z.object({ sideNo: z.union([z.literal(1), z.literal(2)]), teamId: z.string().uuid().optional(), saveAsTeam: z.object({ name: z.string().trim().min(2).max(40) }).optional() })).max(2).default([]),
  funCommentary: z.boolean().default(true), locale: z.enum(['en', 'hi']).default('en'),
  myPlayerId: z.string().uuid().optional(), mySideNo: z.union([z.literal(1), z.literal(2)]).default(1), myRole: z.enum(['STARTER', 'BENCH']).default('STARTER'),
  players: z.array(playerInput).max(26),
  scorerMode: z.enum(['SELF', 'USER']).default('SELF'), scorerUserId: z.string().uuid().optional(),
  court: z.string().trim().max(40).optional(), scheduledAt: z.string().datetime().optional(),
  scoringMode: z.enum(['QUICK', 'DETAILED']).optional(), visibility: z.enum(['PUBLIC', 'FOLLOWERS', 'PRIVATE']).optional(),
}).passthrough();
const positionsSchema = z.object({ positions: z.array(z.object({ sideNo: z.union([z.literal(1), z.literal(2)]), slotNo: z.number().int().min(1).max(14), position: z.enum(POSITIONS).nullable() })).min(1).max(28) });
const lineupSchema = z.object({
  setNo: z.number().int().min(1).max(5), side: z.union([z.literal(1), z.literal(2)]),
  positions: z.array(z.object({ position: z.number().int().min(1).max(6), slotNo: z.number().int().min(1).max(14) })).max(6),
});

/** The columns a resolved volleyball setup writes on `matches` (format/points_per_game keep shared views working). */
export const vbColumns = (v: VbResolved) => ({
  team_size: v.teamSize, vb_mode: v.mode, sets_to_win: v.setsToWin, points_per_set: v.pointsPerSet, deciding_set_points: v.decidingSetPoints, libero_enabled: v.liberoEnabled,
  format: formatOf(v.setsToWin), points_per_game: v.pointsPerSet,
});

@Injectable()
export class VolleyballService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService, private readonly notifications: NotificationsService, private readonly teams: TeamsService) {}

  private isMinor(p: { dob: Date }) { return ageOn(dateStr(p.dob), this.clock.now()) < 18; }
  private async ensureConsent(player: { id: string; dob: Date }, ownerId: string) {
    if (!this.isMinor(player)) return;
    // a teen's consent is granted by the linked parent (D-203); a managed child's by the owning parent
    const teenOwner = (await this.prisma.parent_links.count({ where: { teen_user_id: ownerId, status: 'ACTIVE' } })) > 0;
    const c = await this.prisma.consents.findFirst({ where: { player_id: player.id, type: 'DATA_PROCESSING', ...(teenOwner ? {} : { parent_user_id: ownerId }) }, orderBy: { created_at: 'desc' } });
    if (!c?.granted) throw new AppError('CONSENT_REQUIRED', 'Parent consent is needed before a minor can play a match', 422);
  }

  /** VB-BE-03: a friendly volleyball match between two teams */
  async create(user: AuthUser, raw: unknown) {
    const b = parse(createSchema, raw);
    const sport = await this.prisma.sports.findUnique({ where: { code: 'VOLLEYBALL' } });
    if (!sport?.scoring_enabled) throw bad('sportCode', 'Match scoring is not available for this sport yet');
    const { value: v, errors } = resolveSetup(b.volleyball);
    if (errors.length) throw new AppError('VALIDATION_FAILED', errors[0].message, 422, errors);
    const mine = b.myPlayerId
      ? await this.prisma.players.findFirst({ where: { id: b.myPlayerId, owner_user_id: user.id, deleted_at: null } })
      : await this.prisma.players.findFirst({ where: { owner_user_id: user.id, is_self: true, deleted_at: null } });
    if (!mine) throw new AppError(b.myPlayerId ? 'NOT_FOUND' : 'VALIDATION_FAILED', b.myPlayerId ? 'Player not found' : 'Create your player profile first', b.myPlayerId ? 404 : 422);
    await this.ensureConsent(mine, user.id);

    // sides: a saved team ({teamId}) or ad-hoc players (optionally saved as a team afterwards, saveAsTeam)
    const sideCfg = (n: number) => b.sides.find((x) => x.sideNo === n);
    if (new Set(b.sides.map((x) => x.sideNo)).size !== b.sides.length) throw bad('sides', 'A side is listed twice', 400);
    const teamOf = new Map<number, any>();
    for (const sd of b.sides) {
      if (!sd.teamId) continue;
      if (sd.saveAsTeam) throw bad('sides', 'A side with a saved team cannot also be saved as a new team');
      if (b.players.some((p) => p.sideNo === sd.sideNo)) throw bad('players', `Side ${sd.sideNo} uses a saved team: do not list players for it`);
      const t = await this.prisma.teams.findFirst({ where: { id: sd.teamId, deleted_at: null, sport_code: 'VOLLEYBALL' }, include: { team_members: { orderBy: { sort_order: 'asc' } } } });
      if (!t) throw new AppError('NOT_FOUND', 'Team not found', 404);
      teamOf.set(sd.sideNo, t);
    }
    if (teamOf.size === 2 && teamOf.get(1).id === teamOf.get(2).id) throw bad('sides', 'The two sides are the same team');
    const entries: any[] = [];
    if (!teamOf.has(b.mySideNo)) entries.push({ sideNo: b.mySideNo, role: b.myRole as VbRole, playerId: mine.id, me: true });
    for (const [sideNo, t] of teamOf) for (const m of t.team_members) entries.push({ sideNo, role: m.role as VbRole, position: m.playing_position, ...(m.is_guest ? { guestName: m.guest_name } : { playerId: m.player_id }) });
    entries.push(...b.players);
    for (const e of entries) { const pe = positionError(e.role, e.position); if (pe) throw bad('players.position', pe); }
    for (const side of [1, 2]) {
      const errs = rosterErrors(entries.filter((e) => e.sideNo === side).map((e) => e.role), v.teamSize, v.liberoEnabled);
      if (errs.length) throw bad('players', `Side ${side} ${errs[0]}`);
    }
    const ids = entries.map((e) => e.playerId).filter(Boolean) as string[];
    if (new Set(ids).size !== ids.length) throw bad('players', 'A player appears twice', 400);
    const phones = entries.map((e) => e.invitePhone).filter(Boolean) as string[];
    if (new Set(phones).size !== phones.length) throw bad('players', 'A phone is invited twice', 400);
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    if (phones.includes(me.phone_e164.replace(/^\+91/, ''))) throw bad('players', 'You cannot invite yourself', 400);
    const found = await this.prisma.players.findMany({ where: { id: { in: ids }, deleted_at: null } });
    if (found.length !== ids.length) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const byId = new Map(found.map((p) => [p.id, p]));

    // slot numbers: starters (listed order, organiser first), then bench, then libero, per side
    const order: Record<VbRole, number> = { STARTER: 0, BENCH: 1, LIBERO: 2 };
    const rows: any[] = [];
    for (const side of [1, 2] as const) {
      const sorted = entries.filter((e) => e.sideNo === side).map((e, i) => ({ e, i })).sort((x, y) => order[x.e.role as VbRole] - order[y.e.role as VbRole] || x.i - y.i);
      sorted.forEach(({ e }, k) => {
        const base = { id: newId(), side_no: side, slot_no: k + 1, role: e.role, playing_position: e.position ?? (e.role === 'LIBERO' ? 'LIBERO' : null) };
        if (e.guestName) rows.push({ ...base, is_guest: true, guest_name: e.guestName, status: 'ACCEPTED', parent_approval: 'NOT_REQUIRED', accepted_at: this.clock.now() });
        else if (e.invitePhone) rows.push({ ...base, status: 'INVITED', invite_phone: toE164(e.invitePhone), invite_name: e.inviteName ?? null, invite_token: randomBytes(12).toString('base64url') });
        else {
          const p = byId.get(e.playerId)!; const mineOwn = p.owner_user_id === user.id; const minor = this.isMinor(p);
          rows.push({ ...base, player_id: p.id, status: mineOwn ? 'ACCEPTED' : 'INVITED', parent_approval: minor ? (mineOwn ? 'APPROVED' : 'PENDING') : 'NOT_REQUIRED', parent_user_id: minor ? (mineOwn ? user.id : p.owner_user_id) : null, accepted_at: mineOwn ? this.clock.now() : null });
        }
      });
    }
    for (const r of rows) if (r.player_id && r.status === 'ACCEPTED' && r.parent_approval === 'APPROVED') await this.ensureConsent(byId.get(r.player_id)!, user.id);

    let scorerUserId: string | null = null;
    if (b.scorerMode === 'USER') {
      if (!b.scorerUserId) throw bad('scorerUserId', 'scorerUserId is required', 400);
      const u = await this.prisma.users.findUnique({ where: { id: b.scorerUserId } });
      if (!u || u.deleted_at || u.is_suspended) throw new AppError('NOT_FOUND', 'Scorer not found', 404);
      const owners = rows.filter((r) => r.player_id).map((r) => byId.get(r.player_id)!.owner_user_id);
      if (owners.includes(b.scorerUserId) || b.scorerUserId === user.id && owners.includes(user.id)) throw bad('scorerUserId', 'The scorer cannot be a player in the match');
      scorerUserId = b.scorerUserId;
    }
    const teamIds: Record<number, string | null> = { 1: teamOf.get(1)?.id ?? null, 2: teamOf.get(2)?.id ?? null };
    const names: Record<number, string | null> = { 1: b.teamNames?.side1 ?? teamOf.get(1)?.name ?? null, 2: b.teamNames?.side2 ?? teamOf.get(2)?.name ?? null };
    for (const sd of b.sides.filter((x) => x.saveAsTeam)) {
      const side = entries.filter((e) => e.sideNo === sd.sideNo);
      if (side.some((e) => e.invitePhone)) throw bad('sides', 'A team can only hold players and guests: invite phone numbers are not saved');
      const t = await this.teams.make(user, { name: sd.saveAsTeam!.name, sportCode: 'VOLLEYBALL', members: side.map((e) => ({ role: e.role, position: e.position, ...(e.guestName ? { guestName: e.guestName } : { playerId: e.playerId }) })) });
      teamIds[sd.sideNo] = t.id; names[sd.sideNo] ??= t.name;
    }
    const id = newId();
    await this.prisma.$transaction(async (tx) => {
      await tx.matches.create({ data: {
        id, kind: 'FRIENDLY', visibility: b.visibility ?? 'FOLLOWERS', scoring_mode: b.scoringMode ?? (scorerUserId ? 'DETAILED' : 'QUICK'), sport_code: 'VOLLEYBALL', category: 'TEAM', status: 'SCHEDULED',
        created_by_user_id: user.id, scorer_user_id: scorerUserId, court: b.court ?? null, scheduled_at: b.scheduledAt ? new Date(b.scheduledAt) : null,
        deuce_enabled: true, fun_commentary: b.funCommentary, locale: b.locale, ...vbColumns(v),
      } });
      await tx.match_sides.createMany({ data: [{ match_id: id, side_no: 1, team_name: names[1], team_id: teamIds[1] }, { match_id: id, side_no: 2, team_name: names[2], team_id: teamIds[2] }] });
      await tx.match_side_players.createMany({ data: rows.map((r) => ({ match_id: id, ...r })) });
    });
    for (const r of rows.filter((x) => x.status === 'INVITED')) {
      const target = r.player_id ? byId.get(r.player_id)!.owner_user_id : (await this.prisma.users.findUnique({ where: { phone_e164: r.invite_phone } }))?.id;
      if (target) await this.notifications.notify({ userId: target, event: 'MATCH_INVITE', title: r.parent_approval === 'PENDING' ? 'Parent approval needed' : 'Match invite', body: r.parent_approval === 'PENDING' ? 'Your child has been added to a match. Approve to let them play.' : 'You have been invited to a match.', deepLink: `whistleup://matches/${id}`, dedupeKey: `MATCH_INVITE:${id}:${r.side_no}${r.slot_no}` }).catch(() => undefined);
    }
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }

  /** VB-BE-03: validates a PATCH of volleyball settings and returns the columns to write (match must be SCHEDULED, checked by the caller) */
  async settingsPatch(m: any, raw: { volleyball?: any; teamNames?: any }) {
    const data: any = {};
    if (raw.volleyball) {
      const cur = { teamSize: m.team_size, mode: m.vb_mode, setsToWin: m.sets_to_win, pointsPerSet: m.points_per_set, decidingSetPoints: m.deciding_set_points, liberoEnabled: m.libero_enabled };
      const merged = { ...cur, ...raw.volleyball };
      if (raw.volleyball.setsToWin !== undefined && raw.volleyball.decidingSetPoints === undefined) merged.decidingSetPoints = undefined; // back to the default for the new format
      const { value: v, errors } = resolveSetup(merged);
      if (errors.length) throw new AppError('VALIDATION_FAILED', errors[0].message, 422, errors);
      const liberos = m.match_side_players.filter((s: any) => s.role === 'LIBERO').length;
      if (!v.liberoEnabled && liberos) throw new AppError('CONFLICT', 'Remove the libero before turning the libero off', 409);
      Object.assign(data, vbColumns(v));
      if (v.mode === 'FIXED' && m.vb_mode === 'ROTATION') await this.prisma.match_set_lineups.deleteMany({ where: { match_id: m.id } });
    }
    return data;
  }
  async applyTeamNames(id: string, names?: { side1?: string; side2?: string }) {
    if (!names) return;
    for (const [k, n] of [[1, names.side1], [2, names.side2]] as const) if (n !== undefined) await this.prisma.match_sides.update({ where: { match_id_side_no: { match_id: id, side_no: k } }, data: { team_name: n } });
  }

  /** VB-BE-04: PUT /matches/{id}/lineup, who stands where at the start of a set (6-a-side ROTATION) */
  async setLineup(user: AuthUser, id: string, raw: unknown) {
    const b = parse(lineupSchema, raw);
    const m = await this.view.load(id);
    if (!(await this.view.canView(m, user.id)) && !this.view.isAdmin(user.roles)) throw new AppError('NOT_FOUND', 'Match not found', 404);
    if (m.sport_code !== 'VOLLEYBALL') throw bad('matchId', 'Lineups exist for volleyball matches only');
    if (m.created_by_user_id !== user.id && !this.view.canScore(m, user.id) && !this.view.isAdmin(user.roles)) throw new AppError('FORBIDDEN', 'Only the organiser or scorer can set a lineup', 403);
    if (!['SCHEDULED', 'LIVE'].includes(m.status)) throw new AppError('CONFLICT', 'The match is over', 409);
    if (m.vb_mode !== 'ROTATION') throw new AppError('CONFLICT', 'Lineups are only used in ROTATION mode', 409);
    if (b.setNo > maxSets(m.sets_to_win)) throw bad('setNo', `A best-of-${maxSets(m.sets_to_win)} match has at most ${maxSets(m.sets_to_win)} sets`);
    const roster = m.match_side_players.filter((s: any) => s.side_no === b.side);
    const picked = b.positions.map((p) => ({ position: p.position, key: String(p.slotNo), slot: roster.find((s: any) => s.slot_no === p.slotNo) }));
    const errs = lineupErrors(picked.map((p) => ({ position: p.position, key: p.key })));
    if (errs.length) throw bad('positions', errs[0]);
    for (const p of picked) {
      if (!p.slot) throw bad('positions', `Slot ${p.key} is not on side ${b.side}`);
      if (p.slot.role === 'LIBERO') throw bad('positions', 'The libero is not part of the starting six');
      if (b.setNo === 1 && p.slot.role !== 'STARTER') throw bad('positions', 'Set 1 is played by the starters');
    }
    if (m.status === 'LIVE' && await this.prisma.rally_events.count({ where: { match_id: id, game_no: b.setNo, undone_at: null } })) throw new AppError('CONFLICT', 'That set has already started: the lineup is locked', 409);
    await this.prisma.$transaction([
      this.prisma.match_set_lineups.deleteMany({ where: { match_id: id, set_no: b.setNo, side_no: b.side } }),
      this.prisma.match_set_lineups.createMany({ data: picked.map((p) => ({ match_id: id, set_no: b.setNo, side_no: b.side, position: p.position, side_player_id: p.slot.id })) }),
    ]);
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }

  /** VB-BE-14: PUT /matches/{id}/positions, playing positions per match (D-182), informational only */
  async setPositions(user: AuthUser, id: string, raw: unknown) {
    const b = parse(positionsSchema, raw);
    const m = await this.view.load(id);
    if (!(await this.view.canView(m, user.id)) && !this.view.isAdmin(user.roles)) throw new AppError('NOT_FOUND', 'Match not found', 404);
    if (m.sport_code !== 'VOLLEYBALL') throw bad('matchId', 'Playing positions exist for volleyball matches only');
    if (m.created_by_user_id !== user.id && !this.view.canScore(m, user.id) && !this.view.isAdmin(user.roles)) throw new AppError('FORBIDDEN', 'Only the organiser or scorer can set positions', 403);
    if (!['SCHEDULED', 'LIVE'].includes(m.status)) throw new AppError('CONFLICT', 'The match is over', 409);
    const upd = b.positions.map((p) => {
      const s = m.match_side_players.find((x: any) => x.side_no === p.sideNo && x.slot_no === p.slotNo);
      if (!s) throw bad('positions', `Slot ${p.slotNo} is not on side ${p.sideNo}`);
      const e = positionError(s.role, p.position); if (e) throw bad('positions', e);
      return this.prisma.match_side_players.update({ where: { id: s.id }, data: { playing_position: p.position } });
    });
    await this.prisma.$transaction(upd);
    return this.view.dto(await this.view.load(id), user.id, user.roles);
  }
}

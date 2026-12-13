import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { knockout, rankTable, roundName, roundRobin } from '../../domain/fixtures';
import { computeAwards, sumStats, tournamentEligible, VbPlayerStat } from '../../domain/vb-awards';
import { koSeeds, poolOf, rankVbTable, VbResult } from '../../domain/vb-table';
import { formatOf, resolveSetup, rosterErrors } from '../../domain/volleyball';
import { RALLY_RULESETS } from '../../domain/match-rules';
import { dateStr } from '../me/presenters';
import { NotificationsService } from '../notifications/notifications.service';
import { MatchViewService, MATCH_INCLUDE } from './match-view.service';
import { vbColumns } from './volleyball.service';

const CATS = ['SINGLES', 'DOUBLES', 'MIXED_DOUBLES'] as const;
const FORMATS = ['SINGLE_GAME', 'BEST_OF_3', 'BEST_OF_5'] as const;
const vbSetup = z.object({
  setsToWin: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2), pointsPerSet: z.union([z.literal(15), z.literal(21), z.literal(25)]).optional(),
  decidingSetPoints: z.number().int().min(11).max(25).optional(), liberoEnabled: z.boolean().default(false),
}).default({ setsToWin: 2, liberoEnabled: false });
const catSchema = z.object({
  category: z.enum([...CATS, 'TEAM']), fixtureType: z.enum(['KNOCKOUT', 'ROUND_ROBIN', 'POOLS_KO']).default('KNOCKOUT'), volleyball: vbSetup,
  poolCount: z.number().int().min(2).max(8).optional(), advancePerPool: z.number().int().min(1).max(8).optional(), format: z.enum(FORMATS).default('BEST_OF_3'),
  pointsPerGame: z.union([z.literal(11), z.literal(15), z.literal(21)]).default(21), deuce: z.boolean().default(true), maxEntries: z.number().int().min(2).max(256).nullable().optional(),
});
const createSchema = z.object({
  name: z.string().trim().min(3).max(80), description: z.string().trim().max(500).optional(), sportCode: z.string().min(2).max(40), cityId: z.string().uuid().optional(),
  venueName: z.string().trim().max(80).optional(), startsOn: z.string().date().optional(), endsOn: z.string().date().optional(), funCommentary: z.boolean().default(false),
  categories: z.array(catSchema).min(1).max(3),
});
const patchSchema = z.object({
  name: z.string().trim().min(3).max(80).optional(), description: z.string().trim().max(500).optional(),
  status: z.enum(['ENTRIES_OPEN', 'ENTRIES_CLOSED', 'CANCELLED', 'DRAFT']).optional(), startsOn: z.string().date().optional(), endsOn: z.string().date().optional(),
  funCommentary: z.boolean().optional(), scorerUserIds: z.array(z.string().uuid()).max(30).optional(),
});
const teamEntrySchema = z.object({ category: z.literal('TEAM'), teamId: z.string().uuid() });
const entrySchema = z.object({ category: z.enum(CATS), playerId: z.string().uuid(), partnerPlayerId: z.string().uuid().optional() });
const fixtureSchema = z.object({ category: z.enum([...CATS, 'TEAM']), fixtureType: z.enum(['KNOCKOUT', 'ROUND_ROBIN', 'POOLS_KO']).optional() });
const SLOT_ORDER = { orderBy: { slot_no: 'asc' as const } };

@Injectable()
export class CompetitionsService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService, private readonly notifications: NotificationsService) {}

  private isMinor(p: { dob: Date }) { return ageOn(dateStr(p.dob), this.clock.now()) < 18; }
  private async consent(p: { id: string; dob: Date }, ownerId: string) {
    if (!this.isMinor(p)) return;
    const c = await this.prisma.consents.findFirst({ where: { player_id: p.id, type: 'DATA_PROCESSING', parent_user_id: ownerId }, orderBy: { created_at: 'desc' } });
    if (!c?.granted) throw new AppError('CONSENT_REQUIRED', 'Parent consent is needed before a minor can enter a tournament', 422);
  }
  private async load(id: string, user: AuthUser) {
    const c = await this.prisma.competitions.findUnique({ where: { id }, include: { competition_categories: true, users: true } });
    const admin = user.roles.includes('PLATFORM_ADMIN');
    if (!c || (c.status === 'DRAFT' && c.organiser_user_id !== user.id && !admin)) throw new AppError('NOT_FOUND', 'Tournament not found', 404);
    return c;
  }
  private organiserOnly(c: any, user: AuthUser) {
    if (c.organiser_user_id !== user.id && !user.roles.includes('PLATFORM_ADMIN')) throw new AppError('FORBIDDEN', 'Only the organiser can do this', 403);
  }

  private async dto(c: any, user: AuthUser) {
    const counts = await this.prisma.competition_entries.groupBy({ by: ['category'], where: { competition_id: c.id, status: { not: 'WITHDRAWN' } }, _count: true });
    const nm = c.users?.name as string | null;
    return {
      id: c.id, name: c.name, description: c.description, sportCode: c.sport_code, status: c.status, cityId: c.city_id, venueName: c.venue_name,
      startsOn: c.starts_on ? dateStr(c.starts_on) : null, endsOn: c.ends_on ? dateStr(c.ends_on) : null,
      organiserName: nm ? `${nm.split(/\s+/)[0]} ${nm.split(/\s+/)[1]?.charAt(0) ?? ''}`.trim() : 'Organiser', funCommentary: c.fun_commentary,
      categories: c.competition_categories.map((k: any) => ({ category: k.category, fixtureType: k.fixture_type, format: k.format, pointsPerGame: k.points_per_game, deuce: k.deuce, maxEntries: k.max_entries, entriesCount: counts.find((x) => x.category === k.category)?._count ?? 0, fixtureGenerated: k.fixture_generated, ...(k.category === 'TEAM' ? { volleyball: k.vb_settings, poolCount: k.pool_count, advancePerPool: k.advance_per_pool } : {}) })),
      isOrganiser: c.organiser_user_id === user.id, scorerUserIds: c.scorer_user_ids,
    };
  }

  async create(user: AuthUser, raw: unknown) {
    const b = parse(createSchema, raw);
    const me = await this.prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    const allowed = user.roles.some((r) => ['COACH', 'ACADEMY_ADMIN', 'PLATFORM_ADMIN'].includes(r)) || me.kyc_status === 'PASSED';
    if (!allowed) throw new AppError('FORBIDDEN', 'Only coaches, academies and verified players can organise tournaments', 403);
    if (!(await this.prisma.sports.findUnique({ where: { code: b.sportCode } }))) throw new AppError('NOT_FOUND', 'Sport not found', 404);
    if (!RALLY_RULESETS[b.sportCode] && b.sportCode !== 'VOLLEYBALL') throw new AppError('VALIDATION_FAILED', 'Match scoring is not available for this sport yet', 422, [{ field: 'sportCode', message: 'unsupported sport' }]);
    const vbCats = new Map<string, any>();
    for (const c of b.categories) {
      if ((c.category === 'TEAM') !== (b.sportCode === 'VOLLEYBALL')) throw new AppError('VALIDATION_FAILED', b.sportCode === 'VOLLEYBALL' ? 'Volleyball tournaments are for teams (category TEAM)' : 'The TEAM category is for volleyball', 422, [{ field: 'categories.category', message: 'wrong category for this sport' }]);
      if (c.category !== 'TEAM') { if (c.fixtureType === 'POOLS_KO') throw new AppError('VALIDATION_FAILED', 'Pools then knockout is for volleyball teams', 422, [{ field: 'categories.fixtureType', message: 'not available' }]); continue; }
      const { value: v, errors } = resolveSetup({ teamSize: 6, ...c.volleyball });
      if (errors.length) throw new AppError('VALIDATION_FAILED', errors[0].message, 422, errors);
      if (c.fixtureType === 'POOLS_KO') {
        const total = (c.poolCount ?? 0) * (c.advancePerPool ?? 0);
        if (!c.poolCount || !c.advancePerPool || ![2, 4, 8, 16].includes(total)) throw new AppError('VALIDATION_FAILED', 'Pools then knockout needs poolCount and advancePerPool with 2, 4, 8 or 16 teams going through', 422, [{ field: 'categories.poolCount', message: 'poolCount x advancePerPool must be 2, 4, 8 or 16' }]);
      }
      vbCats.set(c.category, v);
    }
    if (new Set(b.categories.map((c) => c.category)).size !== b.categories.length) throw new AppError('VALIDATION_FAILED', 'Duplicate category', 400, [{ field: 'categories', message: 'duplicate' }]);
    if (b.startsOn && b.endsOn && b.endsOn < b.startsOn) throw new AppError('VALIDATION_FAILED', 'endsOn is before startsOn', 400, [{ field: 'endsOn', message: 'before startsOn' }]);
    const id = newId();
    await this.prisma.$transaction(async (tx) => {
      await tx.competitions.create({ data: { id, organiser_user_id: user.id, name: b.name, description: b.description ?? null, sport_code: b.sportCode, city_id: b.cityId ?? null, venue_name: b.venueName ?? null, starts_on: b.startsOn ? new Date(b.startsOn) : null, ends_on: b.endsOn ? new Date(b.endsOn) : null, fun_commentary: b.funCommentary } });
      await tx.competition_categories.createMany({ data: b.categories.map((c) => ({ id: newId(), competition_id: id, category: c.category, fixture_type: c.fixtureType, format: c.format, points_per_game: c.pointsPerGame, deuce: c.deuce, max_entries: c.maxEntries ?? null, ...(c.category === 'TEAM' ? { vb_settings: vbCats.get('TEAM'), format: formatOf(vbCats.get('TEAM').setsToWin), points_per_game: vbCats.get('TEAM').pointsPerSet, pool_count: c.fixtureType === 'POOLS_KO' ? c.poolCount : null, advance_per_pool: c.fixtureType === 'POOLS_KO' ? c.advancePerPool : null } : {}) })) });
    });
    return this.dto(await this.load(id, user), user);
  }

  async list(user: AuthUser, q: Record<string, any>, page: PageParams) {
    const off = page.cursor?.o ? Number(page.cursor.o) : 0;
    const admin = user.roles.includes('PLATFORM_ADMIN');
    const mine = q.mine === 'true';
    const rows = await this.prisma.competitions.findMany({
      where: {
        ...(q.sportCode ? { sport_code: String(q.sportCode) } : {}), ...(q.status ? { status: String(q.status) } : {}), ...(q.cityId ? { city_id: String(q.cityId) } : {}),
        AND: [admin ? {} : { OR: [{ status: { not: 'DRAFT' } }, { organiser_user_id: user.id }] }, mine ? { OR: [{ organiser_user_id: user.id }, { competition_entries: { some: { status: { not: 'WITHDRAWN' }, competition_entry_players: { some: { players: { owner_user_id: user.id } } } } } }] } : {}],
      },
      include: { competition_categories: true, users: true }, orderBy: [{ starts_on: 'asc' }, { created_at: 'desc' }], skip: off, take: page.limit + 1,
    });
    const items = []; for (const c of rows.slice(0, page.limit)) items.push(await this.dto(c, user));
    return { items, nextCursor: rows.length > page.limit ? Buffer.from(JSON.stringify({ o: off + page.limit })).toString('base64url') : null };
  }

  async get(user: AuthUser, id: string) { return this.dto(await this.load(id, user), user); }

  async patch(user: AuthUser, id: string, raw: unknown) {
    const b = parse(patchSchema, raw);
    const c = await this.load(id, user); this.organiserOnly(c, user);
    const data: any = {};
    if (b.name) data.name = b.name; if (b.description !== undefined) data.description = b.description;
    if (b.startsOn) data.starts_on = new Date(b.startsOn); if (b.endsOn) data.ends_on = new Date(b.endsOn);
    if (b.funCommentary !== undefined) data.fun_commentary = b.funCommentary;
    if (b.status && b.status !== c.status) {
      const gen = c.competition_categories.some((k: any) => k.fixture_generated);
      const ok = (c.status === 'DRAFT' && ['ENTRIES_OPEN', 'CANCELLED'].includes(b.status)) || (c.status === 'ENTRIES_OPEN' && ['ENTRIES_CLOSED', 'CANCELLED'].includes(b.status))
        || (c.status === 'ENTRIES_CLOSED' && !gen && ['ENTRIES_OPEN', 'CANCELLED'].includes(b.status)) || (c.status === 'LIVE' && b.status === 'CANCELLED');
      if (!ok) throw new AppError('CONFLICT', `Cannot move a ${c.status} tournament to ${b.status}`, 409);
      data.status = b.status;
    }
    if (b.scorerUserIds) {
      const found = await this.prisma.users.count({ where: { id: { in: b.scorerUserIds }, deleted_at: null, is_suspended: false } });
      if (found !== new Set(b.scorerUserIds).size) throw new AppError('NOT_FOUND', 'A scorer was not found', 404);
      data.scorer_user_ids = [...new Set(b.scorerUserIds)];
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.competitions.update({ where: { id }, data: { ...data, updated_at: this.clock.now() } });
      if (b.funCommentary !== undefined) await tx.matches.updateMany({ where: { competition_id: id, status: 'SCHEDULED' }, data: { fun_commentary: b.funCommentary } });
      if (data.scorer_user_ids) {
        await tx.matches.updateMany({ where: { competition_id: id, status: 'SCHEDULED' }, data: { scorer_user_id: null } });
        const ms = await tx.matches.findMany({ where: { competition_id: id, status: 'SCHEDULED' }, select: { id: true }, orderBy: [{ round_id: 'asc' }, { position: 'asc' }] });
        for (const m of ms) await this.assignScorer(tx, id, m.id);
      }
    });
    return this.dto(await this.load(id, user), user);
  }

  // ---------- entries ----------
  private async entryDto(e: any, user: AuthUser) {
    const ps = e.competition_entry_players.map((x: any) => x.players);
    const pub = await this.view.publicSet(ps.map((p: any) => p.id));
    return {
      id: e.id, category: e.category, status: e.status, seed: e.seed,
      ...(e.team_id ? { teamId: e.team_id, teamName: e.teams?.name ?? null, poolNo: e.pool_no ?? null } : {}),
      players: ps.map((p: any, i: number) => { const l = this.view.label(p, user.id, pub); return { playerId: p.id, displayName: l.displayName, initials: l.initials, cityName: p.cities?.name ?? null, rating: null, avatarUrl: null, userId: p.is_self && !this.isMinor(p) ? p.owner_user_id : null, ...(e.team_id ? { role: e.competition_entry_players[i].role, position: e.competition_entry_players[i].playing_position } : {}) }; }),
    };
  }
  private readonly entryInclude = { teams: true, competition_entry_players: { ...SLOT_ORDER, include: { players: { include: { cities: true } } } } };

  async entries(user: AuthUser, id: string, q: Record<string, any>) {
    await this.load(id, user);
    const rows = await this.prisma.competition_entries.findMany({ where: { competition_id: id, status: { not: 'WITHDRAWN' }, ...(q.category ? { category: String(q.category) } : {}) }, include: this.entryInclude, orderBy: [{ seed: 'asc' }, { created_at: 'asc' }] });
    return Promise.all(rows.map((e) => this.entryDto(e, user)));
  }

  /** VB-BE-30: a fixed saved team of 6 (+ bench, libero) enters a volleyball tournament; the roster is snapshotted on the entry */
  private async enterTeam(user: AuthUser, id: string, raw: unknown) {
    const b = parse(teamEntrySchema, raw);
    const c = await this.load(id, user);
    if (c.status !== 'ENTRIES_OPEN') throw new AppError('CONFLICT', 'Entries are not open', 409);
    const cat = c.competition_categories.find((k: any) => k.category === 'TEAM');
    if (!cat) throw new AppError('VALIDATION_FAILED', 'This tournament has no such category', 400, [{ field: 'category', message: 'not offered' }]);
    if (cat.fixture_generated) throw new AppError('CONFLICT', 'The fixture is already generated', 409);
    const t = await this.prisma.teams.findFirst({ where: { id: b.teamId, deleted_at: null, sport_code: 'VOLLEYBALL' }, include: { team_members: { orderBy: { sort_order: 'asc' }, include: { players: true } } } });
    if (!t) throw new AppError('NOT_FOUND', 'Team not found', 404);
    if (t.owner_user_id !== user.id) throw new AppError('FORBIDDEN', 'Only the team manager can enter the team', 403);
    const bad = (m: string) => new AppError('VALIDATION_FAILED', m, 422, [{ field: 'teamId', message: m }]);
    if (t.team_members.some((m) => m.is_guest)) throw bad('A tournament team lists registered players only: replace the guests');
    const errs = rosterErrors(t.team_members.map((m) => m.role as any), 6, !!(cat.vb_settings as any)?.liberoEnabled);
    if (errs.length) throw bad(`The team ${errs[0]}`);
    const order: Record<string, number> = { STARTER: 0, BENCH: 1, LIBERO: 2 };
    const members = t.team_members.map((m, i) => ({ m, i })).sort((x, y) => order[x.m.role] - order[y.m.role] || x.i - y.i).map((x) => x.m);
    for (const m of members) await this.consent(m.players!, t.owner_user_id);
    const ids = members.map((m) => m.player_id!);
    if (await this.prisma.competition_entries.count({ where: { competition_id: id, category: 'TEAM', status: { not: 'WITHDRAWN' }, OR: [{ team_id: t.id }, { competition_entry_players: { some: { player_id: { in: ids } } } }] } })) throw new AppError('CONFLICT', 'The team or one of its players is already entered', 409);
    if (cat.max_entries && (await this.prisma.competition_entries.count({ where: { competition_id: id, category: 'TEAM', status: { not: 'WITHDRAWN' } } })) >= cat.max_entries) throw new AppError('CONFLICT', 'This category is full', 409);
    const eid = newId();
    await this.prisma.$transaction(async (tx) => {
      await tx.competition_entries.create({ data: { id: eid, competition_id: id, category: 'TEAM', status: 'CONFIRMED', created_by_user_id: user.id, team_id: t.id } });
      await tx.competition_entry_players.createMany({ data: members.map((m, i) => ({ entry_id: eid, slot_no: i + 1, player_id: m.player_id!, accepted: true, role: m.role, playing_position: m.playing_position })) });
    });
    return this.entryDto(await this.prisma.competition_entries.findUniqueOrThrow({ where: { id: eid }, include: this.entryInclude }), user);
  }

  async enter(user: AuthUser, id: string, raw: unknown) {
    if ((raw as any)?.category === 'TEAM') return this.enterTeam(user, id, raw);
    const b = parse(entrySchema, raw);
    const c = await this.load(id, user);
    if (c.status !== 'ENTRIES_OPEN') throw new AppError('CONFLICT', 'Entries are not open', 409);
    const cat = c.competition_categories.find((k: any) => k.category === b.category);
    if (!cat) throw new AppError('VALIDATION_FAILED', 'This tournament has no such category', 400, [{ field: 'category', message: 'not offered' }]);
    if (cat.fixture_generated) throw new AppError('CONFLICT', 'The fixture is already generated', 409);
    const doubles = b.category !== 'SINGLES';
    if (doubles !== !!b.partnerPlayerId) throw new AppError('VALIDATION_FAILED', doubles ? 'A doubles entry needs partnerPlayerId' : 'Singles has no partner', 400, [{ field: 'partnerPlayerId', message: doubles ? 'required' : 'not allowed' }]);
    const me = await this.prisma.players.findFirst({ where: { id: b.playerId, owner_user_id: user.id, deleted_at: null } });
    if (!me) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const partner = b.partnerPlayerId ? await this.prisma.players.findFirst({ where: { id: b.partnerPlayerId, deleted_at: null } }) : null;
    if (b.partnerPlayerId && !partner) throw new AppError('NOT_FOUND', 'Partner not found', 404);
    if (partner && partner.id === me.id) throw new AppError('VALIDATION_FAILED', 'Partner must be a different player', 400, [{ field: 'partnerPlayerId', message: 'same player' }]);
    if (b.category === 'MIXED_DOUBLES' && partner && me.gender === partner.gender && (me.gender === 'MALE' || me.gender === 'FEMALE')) throw new AppError('VALIDATION_FAILED', 'Mixed doubles needs one man and one woman', 422);
    await this.consent(me, user.id);
    const ids = [me.id, ...(partner ? [partner.id] : [])];
    if (await this.prisma.competition_entries.count({ where: { competition_id: id, category: b.category, status: { not: 'WITHDRAWN' }, competition_entry_players: { some: { player_id: { in: ids } } } } })) throw new AppError('CONFLICT', 'A player is already entered in this category', 409);
    if (cat.max_entries && (await this.prisma.competition_entries.count({ where: { competition_id: id, category: b.category, status: { not: 'WITHDRAWN' } } })) >= cat.max_entries) throw new AppError('CONFLICT', 'This category is full', 409);
    let status = 'CONFIRMED'; let partnerOwned = false;
    if (partner) {
      partnerOwned = partner.owner_user_id === user.id;
      if (partnerOwned) await this.consent(partner, user.id); else status = this.isMinor(partner) ? 'PENDING_PARENT' : 'PENDING_PARTNER';
    }
    const eid = newId();
    await this.prisma.$transaction(async (tx) => {
      await tx.competition_entries.create({ data: { id: eid, competition_id: id, category: b.category, status, created_by_user_id: user.id } });
      await tx.competition_entry_players.create({ data: { entry_id: eid, slot_no: 1, player_id: me.id, accepted: true } });
      if (partner) await tx.competition_entry_players.create({ data: { entry_id: eid, slot_no: 2, player_id: partner.id, accepted: partnerOwned } });
    });
    if (partner && !partnerOwned) await this.notifications.notify({ userId: partner.owner_user_id, event: 'MATCH_INVITE', title: 'Doubles partner request', body: `You have been asked to partner in ${c.name}.`, deepLink: `whistleup://competitions/${id}`, dedupeKey: `ENTRY:${eid}` }).catch(() => undefined);
    return this.entryDto(await this.prisma.competition_entries.findUniqueOrThrow({ where: { id: eid }, include: this.entryInclude }), user);
  }

  async acceptEntry(user: AuthUser, id: string, entryId: string) {
    const e = await this.prisma.competition_entries.findFirst({ where: { id: entryId, competition_id: id }, include: this.entryInclude });
    if (!e) throw new AppError('NOT_FOUND', 'Entry not found', 404);
    const slot = e.competition_entry_players.find((s) => s.slot_no === 2 && s.players.owner_user_id === user.id);
    if (!slot) throw new AppError('NOT_FOUND', 'No pending pairing for you', 404);
    if (e.status === 'WITHDRAWN') throw new AppError('CONFLICT', 'The entry was withdrawn', 409);
    if (e.status === 'CONFIRMED') return this.entryDto(e, user);
    await this.consent(slot.players, user.id);
    await this.prisma.$transaction([
      this.prisma.competition_entry_players.update({ where: { entry_id_slot_no: { entry_id: entryId, slot_no: 2 } }, data: { accepted: true } }),
      this.prisma.competition_entries.update({ where: { id: entryId }, data: { status: 'CONFIRMED' } }),
    ]);
    return this.entryDto(await this.prisma.competition_entries.findUniqueOrThrow({ where: { id: entryId }, include: this.entryInclude }), user);
  }

  async withdraw(user: AuthUser, id: string, entryId: string) {
    const c = await this.load(id, user);
    const e = await this.prisma.competition_entries.findFirst({ where: { id: entryId, competition_id: id, status: { not: 'WITHDRAWN' } }, include: this.entryInclude });
    if (!e) throw new AppError('NOT_FOUND', 'Entry not found', 404);
    const own = e.created_by_user_id === user.id || e.competition_entry_players.some((s) => s.players.owner_user_id === user.id);
    if (!own && c.organiser_user_id !== user.id && !user.roles.includes('PLATFORM_ADMIN')) throw new AppError('FORBIDDEN', 'Not your entry', 403);
    if (c.competition_categories.find((k: any) => k.category === e.category)?.fixture_generated) throw new AppError('CONFLICT', 'The fixture is generated: ask the organiser', 409);
    await this.prisma.competition_entries.update({ where: { id: entryId }, data: { status: 'WITHDRAWN' } });
  }

  // ---------- fixtures ----------
  /** pick the least-loaded scorer who does not play in the match */
  async assignScorer(tx: any, competitionId: string, matchId: string) {
    const c = await tx.competitions.findUniqueOrThrow({ where: { id: competitionId } });
    if (!c.scorer_user_ids.length) return;
    const slots = await tx.match_side_players.findMany({ where: { match_id: matchId }, include: { players: true } });
    const owners = new Set(slots.map((s: any) => s.players?.owner_user_id));
    const load = await tx.matches.groupBy({ by: ['scorer_user_id'], where: { competition_id: competitionId, scorer_user_id: { in: c.scorer_user_ids } }, _count: true });
    const cand = c.scorer_user_ids.filter((u: string) => !owners.has(u)).sort((a: string, b: string) => (load.find((x: any) => x.scorer_user_id === a)?._count ?? 0) - (load.find((x: any) => x.scorer_user_id === b)?._count ?? 0));
    await tx.matches.update({ where: { id: matchId }, data: { scorer_user_id: cand[0] ?? null } });
  }

  private async fillSide(tx: any, matchId: string, sideNo: 1 | 2, entryId: string) {
    const players = await tx.competition_entry_players.findMany({ where: { entry_id: entryId }, include: { players: true }, orderBy: { slot_no: 'asc' } });
    await tx.matches.update({ where: { id: matchId }, data: { [sideNo === 1 ? 'entry1_id' : 'entry2_id']: entryId } });
    const entry = await tx.competition_entries.findUniqueOrThrow({ where: { id: entryId }, include: { teams: true } });
    if (entry.team_id) await tx.match_sides.update({ where: { match_id_side_no: { match_id: matchId, side_no: sideNo } }, data: { team_id: entry.team_id, team_name: entry.teams?.name ?? null } });
    await tx.match_side_players.deleteMany({ where: { match_id: matchId, side_no: sideNo } });
    await tx.match_side_players.createMany({ data: players.map((p: any) => ({ id: newId(), match_id: matchId, side_no: sideNo, slot_no: p.slot_no, player_id: p.player_id, ...(entry.team_id ? { role: p.role, playing_position: p.playing_position } : {}), status: 'ACCEPTED', accepted_at: this.clock.now(), parent_approval: this.isMinor(p.players) ? 'APPROVED' : 'NOT_REQUIRED', parent_user_id: this.isMinor(p.players) ? p.players.owner_user_id : null })) });
    const m = await tx.matches.findUniqueOrThrow({ where: { id: matchId } });
    if (m.entry1_id && m.entry2_id) await this.assignScorer(tx, m.competition_id, matchId);
  }

  async generate(user: AuthUser, id: string, raw: unknown) {
    const b = parse(fixtureSchema, raw);
    const c = await this.load(id, user); this.organiserOnly(c, user);
    if (!['ENTRIES_OPEN', 'ENTRIES_CLOSED', 'LIVE'].includes(c.status)) throw new AppError('CONFLICT', `Cannot generate a fixture for a ${c.status} tournament`, 409);
    const cat = c.competition_categories.find((k: any) => k.category === b.category);
    if (!cat) throw new AppError('VALIDATION_FAILED', 'This tournament has no such category', 400, [{ field: 'category', message: 'not offered' }]);
    if (cat.fixture_generated) throw new AppError('CONFLICT', 'The fixture is already generated', 409);
    const entries = await this.prisma.competition_entries.findMany({ where: { competition_id: id, category: b.category, status: 'CONFIRMED' }, include: this.entryInclude });
    if (entries.length < 2) throw new AppError('VALIDATION_FAILED', 'At least 2 confirmed entries are needed', 422, [{ field: 'category', message: 'too few entries' }]);
    const type = b.fixtureType ?? cat.fixture_type;
    const team = b.category === 'TEAM'; const vb = cat.vb_settings as any;
    if (!team && type === 'POOLS_KO') throw new AppError('VALIDATION_FAILED', 'Pools then knockout is for volleyball teams', 422, [{ field: 'fixtureType', message: 'not available' }]);
    if (type === 'POOLS_KO' && (!cat.pool_count || !cat.advance_per_pool)) throw new AppError('VALIDATION_FAILED', 'This category has no pool settings', 422, [{ field: 'fixtureType', message: 'poolCount and advancePerPool are not set' }]);
    const poolCount = type === 'POOLS_KO' ? cat.pool_count! : 0; const advance = type === 'POOLS_KO' ? cat.advance_per_pool! : 0;
    if (type === 'POOLS_KO' && entries.length < poolCount * Math.max(advance, 2)) throw new AppError('VALIDATION_FAILED', `Pools then knockout needs at least ${poolCount * Math.max(advance, 2)} teams`, 422, [{ field: 'category', message: 'too few entries' }]);
    const pids = entries.flatMap((e) => e.competition_entry_players.map((p) => p.player_id));
    const careers = await this.prisma.player_career_stats.findMany({ where: { player_id: { in: pids }, sport_code: c.sport_code } });
    const avg = (e: any) => { const r = e.competition_entry_players.map((p: any) => careers.find((x) => x.player_id === p.player_id)?.rating ?? 1000); return r.reduce((a: number, x: number) => a + x, 0) / r.length; };
    // seed by rating, then random
    const shuffled = [...entries].sort(() => Math.random() - 0.5).sort((x, y) => avg(y) - avg(x));
    await this.prisma.$transaction(async (tx) => {
      await tx.fixtures_rounds.deleteMany({ where: { competition_id: id, category: b.category } });
      for (const [i, e] of shuffled.entries()) await tx.competition_entries.update({ where: { id: e.id }, data: { seed: i + 1 } });
      const roundIds = new Map<number, string>();
      const round = async (n: number, name: string) => { if (!roundIds.has(n)) { const rid = newId(); await tx.fixtures_rounds.create({ data: { id: rid, competition_id: id, category: b.category, round_no: n, name } }); roundIds.set(n, rid); } return roundIds.get(n)!; };
      const mk = async (rid: string, position: number, extra: any = {}) => {
        const mid = newId();
        await tx.matches.create({ data: { id: mid, kind: 'TOURNAMENT', visibility: 'PUBLIC', competition_id: id, round_id: rid, position, sport_code: c.sport_code, category: b.category, created_by_user_id: c.organiser_user_id, format: cat.format, points_per_game: cat.points_per_game, deuce_enabled: cat.deuce, fun_commentary: c.fun_commentary, court: null, ...(team ? { ...vbColumns(resolveSetup({ teamSize: 6, ...vb }).value) } : {}), ...extra } });
        await tx.match_sides.createMany({ data: [{ match_id: mid, side_no: 1 }, { match_id: mid, side_no: 2 }] });
        return mid;
      };
      if (type === 'KNOCKOUT') {
        const ko = knockout(shuffled.length);
        const ids = new Map<string, string>();
        for (const m of ko.matches.filter((x) => x.round > 1 || (x.seedA && x.seedB))) ids.set(`${m.round}:${m.position}`, await mk(await round(m.round, roundName(m.round, ko.rounds)), m.position));
        for (const m of ko.matches) {
          // link to the next round (a round-1 bye match has no row)
          const mid = ids.get(`${m.round}:${m.position}`);
          const nextId = m.round < ko.rounds ? ids.get(`${m.round + 1}:${Math.ceil(m.position / 2)}`) : undefined;
          const nextSide = (m.position % 2 === 1 ? 1 : 2) as 1 | 2;
          if (mid && nextId) await tx.matches.update({ where: { id: mid }, data: { next_match_id: nextId, next_side_no: nextSide } });
          if (m.round === 1 && mid) { await this.fillSide(tx, mid, 1, shuffled[m.seedA! - 1].id); await this.fillSide(tx, mid, 2, shuffled[m.seedB! - 1].id); }
          if (m.round === 1 && !mid && nextId) await this.fillSide(tx, nextId, nextSide, shuffled[(m.seedA ?? m.seedB)! - 1].id); // bye: advance
        }
      } else if (type === 'POOLS_KO') {
        const pools = new Map<number, any[]>();
        for (const [i, e] of shuffled.entries()) { const pn = poolOf(i, poolCount); await tx.competition_entries.update({ where: { id: e.id }, data: { pool_no: pn } }); pools.set(pn, [...(pools.get(pn) ?? []), e]); }
        const rr = [...pools.entries()].flatMap(([pn, es]) => roundRobin(es.length).map((m) => ({ ...m, pn, es })));
        const poolRounds = Math.max(...rr.map((x) => x.round)); const pos = new Map<number, number>();
        for (const m of rr) {
          const p = (pos.get(m.round) ?? 0) + 1; pos.set(m.round, p);
          const mid = await mk(await round(m.round, `Pool stage, round ${m.round} of ${poolRounds}`), p, { pool_no: m.pn });
          await this.fillSide(tx, mid, 1, m.es[m.a - 1].id); await this.fillSide(tx, mid, 2, m.es[m.b - 1].id);
        }
        const ko = knockout(poolCount * advance); const ids = new Map<string, string>();
        for (const m of ko.matches) ids.set(`${m.round}:${m.position}`, await mk(await round(poolRounds + m.round, roundName(m.round, ko.rounds)), m.position));
        for (const m of ko.matches) if (m.round < ko.rounds) await tx.matches.update({ where: { id: ids.get(`${m.round}:${m.position}`)! }, data: { next_match_id: ids.get(`${m.round + 1}:${Math.ceil(m.position / 2)}`)!, next_side_no: m.position % 2 === 1 ? 1 : 2 } });
      } else {
        const rr = roundRobin(shuffled.length); const rounds = Math.max(...rr.map((x) => x.round));
        const pos = new Map<number, number>();
        for (const m of rr) {
          const p = (pos.get(m.round) ?? 0) + 1; pos.set(m.round, p);
          const mid = await mk(await round(m.round, `Round ${m.round} of ${rounds}`), p);
          await this.fillSide(tx, mid, 1, shuffled[m.a - 1].id); await this.fillSide(tx, mid, 2, shuffled[m.b - 1].id);
        }
      }
      await tx.competition_categories.update({ where: { id: cat.id }, data: { fixture_generated: true, fixture_type: type } });
      await tx.competitions.update({ where: { id }, data: { status: 'LIVE', updated_at: this.clock.now() } });
    });
    return this.fixture(user, id, { category: b.category });
  }

  async fixture(user: AuthUser, id: string, q: Record<string, any>) {
    const category = parse(z.object({ category: z.enum([...CATS, 'TEAM']) }), { category: q.category }).category;
    const c = await this.load(id, user);
    const cat = c.competition_categories.find((k: any) => k.category === category);
    const rounds = await this.prisma.fixtures_rounds.findMany({ where: { competition_id: id, category }, orderBy: { round_no: 'asc' } });
    if (!cat || !rounds.length) throw new AppError('NOT_FOUND', 'No fixture generated for this category yet', 404);
    const ms = await this.prisma.matches.findMany({ where: { competition_id: id, round_id: { in: rounds.map((r) => r.id) } }, include: MATCH_INCLUDE, orderBy: [{ position: 'asc' }] });
    const dtos = new Map<string, any>(); for (const m of ms) dtos.set(m.id, { ...(await this.view.dto(m, user.id, user.roles)), ...(category === 'TEAM' ? { poolNo: m.pool_no } : {}) });
    const out: any = {
      category, fixtureType: cat.fixture_type,
      rounds: rounds.map((r) => ({ roundNo: r.round_no, name: r.name, ...(category === 'TEAM' ? { stage: ms.some((m) => m.round_id === r.id && m.pool_no != null) ? 'POOL' : cat.fixture_type === 'ROUND_ROBIN' ? 'ROUND_ROBIN' : 'KNOCKOUT' } : {}), matches: ms.filter((m) => m.round_id === r.id).map((m) => dtos.get(m.id)) })),
    };
    if (category === 'TEAM') {
      if (cat.fixture_type === 'ROUND_ROBIN') out.table = await this.vbTable(this.prisma, id, ms, null, user);
      if (cat.fixture_type === 'POOLS_KO') out.pools = await Promise.all(Array.from({ length: cat.pool_count! }, async (_, i) => ({ poolNo: i + 1, name: `Pool ${String.fromCharCode(65 + i)}`, table: await this.vbTable(this.prisma, id, ms, i + 1, user) })));
    } else if (cat.fixture_type === 'ROUND_ROBIN') out.table = await this.table(id, category, ms, user);
    return out;
  }

  /** VB-BE-31 (V5, D-167): stats summed over the DETAILED confirmed matches of the tournament, then the match formulas. 50% of the team's matches and at least 2. The 1.1 MVP boost goes to the champion team once the tournament is complete (D-201). */
  async awards(user: AuthUser, id: string) {
    const c = await this.load(id, user);
    if (c.sport_code !== 'VOLLEYBALL') throw new AppError('NOT_FOUND', 'Tournament awards are for volleyball', 404);
    const ms = await this.prisma.matches.findMany({ where: { competition_id: id, status: 'CONFIRMED' }, include: { match_games: true }, orderBy: [{ round_id: 'asc' }, { position: 'asc' }] });
    const detailed = ms.filter((m) => m.scoring_mode !== 'QUICK');
    const stats = await this.prisma.vb_match_stats.findMany({ where: { match_id: { in: detailed.map((m) => m.id) } }, include: { players: { include: { cities: true } } } });
    const entryOf = (m: any, side: number) => (side === 1 ? m.entry1_id : m.entry2_id) as string;
    const teamMatches = new Map<string, number>();
    for (const m of ms) for (const e of [m.entry1_id, m.entry2_id]) if (e) teamMatches.set(e, (teamMatches.get(e) ?? 0) + 1);
    const final = c.status === 'COMPLETED';
    const last = ms.filter((m) => m.next_match_id == null && m.pool_no == null && m.winner_side).pop();
    let champion: string | null = null;
    if (final && last) champion = entryOf(last, last.winner_side!);
    else if (final) { const t = await this.vbTable(this.prisma, id, ms, null, null); champion = t[0]?.entryId ?? null; }
    const byPlayer = new Map<string, { rows: VbPlayerStat[]; entryId: string; played: number }>();
    for (const r of stats) {
      const m = ms.find((x) => x.id === r.match_id)!; const entryId = entryOf(m, r.side_no);
      const row: VbPlayerStat = { key: r.player_id, side: 2, libero: r.is_libero, rallies: r.rallies, k: r.kills, ae: r.attack_errors, a: r.aces, se: r.service_errors, b: r.blocks, d: r.digs, as: r.assists, bh: r.ball_handling_errors, nf: r.net_faults, rp: r.reception_perfect, re: r.reception_errors };
      const cur = byPlayer.get(r.player_id) ?? { rows: [], entryId, played: 0 };
      cur.rows.push(row); if (r.rallies > 0) cur.played++; byPlayer.set(r.player_id, cur);
    }
    const eligible = [...byPlayer.entries()].filter(([, v]) => tournamentEligible(v.played, teamMatches.get(v.entryId) ?? 0));
    const totals = eligible.map(([pid, v]) => ({ ...sumStats(v.rows), key: pid, side: (v.entryId === champion ? 1 : 2) as 1 | 2 }));
    const awards = computeAwards(totals, 1);
    const players = new Map(stats.map((r) => [r.player_id, r.players]));
    const pub = await this.view.publicSet([...players.keys()]);
    const entries = await this.prisma.competition_entries.findMany({ where: { competition_id: id, category: 'TEAM' }, include: { teams: true } });
    return {
      competitionId: id, category: 'TEAM', final, minMatchesRule: 'At least 50% of the team\'s matches and at least 2', matchesCounted: detailed.length,
      awards: awards.map((a) => {
        const t = totals.find((x) => x.key === a.key)!; const pl = players.get(a.key)!; const e = entries.find((x) => x.id === byPlayer.get(a.key)!.entryId);
        return { award: a.award, playerId: a.key, displayName: this.view.label(pl, user.id, pub).displayName, teamId: e?.team_id ?? null, teamName: e?.teams?.name ?? null, score: a.score, matches: byPlayer.get(a.key)!.played,
          stats: { rallies: t.rallies, kills: t.k, attackErrors: t.ae, aces: t.a, serviceErrors: t.se, blocks: t.b, digs: t.d, assists: t.as, ballHandlingErrors: t.bh, netFaults: t.nf, receptionPerfect: t.rp, receptionErrors: t.re } };
      }),
    };
  }

  /** results of finished team matches as table inputs */
  private vbResults(ms: any[]): VbResult[] {
    return ms.filter((m) => m.status === 'CONFIRMED' && m.winner_side && m.entry1_id && m.entry2_id).map((m) => {
      const g = m.match_games.filter((x: any) => x.winner_side); const sA = g.filter((x: any) => x.winner_side === 1).length;
      return { a: m.entry1_id, b: m.entry2_id, winner: m.winner_side === 1 ? m.entry1_id : m.entry2_id, setsA: sA, setsB: g.length - sA, pointsA: m.match_games.reduce((t: number, x: any) => t + x.side1_points, 0), pointsB: m.match_games.reduce((t: number, x: any) => t + x.side2_points, 0), setsToWin: m.sets_to_win ?? 2 };
    });
  }
  /** ranked round-robin / pool table (V6, D-171); pool null = the whole category */
  private async vbTable(db: any, id: string, ms: any[], pool: number | null, user: AuthUser | null) {
    const entries = await db.competition_entries.findMany({ where: { competition_id: id, category: 'TEAM', seed: { not: null }, ...(pool ? { pool_no: pool } : {}) }, include: this.entryInclude });
    const ids = entries.map((e: any) => e.id as string);
    const rows = rankVbTable(ids, this.vbResults(ms.filter((m) => (pool ? m.pool_no === pool : m.pool_no == null) && ids.includes(m.entry1_id))));
    return rows.map((r) => { const e = entries.find((x: any) => x.id === r.id); return { entryId: r.id, teamId: e.team_id, label: e.teams?.name ?? 'Team', rank: r.rank, played: r.played, wins: r.wins, losses: r.losses, points: r.points, setsWon: r.setsWon, setsLost: r.setsLost, setRatio: r.setRatio, pointsFor: r.pointsFor, pointsAgainst: r.pointsAgainst, pointRatio: r.pointRatio }; });
  }

  /** all pool matches done: fill the knockout from the pool tables (once) */
  private async koFromPools(tx: any, m: any) {
    const cat = await tx.competition_categories.findFirst({ where: { competition_id: m.competition_id, category: m.category } });
    if (!cat || cat.fixture_type !== 'POOLS_KO' || !cat.pool_count) return;
    const all = await tx.matches.findMany({ where: { competition_id: m.competition_id, category: m.category }, include: { match_games: true } });
    const poolMs = all.filter((x: any) => x.pool_no != null);
    if (poolMs.some((x: any) => !['CONFIRMED', 'VOIDED'].includes(x.status))) return;
    const tables = [];
    for (let p = 1; p <= cat.pool_count; p++) {
      const ids = (await tx.competition_entries.findMany({ where: { competition_id: m.competition_id, category: m.category, pool_no: p }, select: { id: true } })).map((e: any) => e.id);
      tables.push({ poolNo: p, ids: rankVbTable(ids, this.vbResults(poolMs.filter((x: any) => x.pool_no === p))).map((r) => r.id) });
    }
    const seeds = koSeeds(tables, cat.advance_per_pool);
    const ko = knockout(seeds.length);
    const koMs = all.filter((x: any) => x.pool_no == null);
    const rounds = await tx.fixtures_rounds.findMany({ where: { competition_id: m.competition_id, category: m.category }, orderBy: { round_no: 'asc' } });
    const firstKo = rounds[rounds.length - ko.rounds]; // the first knockout round is the one before the final rounds
    for (const k of ko.matches.filter((x) => x.round === 1)) {
      const row = koMs.find((x: any) => x.round_id === firstKo.id && x.position === k.position);
      if (!row || row.entry1_id) continue;
      await this.fillSide(tx, row.id, 1, seeds[k.seedA! - 1]); await this.fillSide(tx, row.id, 2, seeds[k.seedB! - 1]);
    }
  }

  private async table(id: string, category: string, ms: any[], user: AuthUser) {
    const entries = await this.prisma.competition_entries.findMany({ where: { competition_id: id, category, seed: { not: null } }, include: this.entryInclude });
    const done = ms.filter((m) => m.status === 'CONFIRMED' && m.winner_side && m.entry1_id && m.entry2_id);
    const results = done.map((m) => {
      const g = m.match_games.filter((x: any) => x.winner_side); const gA = g.filter((x: any) => x.winner_side === 1).length;
      return { a: m.entry1_id, b: m.entry2_id, winner: m.winner_side === 1 ? m.entry1_id : m.entry2_id, gamesA: gA, gamesB: g.length - gA, pointsA: m.match_games.reduce((s: number, x: any) => s + x.side1_points, 0), pointsB: m.match_games.reduce((s: number, x: any) => s + x.side2_points, 0) };
    });
    const rows = rankTable(entries.map((e) => e.id), results);
    const labels = new Map<string, string>();
    for (const e of entries) labels.set(e.id, (await this.entryDto(e, user)).players.map((p: any) => p.displayName).join(' / '));
    return rows.map((r) => ({ entryId: r.id, label: labels.get(r.id), played: r.played, wins: r.wins, gameDiff: r.gameDiff, pointDiff: r.pointDiff, rank: r.rank }));
  }

  /** Called inside the settlement transaction when a tournament match is CONFIRMED: advance the winner, complete the event. */
  async onMatchConfirmed(tx: any, m: any) {
    if (!m.competition_id) return;
    if (m.pool_no != null) await this.koFromPools(tx, m);
    if (m.next_match_id && m.winner_side) {
      const winner = m.winner_side === 1 ? m.entry1_id : m.entry2_id;
      if (winner) await this.fillSide(tx, m.next_match_id, m.next_side_no, winner);
    }
    const open = await tx.matches.count({ where: { competition_id: m.competition_id, status: { notIn: ['CONFIRMED', 'VOIDED'] } } });
    const cats = await tx.competition_categories.findMany({ where: { competition_id: m.competition_id } });
    if (!open && cats.every((k: any) => k.fixture_generated)) await tx.competitions.update({ where: { id: m.competition_id }, data: { status: 'COMPLETED' } });
  }

  async disputes(user: AuthUser, page: PageParams) {
    const off = page.cursor?.o ? Number(page.cursor.o) : 0;
    const rows = await this.prisma.matches.findMany({ where: { status: 'DISPUTED' }, include: MATCH_INCLUDE, orderBy: [{ updated_at: 'asc' }, { id: 'asc' }], skip: off, take: page.limit + 1 });
    const items = []; for (const m of rows.slice(0, page.limit)) items.push(await this.view.dto(m, user.id, user.roles));
    return { items, nextCursor: rows.length > page.limit ? Buffer.from(JSON.stringify({ o: off + page.limit })).toString('base64url') : null };
  }
}

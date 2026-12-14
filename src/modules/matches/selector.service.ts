import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { ageOn, Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { PageParams } from '../../common/pagination';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { parse } from '../../common/validation';
import { bandOf } from '../assessments/summary.service';
import { dateStr } from '../me/presenters';
import { NotificationsService } from '../notifications/notifications.service';
import { MatchViewService } from './match-view.service';
import { activeParentId } from '../../domain/teen';
import { PlayerStatsService } from './player-stats.service';

const applySchema = z.object({ orgName: z.string().trim().min(2).max(80) });
const searchSchema = z.object({
  sportCode: z.string().min(2).max(40), cityId: z.string().uuid().optional(), state: z.string().max(60).optional(),
  ageBand: z.enum(['U12', 'U14', 'U16', 'U18', 'U23', 'OPEN']).optional(), gender: z.enum(['MALE', 'FEMALE']).optional(),
  minRating: z.coerce.number().int().min(0).max(4000).optional(), minWinRate: z.coerce.number().min(0).max(1).optional(), minMatches: z.coerce.number().int().min(0).max(1000).optional(),
});
const listSchema = z.object({ name: z.string().trim().min(2).max(60), note: z.string().trim().max(500).optional() });
const listPatch = listSchema.partial();
const addSchema = z.object({ playerId: z.string().uuid(), note: z.string().trim().max(500).optional() });

@Injectable()
export class SelectorService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService, private readonly stats: PlayerStatsService, private readonly notifications: NotificationsService) {}

  private dto(p: any) { return { userId: p.user_id, orgName: p.org_name, status: p.status, createdAt: p.created_at.toISOString() }; }

  async apply(user: AuthUser, raw: unknown) {
    const b = parse(applySchema, raw);
    const ex = await this.prisma.selector_profiles.findUnique({ where: { user_id: user.id } });
    if (ex && ex.status !== 'REJECTED') throw new AppError('CONFLICT', `Your application is ${ex.status}`, 409);
    const p = await this.prisma.selector_profiles.upsert({ where: { user_id: user.id }, update: { org_name: b.orgName, status: 'PENDING', verified_by: null, verified_at: null }, create: { user_id: user.id, org_name: b.orgName } });
    return this.dto(p);
  }
  async adminList(status?: string) {
    const rows = await this.prisma.selector_profiles.findMany({ where: status ? { status } : {}, orderBy: { created_at: 'asc' } });
    return rows.map((r) => this.dto(r));
  }
  async verify(admin: AuthUser, userId: string, raw: unknown) {
    const b = parse(z.object({ approve: z.boolean() }), raw);
    const p = await this.prisma.selector_profiles.findUnique({ where: { user_id: userId } });
    if (!p) throw new AppError('NOT_FOUND', 'No application', 404);
    const out = await this.prisma.$transaction(async (tx) => {
      const u = await tx.selector_profiles.update({ where: { user_id: userId }, data: { status: b.approve ? 'VERIFIED' : 'REJECTED', verified_by: admin.id, verified_at: this.clock.now() } });
      if (b.approve) { if (!(await tx.user_roles.count({ where: { user_id: userId, role: 'SELECTOR' } }))) await tx.user_roles.create({ data: { user_id: userId, role: 'SELECTOR' } }); } else await tx.user_roles.deleteMany({ where: { user_id: userId, role: 'SELECTOR' } });
      return u;
    });
    return this.dto(out);
  }

  /** adults, or minors whose parent granted LEADERBOARD_PUBLIC (BR-24) */
  private async eligible(rows: any[]) {
    const pub = await this.view.publicSet(rows.map((r) => r.players.id));
    return { pub, rows: rows.filter((r) => ageOn(dateStr(r.players.dob), this.clock.now()) >= 18 || pub.has(r.players.id)) };
  }
  private async card(user: AuthUser, r: any, pub: Set<string>, contact?: Map<string, string>) {
    const p = r.players; const age = ageOn(dateStr(p.dob), this.clock.now()); const city = p.cities ?? p.users?.cities;
    return {
      playerId: p.id, displayName: this.view.label(p, user.id, pub).displayName, cityName: city?.name ?? null, ageBand: bandOf(age).code, gender: p.gender,
      rating: r.rated_matches > 0 ? Math.round(r.rating) : null, winRate: r.matches ? Math.round((r.wins / r.matches) * 1000) / 1000 : 0, matches: r.matches,
      form: (await this.stats.formOf(p.id, r.sport_code)).results, contactStatus: (contact ?? (await this.contactMap(user.id, [p.id]))).get(p.id) ?? 'NONE',
    };
  }

  async players(user: AuthUser, q0: Record<string, any>, page: PageParams) {
    const q = parse(searchSchema, Object.fromEntries(Object.entries(q0).filter(([, v]) => v !== '' && v !== undefined)));
    if (!(await this.prisma.sports.findUnique({ where: { code: q.sportCode } }))) throw new AppError('NOT_FOUND', 'Sport not found', 404);
    const rows = await this.prisma.player_career_stats.findMany({
      where: { sport_code: q.sportCode, matches: { gte: Math.max(1, q.minMatches ?? 1) }, ...(q.minRating ? { rating: { gte: q.minRating } } : {}), players: { deleted_at: null, ...(q.gender ? { gender: q.gender } : {}) } },
      include: { players: { include: { cities: true, users: { include: { cities: true } } } } }, orderBy: [{ rating: 'desc' }, { player_id: 'asc' }], take: 2000,
    });
    const { pub, rows: ok } = await this.eligible(rows);
    const filtered = ok.filter((r) => {
      const city = r.players.cities ?? r.players.users.cities;
      return (!q.cityId || city?.id === q.cityId) && (!q.state || city?.state === q.state) && (!q.ageBand || bandOf(ageOn(dateStr(r.players.dob), this.clock.now())).code === q.ageBand) && (!q.minWinRate || r.wins / r.matches >= q.minWinRate);
    });
    const off = page.cursor?.o ? Number(page.cursor.o) : 0;
    const slice = filtered.slice(off, off + page.limit); const contact = await this.contactMap(user.id, slice.map((r) => r.players.id));
    const items = []; for (const r of slice) items.push(await this.card(user, r, pub, contact));
    return { items, nextCursor: off + page.limit < filtered.length ? Buffer.from(JSON.stringify({ o: off + page.limit })).toString('base64url') : null };
  }

  // ---------- shortlists (private to the selector) ----------
  private async mine(user: AuthUser, id: string) {
    const l = await this.prisma.shortlists.findFirst({ where: { id, selector_user_id: user.id } });
    if (!l) throw new AppError('NOT_FOUND', 'Shortlist not found', 404);
    return l;
  }
  private async listDto(l: any) { return { id: l.id, name: l.name, note: l.note, playerCount: await this.prisma.shortlist_players.count({ where: { shortlist_id: l.id } }) }; }
  async lists(user: AuthUser) {
    const ls = await this.prisma.shortlists.findMany({ where: { selector_user_id: user.id }, orderBy: { created_at: 'desc' } });
    return Promise.all(ls.map((l) => this.listDto(l)));
  }
  async createList(user: AuthUser, raw: unknown) {
    const b = parse(listSchema, raw);
    return this.listDto(await this.prisma.shortlists.create({ data: { id: newId(), selector_user_id: user.id, name: b.name, note: b.note ?? null } }));
  }
  async patchList(user: AuthUser, id: string, raw: unknown) {
    const b = parse(listPatch, raw); await this.mine(user, id);
    return this.listDto(await this.prisma.shortlists.update({ where: { id }, data: { ...(b.name ? { name: b.name } : {}), ...(b.note !== undefined ? { note: b.note } : {}) } }));
  }
  async deleteList(user: AuthUser, id: string) { await this.mine(user, id); await this.prisma.shortlists.delete({ where: { id } }); }
  async listPlayers(user: AuthUser, id: string) {
    await this.mine(user, id);
    const sp = await this.prisma.shortlist_players.findMany({ where: { shortlist_id: id }, orderBy: { added_at: 'desc' } });
    const out = [];
    for (const s of sp) {
      const p = await this.prisma.players.findUnique({ where: { id: s.player_id }, include: { cities: true, users: { include: { cities: true } } } });
      if (!p || p.deleted_at) continue;
      const stat = await this.prisma.player_career_stats.findFirst({ where: { player_id: p.id }, orderBy: { rated_matches: 'desc' } });
      const pub = await this.view.publicSet([p.id]);
      out.push({ player: await this.card(user, { ...(stat ?? { rating: 1000, rated_matches: 0, matches: 0, wins: 0, sport_code: '' }), players: p }, pub), note: s.note, addedAt: s.added_at.toISOString() });
    }
    return out;
  }
  async addPlayer(user: AuthUser, id: string, raw: unknown) {
    const b = parse(addSchema, raw); await this.mine(user, id);
    const p = await this.prisma.players.findFirst({ where: { id: b.playerId, deleted_at: null } });
    const pub = p ? await this.view.publicSet([p.id]) : new Set<string>();
    if (!p || (ageOn(dateStr(p.dob), this.clock.now()) < 18 && !pub.has(p.id))) throw new AppError('NOT_FOUND', 'Player not found', 404);
    await this.prisma.shortlist_players.upsert({ where: { shortlist_id_player_id: { shortlist_id: id, player_id: p.id } }, update: { note: b.note ?? null }, create: { shortlist_id: id, player_id: p.id, note: b.note ?? null } });
    return (await this.listPlayers(user, id)).find((x) => x.player.playerId === p.id)!;
  }
  async removePlayer(user: AuthUser, id: string, playerId: string) {
    await this.mine(user, id);
    await this.prisma.shortlist_players.deleteMany({ where: { shortlist_id: id, player_id: playerId } });
  }

  // ---------- contact requests ----------
  private async contactMap(selectorId: string, playerIds: string[]) {
    const rows = playerIds.length ? await this.prisma.contact_requests.findMany({ where: { selector_user_id: selectorId, player_id: { in: playerIds } } }) : [];
    return new Map<string, string>(rows.map((r) => [r.player_id, r.status === 'PENDING' ? 'REQUESTED' : r.status]));
  }
  private reqDto(r: any, viewer: 'SELECTOR' | 'OWNER', pub: Set<string>, viewerId: string) {
    const p = r.players; const label = this.view.label(p, viewerId, pub);
    return {
      id: r.id, status: r.status, message: r.message, createdAt: r.created_at.toISOString(), decidedAt: r.decided_at?.toISOString() ?? null,
      player: { playerId: p.id, displayName: label.displayName, initials: label.initials, isMinor: ageOn(dateStr(p.dob), this.clock.now()) < 18 },
      selector: { userId: r.selector_user_id, orgName: r.users_contact_requests_selector_user_idTousers?.selector_profiles_selector_profiles_user_idTousers?.org_name ?? null },
      contactPhone: viewer === 'SELECTOR' && r.status === 'ACCEPTED' ? p.users.phone_e164 : null,
    };
  }
  private readonly reqInclude = { players: { include: { users: true } }, users_contact_requests_selector_user_idTousers: { include: { selector_profiles_selector_profiles_user_idTousers: true } } };

  async requestContact(user: AuthUser, raw: unknown) {
    const b = parse(z.object({ playerId: z.string().uuid(), message: z.string().trim().max(300).optional() }), raw);
    const p = await this.prisma.players.findFirst({ where: { id: b.playerId, deleted_at: null } });
    const pub = p ? await this.view.publicSet([p.id]) : new Set<string>();
    if (!p || (ageOn(dateStr(p.dob), this.clock.now()) < 18 && !pub.has(p.id))) throw new AppError('NOT_FOUND', 'Player not found', 404);
    const ex = await this.prisma.contact_requests.findUnique({ where: { selector_user_id_player_id: { selector_user_id: user.id, player_id: p.id } } });
    if (ex && ex.status !== 'DECLINED') throw new AppError('CONFLICT', `You already have a ${ex.status} request for this player`, 409);
    const r = await this.prisma.contact_requests.upsert({
      where: { selector_user_id_player_id: { selector_user_id: user.id, player_id: p.id } }, update: { status: 'PENDING', message: b.message ?? null, decided_at: null, decided_by: null, created_at: this.clock.now() },
      create: { id: newId(), selector_user_id: user.id, player_id: p.id, message: b.message ?? null }, include: this.reqInclude,
    });
    await this.notifications.notify({ userId: await this.deciderOf(p.owner_user_id), event: 'CONTACT_REQUEST', title: 'A selector wants to contact you', body: 'Open the request to accept or decline. Nothing is shared until you accept.', deepLink: 'whistleup://contact-requests', dedupeKey: `CR:${r.id}:${this.clock.now().getTime()}` }).catch(() => undefined);
    return this.reqDto(r, 'SELECTOR', pub, user.id);
  }
  /** D-204: requests for a teen go to the linked parent, never to the teen */
  /** the caller's own account plus the teens it is the linked parent of */
  private async ownedBy(userId: string) {
    return [userId, ...(await this.prisma.parent_links.findMany({ where: { parent_user_id: userId, status: 'ACTIVE' }, select: { teen_user_id: true } })).map((l) => l.teen_user_id)];
  }
  private async deciderOf(ownerId: string) { return (await activeParentId(this.prisma, ownerId)) ?? ownerId; }
  async myRequests(user: AuthUser) {
    const rs = await this.prisma.contact_requests.findMany({ where: { selector_user_id: user.id }, include: this.reqInclude, orderBy: { created_at: 'desc' } });
    const pub = await this.view.publicSet(rs.map((r) => r.player_id));
    for (const r of rs) { // the shared number of a teen is the parent's (D-204)
      const parentId = r.players.users.age_status !== 'ADULT' ? await activeParentId(this.prisma, r.players.owner_user_id) : null;
      const parent = parentId ? await this.prisma.users.findUnique({ where: { id: parentId } }) : null;
      if (parent) r.players.users = parent as any;
    }
    return rs.map((r) => this.reqDto(r, 'SELECTOR', pub, user.id));
  }
  /** requests for the caller's players (a parent sees their children's) */
  async inbox(user: AuthUser, status?: string) {
    if (user.ageStatus && user.ageStatus !== 'ADULT') return []; // a teen never sees selector requests; the parent does
    const rs = await this.prisma.contact_requests.findMany({ where: { players: { owner_user_id: { in: await this.ownedBy(user.id) } }, ...(status ? { status } : {}) }, include: this.reqInclude, orderBy: { created_at: 'desc' } });
    return rs.map((r) => this.reqDto(r, 'OWNER', new Set(), user.id));
  }
  async respond(user: AuthUser, id: string, raw: unknown) {
    const b = parse(z.object({ accept: z.boolean() }), raw);
    if (user.ageStatus && user.ageStatus !== 'ADULT') throw new AppError('TEEN_RESTRICTED', 'A parent answers contact requests', 403);
    const r = await this.prisma.contact_requests.findFirst({ where: { id, players: { owner_user_id: { in: await this.ownedBy(user.id) } } }, include: this.reqInclude });
    if (!r) throw new AppError('NOT_FOUND', 'Request not found', 404);
    if (r.status !== 'PENDING') throw new AppError('CONFLICT', `The request was already ${r.status}`, 409);
    const minor = ageOn(dateStr(r.players.dob), this.clock.now()) < 18;
    if (b.accept && minor) { // parent consent for a minor
      const c = await this.prisma.consents.findFirst({ where: { player_id: r.player_id, type: 'DATA_PROCESSING', parent_user_id: user.id }, orderBy: { created_at: 'desc' } });
      if (!c?.granted) throw new AppError('CONSENT_REQUIRED', 'Parent consent is needed before a selector can contact a minor', 422);
    }
    const u = await this.prisma.contact_requests.update({ where: { id }, data: { status: b.accept ? 'ACCEPTED' : 'DECLINED', decided_by: user.id, decided_at: this.clock.now() }, include: this.reqInclude });
    await this.notifications.notify({ userId: r.selector_user_id, event: 'CONTACT_RESPONSE', title: b.accept ? 'Contact request accepted' : 'Contact request declined', body: b.accept ? 'You can now see the contact number.' : 'The player declined your request.', deepLink: 'whistleup://selector/requests', dedupeKey: `CRR:${id}` }).catch(() => undefined);
    return this.reqDto(u, 'OWNER', new Set(), user.id);
  }
}

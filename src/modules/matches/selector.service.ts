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
import { MatchViewService } from './match-view.service';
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
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly view: MatchViewService, private readonly stats: PlayerStatsService) {}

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
  private async card(user: AuthUser, r: any, pub: Set<string>) {
    const p = r.players; const age = ageOn(dateStr(p.dob), this.clock.now()); const city = p.cities ?? p.users?.cities;
    return {
      playerId: p.id, displayName: this.view.label(p, user.id, pub).displayName, cityName: city?.name ?? null, ageBand: bandOf(age).code, gender: p.gender,
      rating: r.rated_matches > 0 ? Math.round(r.rating) : null, winRate: r.matches ? Math.round((r.wins / r.matches) * 1000) / 1000 : 0, matches: r.matches,
      form: (await this.stats.formOf(p.id, r.sport_code)).results, contactStatus: 'NONE',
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
    const items = []; for (const r of filtered.slice(off, off + page.limit)) items.push(await this.card(user, r, pub));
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
}

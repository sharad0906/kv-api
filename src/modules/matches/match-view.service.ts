import { Injectable } from '@nestjs/common';
import { ageOn, Clock } from '../../common/clock';
import { PrismaService } from '../../common/prisma.service';
import { AppError } from '../../common/problem';
import { effectiveTone } from '../../domain/commentary';
import { GAMES_TO_WIN, Layout, MatchFormat, replay, Rules, serverOf, gamePointSide, matchPointSide, isDeuce, Side } from '../../domain/match-rules';
import { AWARDS, QUICK_AWARDS_HINT } from '../../domain/vb-awards';
import { dateStr } from '../me/presenters';
import { loadVb, spOf, vbLiveBlock, vbRallyExtra } from './vb-live';

export const MATCH_INCLUDE = {
  match_side_players: { include: { players: true }, orderBy: [{ side_no: 'asc' as const }, { slot_no: 'asc' as const }] },
  match_games: { orderBy: { game_no: 'asc' as const } },
  match_sides: true,
  match_set_lineups: { orderBy: [{ set_no: 'asc' as const }, { side_no: 'asc' as const }, { position: 'asc' as const }] },
  match_confirmations: true,
  users_matches_scorer_user_idTousers: true,
  competitions: { select: { name: true, venue_name: true, cities: { select: { name: true } } } }, fixtures_rounds: { select: { name: true } }, play_sessions: { select: { name: true, venue: true } },
  users_matches_created_by_user_idTousers: { select: { cities: { select: { name: true } } } },
};
export type MatchRow = any;
export const DEADLINE_MS = 48 * 3_600_000;
const maskPhone = (e164: string) => `+91 ${e164.replace(/^\+91/, '').slice(0, 2)}•••••${e164.slice(-3)}`;
const nameOf = (u: { name: string | null } | null) => (u?.name ? `${u.name.split(/\s+/)[0]} ${u.name.split(/\s+/)[1]?.charAt(0) ?? ''}`.trim() : null);

/** Shared read side for matches: loading, access rules and the Match / MatchLive DTOs. */
@Injectable()
export class MatchViewService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock) {}

  async load(id: string, db: any = this.prisma): Promise<MatchRow> {
    const m = await db.matches.findUnique({ where: { id }, include: MATCH_INCLUDE });
    if (!m) throw new AppError('NOT_FOUND', 'Match not found', 404);
    return m;
  }
  rules(m: MatchRow): Rules { return { format: m.format as MatchFormat, pointsPerGame: m.points_per_game, deuce: m.deuce_enabled }; }
  layout(m: MatchRow): Layout {
    const l: Layout = { 1: [], 2: [] };
    for (const s of m.match_side_players) if (s.player_id) l[s.side_no as Side].push(s.player_id);
    return l;
  }
  ownerOf(m: MatchRow, uid: string) { return m.match_side_players.filter((s: any) => s.players?.owner_user_id === uid); }
  isParticipant(m: MatchRow, uid: string) { return this.ownerOf(m, uid).length > 0; }
  /** SELF mode: any participant (or the creator). USER mode: only the assigned scorer. */
  canScore(m: MatchRow, uid: string) {
    if (m.scorer_user_id) return m.scorer_user_id === uid;
    return m.created_by_user_id === uid || this.isParticipant(m, uid);
  }
  isAdmin(roles: string[]) { return roles.includes('PLATFORM_ADMIN'); }
  /** may this user see the match at all */
  /** D-96: the visibility that actually applies (a PRIVATE session caps its matches; a minor caps PUBLIC at FOLLOWERS until every minor's parent opts in) */
  async effectiveVisibility(m: MatchRow, session?: any | null): Promise<'PUBLIC' | 'FOLLOWERS' | 'PRIVATE'> {
    let v = m.visibility as 'PUBLIC' | 'FOLLOWERS' | 'PRIVATE';
    const s = session === undefined ? (m.session_id ? await this.prisma.play_sessions.findUnique({ where: { id: m.session_id } }) : null) : session;
    if (s && s.visibility === 'PRIVATE') v = 'PRIVATE';
    if (v === 'PUBLIC') {
      const minors = m.match_side_players.filter((x: any) => x.players && ageOn(dateStr(x.players.dob), this.clock.now()) < 18);
      if (minors.some((x: any) => !x.public_ok)) v = 'FOLLOWERS';
    }
    return v;
  }
  private isBase(m: MatchRow, uid: string, phone?: string | null) {
    return m.created_by_user_id === uid || m.scorer_user_id === uid || m.pending_scorer_user_id === uid || this.isParticipant(m, uid)
      || !!(phone && m.match_side_players.some((s: any) => s.invite_phone && s.invite_phone === phone));
  }
  async canView(m: MatchRow, uid: string) {
    const u = await this.prisma.users.findUnique({ where: { id: uid } });
    if (this.isBase(m, uid, u?.phone_e164)) return true;
    const s = m.session_id ? await this.prisma.play_sessions.findUnique({ where: { id: m.session_id } }) : null;
    const inSession = !!s && (s.creator_id === uid || !!(await this.prisma.session_members.count({ where: { session_id: s.id, user_id: uid } })));
    const sessionFollower = !!s && !!(await this.prisma.follows.count({ where: { user_id: uid, target_type: 'SESSION', target_id: s.id } }));
    if (m.status === 'SCHEDULED') return !!s && (s.visibility === 'PUBLIC' || inSession || sessionFollower); // queued matches: session people only
    if (inSession || (sessionFollower && m.visibility !== 'PRIVATE')) return true;
    const eff = await this.effectiveVisibility(m, s);
    if (eff === 'PUBLIC') return true;
    if (eff === 'PRIVATE') return false;
    const targets = [m.competition_id ? { target_type: 'TOURNAMENT', target_id: m.competition_id } : null,
      ...m.match_side_players.filter((x: any) => x.players && ageOn(dateStr(x.players.dob), this.clock.now()) >= 18).map((x: any) => ({ target_type: 'USER', target_id: x.players.owner_user_id }))].filter(Boolean) as any[];
    return targets.length > 0 && (await this.prisma.follows.count({ where: { user_id: uid, OR: targets } })) > 0;
  }

  /** BR-24: owners see their own; minors show initials unless LEADERBOARD_PUBLIC consent */
  async publicSet(playerIds: string[]): Promise<Set<string>> {
    if (!playerIds.length) return new Set();
    const cs = await this.prisma.consents.findMany({ where: { player_id: { in: playerIds }, type: 'LEADERBOARD_PUBLIC' }, orderBy: { created_at: 'desc' } });
    const seen = new Set<string>(); const ok = new Set<string>();
    for (const c of cs) { if (seen.has(c.player_id)) continue; seen.add(c.player_id); if (c.granted) ok.add(c.player_id); }
    return ok;
  }
  label(p: any, viewerId: string, pub: Set<string>) {
    const initials = `${p.first_name.charAt(0)}${p.last_name.charAt(0)}`.toUpperCase();
    const minor = ageOn(dateStr(p.dob), this.clock.now()) < 18;
    if (minor && p.owner_user_id !== viewerId && !pub.has(p.id)) return { displayName: `${initials.charAt(0)}.${initials.charAt(1)}.`, initials };
    return { displayName: `${p.first_name} ${p.last_name.charAt(0)}.`, initials };
  }
  anyMinor(m: MatchRow) { return m.match_side_players.some((s: any) => s.players && ageOn(dateStr(s.players.dob), this.clock.now()) < 18); }

  async dto(m: MatchRow, viewerId: string, roles: string[] = []) {
    const viewer = await this.prisma.users.findUnique({ where: { id: viewerId } });
    const pids = m.match_side_players.map((s: any) => s.player_id).filter(Boolean) as string[];
    const [pub, career] = await Promise.all([
      this.publicSet(pids),
      pids.length ? this.prisma.player_career_stats.findMany({ where: { player_id: { in: pids }, sport_code: m.sport_code } }) : [],
    ]);
    const creator = m.created_by_user_id === viewerId;
    const isVb = m.sport_code === 'VOLLEYBALL';
    const slots = m.match_side_players.map((s: any) => {
      const l = s.is_guest ? { displayName: s.guest_name || 'Guest', initials: (s.guest_name || 'G').split(/\s+/).map((w: string) => w[0]).join('').slice(0, 2).toUpperCase() } : s.players ? this.label(s.players, viewerId, pub) : { displayName: s.invite_name || 'Invited player', initials: (s.invite_name || 'IP').split(/\s+/).map((w: string) => w[0]).join('').slice(0, 2).toUpperCase() };
      const c = career.find((x: any) => x.player_id === s.player_id);
      return {
        sideNo: s.side_no, slotNo: s.slot_no, playerId: s.player_id, displayName: l.displayName, initials: l.initials, status: s.status, parentApproval: s.parent_approval,
        userId: s.players && (creator || this.canScore(m, viewerId) || this.isParticipant(m, viewerId)) ? s.players.owner_user_id : null,
        isMine: s.players?.owner_user_id === viewerId, rating: c && c.rated_matches > 0 ? Math.round(c.rating) : null,
        invitePhoneMasked: s.invite_phone ? maskPhone(s.invite_phone) : null,
        inviteUrl: creator && s.status === 'INVITED' && s.invite_token ? `https://whistleup.app/m/${s.invite_token}` : null,
        ...(isVb ? { role: s.role, isGuest: s.is_guest, position: s.playing_position ?? null } : {}),
      };
    });
    const sides = (n: number) => m.match_sides.find((x: any) => x.side_no === n);
    const mine = this.ownerOf(m, viewerId);
    const confirmedSides = new Set(m.match_confirmations.filter((c: any) => c.decision === 'CONFIRM').map((c: any) => c.side_no));
    const mySides = [...new Set(mine.map((s: any) => s.side_no))] as number[];
    const canConfirm = m.status === 'SUBMITTED' && mySides.length === 1 && !m.match_confirmations.some((c: any) => c.side_no === mySides[0]);
    const pendingInvite = m.status === 'SCHEDULED' && m.match_side_players.some((s: any) => s.status === 'INVITED' && (s.players?.owner_user_id === viewerId || (!s.player_id && s.invite_phone && s.invite_phone === viewer?.phone_e164)));
    const canScore = m.status === 'LIVE' && this.canScore(m, viewerId);
    const canResolve = m.status === 'DISPUTED' && (this.isAdmin(roles) || m.scorer_user_id === viewerId || (creator && !this.isParticipant(m, viewerId)));
    const pom = m.player_of_match_id ? m.match_side_players.find((s: any) => s.player_id === m.player_of_match_id) : null;
    let ratingDeltas: any[] | undefined;
    if (m.status === 'CONFIRMED' && m.rated) {
      const rh = await this.prisma.rating_history.findMany({ where: { match_id: m.id } });
      ratingDeltas = rh.map((r) => ({ playerId: r.player_id, before: Math.round(r.rating_before), after: Math.round(r.rating_after), delta: Math.round(r.rating_after) - Math.round(r.rating_before) }));
    }
    void confirmedSides;
    const vbAwards = isVb && ['SUBMITTED', 'CONFIRMED'].includes(m.status) ? await this.vbAwards(m, viewerId, pub) : null;
    const scorerUser = m.users_matches_scorer_user_idTousers;
    const pu = m.pending_scorer_user_id ? await this.prisma.users.findUnique({ where: { id: m.pending_scorer_user_id } }) : null;
    const pendingScorer = pu ? { userId: pu.id, displayName: nameOf(pu) } : null;
    const live = ['SCHEDULED', 'LIVE'].includes(m.status);
    const effectiveVisibility = await this.effectiveVisibility(m);
    const need = isVb ? 0 : m.category === 'SINGLES' ? 2 : 4;
    const vbFull = !isVb || [1, 2].every((n) => m.match_side_players.filter((x: any) => x.side_no === n && x.role === 'STARTER').length === m.team_size);
    const ready = vbFull && (isVb ? m.match_side_players.length > 0 : m.match_side_players.length === need) && m.match_side_players.every((s: any) => s.status === 'ACCEPTED' && s.parent_approval !== 'PENDING' && s.parent_approval !== 'DECLINED');
    return {
      id: m.id, kind: m.kind, competitionId: m.competition_id, competitionName: m.competitions?.name ?? null, roundName: m.fixtures_rounds?.name ?? null, sessionId: m.session_id, sessionName: m.play_sessions?.name ?? null,
      venueName: m.competitions?.venue_name ?? m.play_sessions?.venue ?? null, cityName: m.competitions?.cities?.name ?? m.users_matches_created_by_user_idTousers?.cities?.name ?? null, queuePos: m.queue_pos, pendingScorer, sportCode: m.sport_code, category: m.category, status: m.status, format: m.format, pointsPerGame: m.points_per_game,
      scoringMode: m.scoring_mode, visibility: m.visibility, effectiveVisibility, deuce: m.deuce_enabled, funCommentary: m.fun_commentary, commentaryTone: effectiveTone(m.fun_commentary, this.anyMinor(m)), locale: m.locale, court: m.court,
      scheduledAt: m.scheduled_at?.toISOString() ?? null, startedAt: m.started_at?.toISOString() ?? null, endedAt: m.ended_at?.toISOString() ?? null,
      scorer: { mode: m.scorer_user_id ? 'USER' : 'SELF', userId: m.scorer_user_id, displayName: nameOf(scorerUser) },
      slots,
      games: m.match_games.map((g: any) => ({ gameNo: g.game_no, side1: g.side1_points, side2: g.side2_points, winnerSide: g.winner_side })),
      gamesWon: { side1: sides(1)?.games_won ?? 0, side2: sides(2)?.games_won ?? 0 },
      winnerSide: m.winner_side, resultReason: m.result_reason, resultNote: m.result_note, rated: m.rated,
      ready,
      playerOfMatch: pom?.players ? { playerId: pom.player_id, displayName: this.label(pom.players, viewerId, pub).displayName } : null,
      deadlineAt: m.status === 'SUBMITTED' && m.submitted_at ? new Date(m.submitted_at.getTime() + DEADLINE_MS).toISOString() : null,
      disputeReason: m.dispute_reason,
      ...(ratingDeltas ? { ratingDeltas } : {}),
      me: {
        playerIds: mine.map((s: any) => s.player_id), sideNo: mySides.length === 1 ? mySides[0] : null, isCreator: creator, isScorer: m.scorer_user_id === viewerId, canScore,
        canOptInPublic: m.visibility === 'PUBLIC' && mine.some((x: any) => x.players && ageOn(dateStr(x.players.dob), this.clock.now()) < 18 && !x.public_ok),
        canStart: m.status === 'SCHEDULED' && this.canScore(m, viewerId) && ready,
        canSubmit: canScore || (m.status === 'SCHEDULED' && this.canScore(m, viewerId)), canConfirm, canNominateScorer: live && (this.canScore(m, viewerId) || creator), isPendingScorer: live && m.pending_scorer_user_id === viewerId,
        needsMyAction: canConfirm || pendingInvite || canResolve || (live && m.pending_scorer_user_id === viewerId),
      },
      createdAt: m.created_at.toISOString(),
      ...(isVb ? { volleyball: { ...this.vbDto(m), ...(vbAwards ?? {}) } } : {}),
    };
  }

  /** V5 awards of a finished match (computed at submit); QUICK matches carry the hint instead (D-165) */
  async vbAwards(m: MatchRow, viewerId: string, pub: Set<string>) {
    if (m.scoring_mode === 'QUICK') return { awards: [], awardsHint: QUICK_AWARDS_HINT };
    const [rows, stats] = await Promise.all([this.prisma.match_awards.findMany({ where: { match_id: m.id } }), this.prisma.vb_match_stats.findMany({ where: { match_id: m.id } })]);
    const order = AWARDS as readonly string[];
    return { awardsHint: null, awards: rows.sort((a, b) => order.indexOf(a.award) - order.indexOf(b.award)).map((a) => {
      const sp = m.match_side_players.find((x: any) => x.player_id === a.player_id); const st = stats.find((x) => x.player_id === a.player_id);
      return { award: a.award, playerId: a.player_id, sideNo: a.side_no, slotNo: sp?.slot_no ?? null, displayName: sp?.players ? this.label(sp.players, viewerId, pub).displayName : 'Player', score: Number(a.score),
        stats: st ? { rallies: st.rallies, kills: st.kills, attackErrors: st.attack_errors, aces: st.aces, serviceErrors: st.service_errors, blocks: st.blocks, digs: st.digs, assists: st.assists, ballHandlingErrors: st.ball_handling_errors, netFaults: st.net_faults, receptionPerfect: st.reception_perfect, receptionErrors: st.reception_errors } : null };
    }) };
  }

  /** volleyball settings, team names and the per-set lineups (slotNo identifies the roster entry) */
  vbDto(m: MatchRow) {
    const sets = new Map<string, any>();
    for (const l of m.match_set_lineups ?? []) {
      const k = `${l.set_no}:${l.side_no}`;
      if (!sets.has(k)) sets.set(k, { setNo: l.set_no, side: l.side_no, positions: [] });
      const slot = m.match_side_players.find((s: any) => s.id === l.side_player_id);
      sets.get(k).positions.push({ position: l.position, slotNo: slot?.slot_no ?? null });
    }
    const name = (n: number) => m.match_sides.find((x: any) => x.side_no === n)?.team_name ?? null;
    return {
      teamSize: m.team_size, mode: m.vb_mode, setsToWin: m.sets_to_win, pointsPerSet: m.points_per_set, decidingSetPoints: m.deciding_set_points,
      liberoEnabled: m.libero_enabled, teamNames: { side1: name(1), side2: name(2) }, teamIds: { side1: m.match_sides.find((x: any) => x.side_no === 1)?.team_id ?? null, side2: m.match_sides.find((x: any) => x.side_no === 2)?.team_id ?? null }, lineups: [...sets.values()],
    };
  }

  /** MatchLive from the persisted non-undone rallies */
  async liveDto(m: MatchRow, db: any = this.prisma) {
    if (m.sport_code === 'VOLLEYBALL') return this.vbLiveDto(m, db);
    const rallies = await db.rally_events.findMany({ where: { match_id: m.id, undone_at: null }, orderBy: { seq: 'asc' } });
    const rules = this.rules(m); const layout = this.layout(m);
    const { state, infos } = replay(rallies.map((r: any) => r.point_winner_side as Side), rules, layout);
    const last = rallies[rallies.length - 1] ?? null;
    const lastCommentary = await db.commentary_lines.findFirst({ where: { match_id: m.id, retracted_at: null }, orderBy: { seq: 'desc' } });
    const finished = ['SUBMITTED', 'CONFIRMED'].includes(m.status);
    const over = state.over || (finished && m.result_reason !== 'COMPLETED');
    const srv = serverOf(state);
    const srvPlayer = srv.playerId ? m.match_side_players.find((s: any) => s.player_id === srv.playerId)?.players : null;
    const games = state.games.map((g) => ({ gameNo: g.gameNo, side1: g.side1, side2: g.side2, winnerSide: g.winnerSide }));
    if (!state.over) games.push({ gameNo: state.gameNo, side1: state.score[0], side2: state.score[1], winnerSide: null });
    const lastInfo = infos[infos.length - 1];
    const status = m.status;
    return {
      matchId: m.id, status, version: m.rally_version, gameNo: state.over ? state.games.length : state.gameNo,
      score: state.over ? { side1: state.games[state.games.length - 1].side1, side2: state.games[state.games.length - 1].side2 } : { side1: state.score[0], side2: state.score[1] },
      gamesWon: { side1: state.gamesWon[0], side2: state.gamesWon[1] },
      games: rallies.length || status !== 'SCHEDULED' ? games : [],
      serving: over || status === 'SCHEDULED' ? null : { sideNo: srv.sideNo, serverPlayerId: srv.playerId, serverInitials: srvPlayer ? `${srvPlayer.first_name.charAt(0)}${srvPlayer.last_name.charAt(0)}`.toUpperCase() : '', serveFromRight: srv.fromRight },
      matchOver: over, winnerSide: m.winner_side ?? state.winner,
      gamePointSide: gamePointSide(state, rules), matchPointSide: matchPointSide(state, rules), deuce: isDeuce(state, rules),
      changeEnds: lastInfo?.changeEnds ?? null,
      lastRally: last ? this.rallyDto(last) : null, rallyCount: rallies.length, commentaryLatestSeq: lastCommentary?.seq ?? 0, updatedAt: (m.updated_at as Date).toISOString(),
    };
  }
  /** volleyball: same MatchLive shape (sets as games), plus the `volleyball` block */
  async vbLiveDto(m: MatchRow, db: any) {
    const l = await loadVb(db, m); const st = l.replay.state; const now = this.clock.now();
    const last = l.rallies[l.rallies.length - 1] ?? null; const lastInfo = l.replay.infos[l.replay.infos.length - 1];
    const lastCommentary = await db.commentary_lines.findFirst({ where: { match_id: m.id, retracted_at: null }, orderBy: { seq: 'desc' } });
    const finished = ['SUBMITTED', 'CONFIRMED'].includes(m.status);
    const over = st.over || (finished && m.result_reason !== 'COMPLETED');
    const games = st.sets.map((g) => ({ gameNo: g.setNo, side1: g.side1, side2: g.side2, winnerSide: g.winnerSide }));
    if (!st.over) games.push({ gameNo: st.setNo, side1: st.score[0], side2: st.score[1], winnerSide: null });
    const sp = !over && m.status !== 'SCHEDULED' ? spOf(m, st.serving, st.court[st.serving][0]) : null;
    const blk = vbLiveBlock(m, l, now);
    return {
      matchId: m.id, status: m.status, version: m.rally_version, gameNo: st.over ? st.sets.length : st.setNo,
      score: st.over ? { side1: st.sets[st.sets.length - 1].side1, side2: st.sets[st.sets.length - 1].side2 } : { side1: st.score[0], side2: st.score[1] },
      gamesWon: { side1: st.setsWon[0], side2: st.setsWon[1] },
      games: l.rallies.length || m.status !== 'SCHEDULED' ? games : [],
      serving: over || m.status === 'SCHEDULED' ? null : { sideNo: st.serving, serverPlayerId: sp?.player_id ?? null, serverInitials: blk.serving ? blk.serving.name.replace(/[^\p{L}]/gu, '').slice(0, 2).toUpperCase() : '', serveFromRight: true },
      matchOver: over, winnerSide: m.winner_side ?? st.winner,
      gamePointSide: blk.setPointSide, matchPointSide: blk.matchPointSide, deuce: false,
      changeEnds: lastInfo?.changeEnds ?? (lastInfo?.setEnded && !lastInfo.matchEnded ? 'GAME_END' : null),
      lastRally: last ? { ...this.rallyDto(last), ...vbRallyExtra(last) } : null, rallyCount: l.rallies.length, commentaryLatestSeq: lastCommentary?.seq ?? 0, updatedAt: (m.updated_at as Date).toISOString(),
      volleyball: blk,
    };
  }
  rallyDto(r: any) {
    const sc = r.score_after as any;
    return {
      id: r.id, seq: r.seq, gameNo: r.game_no, serverPlayerId: r.server_player_id, lastHitterPlayerId: r.last_hitter_player_id, shotType: r.shot_type, zoneRow: r.zone_row, zoneCol: r.zone_col, landing: r.landing ?? null,
      result: r.result, pointWinnerSide: r.point_winner_side, scoreAfter: { gameNo: sc.gameNo, side1: sc.side1, side2: sc.side2, gamesSide1: sc.gamesSide1, gamesSide2: sc.gamesSide2 },
    };
  }
}
export { GAMES_TO_WIN };

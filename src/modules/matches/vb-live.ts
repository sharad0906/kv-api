import { ageOn } from '../../common/clock';
import { Lineups, PointInfo, replayVb, ReplayResult, Roster, setPointOf, matchPointOf, MAX_TIMEOUTS, subLimit, VbConfig } from '../../domain/vb-engine';
import { VbRole } from '../../domain/volleyball';
import { dateStr } from '../me/presenters';

export type Side = 1 | 2;
export const vbConfig = (m: any): VbConfig => ({ mode: m.vb_mode, teamSize: m.team_size, setsToWin: m.sets_to_win, pointsPerSet: m.points_per_set, decidingSetPoints: m.deciding_set_points, liberoEnabled: m.libero_enabled });
export const vbRoster = (m: any): Roster => {
  const r: Roster = { 1: [], 2: [] };
  for (const s of m.match_side_players) r[s.side_no as Side].push({ slot: s.slot_no, role: s.role as VbRole });
  return r;
};
export function vbLineups(m: any): Lineups {
  const l: Lineups = {};
  for (const x of m.match_set_lineups ?? []) {
    const slot = m.match_side_players.find((s: any) => s.id === x.side_player_id)?.slot_no;
    if (slot === undefined) continue;
    ((l[x.set_no] ??= {})[x.side_no as Side] ??= {})[x.position] = slot;
  }
  return l;
}
export const spOf = (m: any, side: number, slot: number) => m.match_side_players.find((s: any) => s.side_no === side && s.slot_no === slot);
/** minors show initials (BR-24 / kind tone), adults and guests their first name */
export function vbName(m: any, side: number, slot: number, now: Date): string {
  const s = spOf(m, side, slot);
  if (!s) return '';
  if (s.is_guest) return s.guest_name ?? 'Guest';
  if (s.players) return ageOn(dateStr(s.players.dob), now) < 18 ? `${s.players.first_name.charAt(0)}.${s.players.last_name.charAt(0)}.` : s.players.first_name;
  return s.invite_name?.split(/\s+/)[0] ?? 'Player';
}
export const teamLabel = (m: any, side: Side) => m.match_sides.find((x: any) => x.side_no === side)?.team_name ?? `Team ${side === 1 ? 'A' : 'B'}`;

export interface VbLoaded { rallies: any[]; subs: any[]; touches: any[]; timeouts: any[]; replay: ReplayResult; cfg: VbConfig; roster: Roster }
export async function loadVb(db: any, m: any): Promise<VbLoaded> {
  const [rallies, subs, touches, timeouts] = await Promise.all([
    db.rally_events.findMany({ where: { match_id: m.id, undone_at: null }, orderBy: { seq: 'asc' } }),
    db.match_substitutions.findMany({ where: { match_id: m.id, undone_at: null }, orderBy: { created_at: 'asc' } }),
    db.rally_touches.findMany({ where: { match_id: m.id, undone_at: null }, orderBy: { seq: 'asc' } }),
    db.match_timeouts.findMany({ where: { match_id: m.id }, orderBy: { created_at: 'asc' } }),
  ]);
  const cfg = vbConfig(m); const roster = vbRoster(m);
  const slotOf = (id: string) => m.match_side_players.find((s: any) => s.id === id)?.slot_no;
  const vsubs = subs.map((s: any) => ({ setNo: s.set_no, side: s.side_no as Side, outSlot: slotOf(s.out_side_player_id), inSlot: slotOf(s.in_side_player_id), atRally: s.at_rally }));
  const replay = replayVb(cfg, roster, vbLineups(m), rallies.map((r: any) => r.point_winner_side as Side), vsubs);
  return { rallies, subs, touches, timeouts, replay, cfg, roster };
}

export const RECEPTION = { POOR: 1, OK: 2, PERFECT: 3 } as const;
const RQ = ['', 'POOR', 'OK', 'PERFECT'];
const ref = (v: any) => (v ? { sideNo: v.s, slotNo: v.n } : null);
export function vbRallyExtra(r: any) {
  const v = r.vb ?? {};
  return { action: r.vb_action ?? null, server: ref(v.server), actor: ref(v.actor), assist: ref(v.assist), dig: ref(v.dig), receiver: ref(v.receiver), receptionQuality: r.reception_quality ? RQ[r.reception_quality] : null, touches: v.touches ?? 0 };
}

/** the volleyball block of MatchLive: rotation, on court, bench, substitutions, timeouts and the open rally chain */
export function vbLiveBlock(m: any, l: VbLoaded, now: Date) {
  const st = l.replay.state; const cfg = l.cfg;
  const side = (s: Side) => {
    const court = st.court[s]; const all = l.roster[s].map((r) => r.slot);
    const used = l.timeouts.filter((t: any) => t.set_no === st.setNo && t.side_no === s).length;
    return {
      rotation: cfg.mode === 'ROTATION' ? court.map((slotNo, i) => ({ position: i + 1, slotNo })) : [],
      onCourt: court, bench: all.filter((x) => !court.includes(x)),
      liberoOnCourt: court.find((x) => l.roster[s].find((r) => r.slot === x)?.role === 'LIBERO') ?? null,
      substitutions: { used: st.subsUsed[s - 1], limit: subLimit(cfg) },
      timeouts: { used, max: MAX_TIMEOUTS, remaining: Math.max(0, MAX_TIMEOUTS - used) },
    };
  };
  return {
    mode: cfg.mode, setNo: st.over ? st.sets.length : st.setNo, sets: st.sets.map((x) => ({ setNo: x.setNo, side1: x.side1, side2: x.side2, winnerSide: x.winnerSide })),
    side1: side(1), side2: side(2),
    serving: st.over ? null : { sideNo: st.serving, slotNo: st.court[st.serving][0], name: vbName(m, st.serving, st.court[st.serving][0], now) },
    chain: l.touches.filter((t: any) => !t.rally_id).map((t: any) => ({ seq: t.seq, type: t.type, sideNo: t.side_no, slotNo: t.slot_no, name: vbName(m, t.side_no, t.slot_no, now) })),
    timeoutLog: l.timeouts.map((t: any) => ({ id: t.id, setNo: t.set_no, sideNo: t.side_no, score: { side1: t.score_side1, side2: t.score_side2 }, at: t.created_at.toISOString() })),
    setPointSide: setPointOf(cfg, st), matchPointSide: matchPointOf(cfg, st),
  };
}
export type { PointInfo };

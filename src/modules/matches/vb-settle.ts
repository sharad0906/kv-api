import { newId } from '../../common/ids';
import { computeAwards, deriveVbStats, VbPlayerStat } from '../../domain/vb-awards';
import { loadVb } from './vb-live';

type Side = 1 | 2;
/** Volleyball submit data (V4/V5): who played, per-player match stats for rating/career, and the DETAILED rally stats and awards. */
export async function vbSettle(tx: any, m: any, winner: Side) {
  const l = await loadVb(tx, m);
  const sp = (side: number, slot: number) => m.match_side_players.find((s: any) => s.side_no === side && s.slot_no === slot);
  const libero = new Set<string>(m.match_side_players.filter((s: any) => s.role === 'LIBERO').map((s: any) => `${s.side_no}:${s.slot_no}`));
  const rallies = l.rallies.map((r: any) => ({ id: r.id, pointWinnerSide: r.point_winner_side as Side, action: r.vb_action as string | null, vb: r.vb, receptionQuality: r.reception_quality as number | null, court1: (r.rotation?.side1 ?? []) as number[], court2: (r.rotation?.side2 ?? []) as number[] }));
  const touches = l.touches.map((t: any) => ({ rallyId: t.rally_id as string | null, type: t.type as string, sideNo: t.side_no as number, slotNo: t.slot_no as number }));
  const st = l.replay.state;
  const derived = deriveVbStats(rallies, touches, libero);
  // who played: on court for at least one rally (starters when no rally was played)
  const played = new Set<string>();
  for (const k of derived.keys()) if ((derived.get(k)!.rallies > 0)) played.add(k);
  if (!rallies.length) for (const s of m.match_side_players) if (s.role === 'STARTER') played.add(`${s.side_no}:${s.slot_no}`);
  const setsWon = (s: Side) => st.sets.filter((x) => x.winnerSide === s).length;
  const pts = (s: Side) => l.rallies.filter((r: any) => r.point_winner_side === s).length;
  const players: { playerId: string; sideNo: Side; slotNo: number }[] = [];
  for (const k of played) {
    const [side, slot] = k.split(':').map(Number); const s = sp(side, slot);
    if (s?.player_id && !players.some((p) => p.playerId === s.player_id)) players.push({ playerId: s.player_id, sideNo: side as Side, slotNo: slot });
  }
  const pms = players.map((p) => {
    const d = derived.get(`${p.sideNo}:${p.slotNo}`);
    const other: Side = p.sideNo === 1 ? 2 : 1;
    return { match_id: m.id, player_id: p.playerId, side_no: p.sideNo, won: p.sideNo === winner, games_won: setsWon(p.sideNo), games_lost: setsWon(other), points_won: pts(p.sideNo), points_lost: pts(other),
      winners: d ? d.k + d.a + d.b : 0, smashes: d?.k ?? 0, unforced_errors: d ? d.ae + d.bh + d.nf + d.re : 0, forced_errors: 0, service_faults: d?.se ?? 0, longest_streak: 0 };
  });
  const detailed = m.scoring_mode !== 'QUICK' && rallies.length > 0;
  let vbRows: any[] = []; let awards: { id: string; match_id: string; award: string; player_id: string; side_no: number; score: number }[] = [];
  if (detailed) {
    const byPlayer = new Map<string, VbPlayerStat>();
    const slotOfPlayer = new Map(players.map((p) => [p.playerId, p]));
    for (const p of players) { const d = derived.get(`${p.sideNo}:${p.slotNo}`); if (d) byPlayer.set(p.playerId, { ...d, key: p.playerId }); }
    vbRows = [...byPlayer.values()].map((s) => { const p = slotOfPlayer.get(s.key)!; return { match_id: m.id, player_id: s.key, side_no: p.sideNo, slot_no: p.slotNo, is_libero: s.libero, rallies: s.rallies, kills: s.k, attack_errors: s.ae, aces: s.a, service_errors: s.se, blocks: s.b, digs: s.d, assists: s.as, ball_handling_errors: s.bh, net_faults: s.nf, reception_perfect: s.rp, reception_errors: s.re }; });
    awards = computeAwards([...byPlayer.values()], winner).map((a) => ({ id: newId(), match_id: m.id, award: a.award, player_id: a.key, side_no: slotOfPlayer.get(a.key)!.sideNo, score: a.score }));
  }
  return { players, pms, vbRows, awards, mvpPlayerId: awards.find((a) => a.award === 'MVP')?.player_id ?? null };
}

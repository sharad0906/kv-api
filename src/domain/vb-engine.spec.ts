import { rotate } from './volleyball';
import { applyRally, applySub, initVb, replayVb, Roster, setWinner, shift, startCourts, VbConfig, Side } from './vb-engine';

const cfg = (o: Partial<VbConfig> = {}): VbConfig => ({ mode: 'ROTATION', teamSize: 6, setsToWin: 2, pointsPerSet: 25, decidingSetPoints: 15, liberoEnabled: true, ...o });
const roster = (): Roster => {
  const mk = (): Roster[1] => [1, 2, 3, 4, 5, 6].map((s) => ({ slot: s, role: 'STARTER' as const })).concat([{ slot: 7, role: 'BENCH' as const }, { slot: 8, role: 'BENCH' as const }, { slot: 9, role: 'LIBERO' as const }] as any);
  return { 1: mk(), 2: mk() };
};
const run = (winners: Side[], c = cfg(), r = roster()) => replayVb(c, r, {}, winners);
const times = (s: Side, n: number): Side[] => Array(n).fill(s);

describe('volleyball engine (V-M2)', () => {
  it('the server is position 1 and rotation order follows side-out (clockwise)', () => {
    let { state } = run([]);
    expect(state.serving).toBe(1); expect(state.court[1][0]).toBe(1);
    ({ state } = run([1, 1])); expect(state.court[1]).toEqual([1, 2, 3, 4, 5, 6]); // holding serve: no rotation
    ({ state } = run([2])); // side 2 wins the serve back: rotates, position 1 serves
    expect(state.serving).toBe(2); expect(state.court[2]).toEqual([2, 3, 4, 5, 6, 1]); expect(state.court[2][0]).toBe(2);
    ({ state } = run([2, 1])); expect(state.court[1]).toEqual([2, 3, 4, 5, 6, 1]);
    const pos = { 1: 'a', 2: 'b', 3: 'c', 4: 'd', 5: 'e', 6: 'f' } as Record<number, string>;
    const rot = rotate(pos); expect([1, 2, 3, 4, 5, 6].map((p) => rot[p])).toEqual(shift(Object.values(pos)));
  });
  it('sets end at 25 and the deciding set at 15, win by 2, no cap', () => {
    expect(setWinner(25, 23, 25)).toBe(1); expect(setWinner(25, 24, 25)).toBeNull(); expect(setWinner(24, 26, 25)).toBe(2); expect(setWinner(40, 38, 25)).toBe(1); expect(setWinner(15, 13, 15)).toBe(1);
    let { state } = run([...times(1, 24), ...times(2, 24)]);
    expect(state.sets).toHaveLength(0); expect(state.score).toEqual([24, 24]);
    ({ state } = run([...times(1, 24), ...times(2, 24), 1, 2, 1, 1]));
    expect(state.sets).toEqual([{ setNo: 1, side1: 27, side2: 25, winnerSide: 1 }]); expect(state.setNo).toBe(2); expect(state.setsWon).toEqual([1, 0]);
    // set 2 starts with side 2 serving; side 2 takes sets 2 and 3 -> deciding set to 15
    const s1 = times(1, 25); const s2 = times(2, 25); const s3 = [...times(1, 14), ...times(2, 14), 1, 2, 2, 2];
    ({ state } = run([...s1, ...s2, ...s3]));
    expect(state.sets[2]).toMatchObject({ side1: 15, side2: 17, winnerSide: 2 }); // 14-14, then 15-14, 15-15, 15-16, 15-17: win by 2, no cap
  });
  it('the deciding set is played to 15 with the side switch prompt at 8', () => {
    const c = cfg();
    const sets = [...times(1, 25), ...times(2, 25)];
    let st = replayVb(c, roster(), {}, sets).state; expect(st.setNo).toBe(3);
    const courts = startCourts(c, roster(), {}); let infos: any[] = [];
    for (let i = 0; i < 8; i++) { const r = applyRally(st, 1, c, roster(), courts); st = r.state; infos.push(r.info); }
    expect(infos.map((i) => i.changeEnds)).toEqual([null, null, null, null, null, null, null, 'MID_DECIDER']);
    for (let i = 0; i < 7; i++) { const r = applyRally(st, 1, c, roster(), courts); st = r.state; }
    expect(st.over).toBe(true); expect(st.winner).toBe(1); expect(st.sets[2]).toMatchObject({ side1: 15, side2: 0 });
  });
  it('FIXED mode passes the serve through the roster in listed order', () => {
    const c = cfg({ mode: 'FIXED', teamSize: 4, liberoEnabled: false });
    const r: Roster = { 1: [1, 2, 3, 4].map((s) => ({ slot: s, role: 'STARTER' as const })), 2: [1, 2, 3, 4].map((s) => ({ slot: s, role: 'STARTER' as const })) };
    const slots = (w: Side[]) => replayVb(c, r, {}, w).state.court;
    expect(slots([])[1]).toEqual([1, 2, 3, 4]);
    expect(slots([2, 1, 2])[2][0]).toBe(3); // side 2 regains serve twice: 2 then 3
  });
  it('libero: back row only, cannot serve, swap is not a substitution, auto swap back before the front row', () => {
    const c = cfg(); const r = roster(); let { state } = run([]);
    // libero for position 5 (slot 5) while serving is fine; for position 1 (the server) it is refused
    expect(applySub(state, c, r, 1, 1, 9, true).error).toMatch(/cannot serve/);
    expect(applySub(state, c, r, 1, 2, 9, true).error).toMatch(/back-row/); // position 2 is front row
    const ok = applySub(state, c, r, 1, 6, 9, true); expect(ok.error).toBeNull(); expect(ok.libero).toBe(true); expect(ok.state.subsUsed[0]).toBe(0);
    expect(ok.state.court[1]).toEqual([1, 2, 3, 4, 5, 9]);
    // side 1 loses the serve and wins it back twice: libero (pos 6) -> pos 5 -> pos 4 is front row: auto swap back
    const courts = startCourts(c, r, {}); let s = ok.state;
    s = applyRally(s, 2, c, r, courts).state; // side 2 serves now
    let info; ({ state: s, info } = applyRally(s, 1, c, r, courts)); // side 1 back: rotate, libero 6 -> 5
    expect(s.court[1].indexOf(9)).toBe(4);
    s = applyRally(s, 2, c, r, courts).state; ({ state: s, info } = applyRally(s, 1, c, r, courts));
    expect(info.liberoAuto).toEqual({ side: 1, liberoSlot: 9, inSlot: 6 }); expect(s.court[1]).not.toContain(9); expect(s.subsUsed[0]).toBe(0);
    // libero disabled
    expect(applySub(state, cfg({ liberoEnabled: false }), r, 1, 6, 9, true).error).toMatch(/not enabled/);
  });
  it('substitution limit (6 per set) and the return-to-own-position rule', () => {
    const c = cfg({ teamSize: 6 }); const r = roster(); let { state } = run([]);
    let x = applySub(state, c, r, 1, 2, 7, true); expect(x.error).toBeNull(); state = x.state;
    expect(applySub(state, c, r, 1, 3, 2, true).error).toMatch(/own position/); // 2 may only return for 7
    expect(applySub(state, c, r, 1, 3, 8, true).error).toBeNull();
    x = applySub(state, c, r, 1, 7, 2, true); expect(x.error).toBeNull(); state = x.state; // 2 returns for 7
    expect(applySub(state, c, r, 1, 2, 7, true).error).toMatch(/once per set/); // the pair is closed
    // exhaust: 6 subs per set
    let s = run([]).state; const pairs: [number, number][] = [[1, 7], [2, 8]];
    for (const [o, i] of pairs) s = applySub(s, c, r, 1, o, i, true).state;
    s = applySub(s, c, r, 1, 7, 1, true).state; s = applySub(s, c, r, 1, 8, 2, true).state; // returns count too
    expect(s.subsUsed[0]).toBe(4);
    s = applySub(s, c, r, 1, 3, 7, true).state; expect(s.subsUsed[0]).toBe(4); // 7 already used its return: refused
    const u = run([]).state; let t = u;
    const big: Roster = { 1: [...r[1], ...[10, 11, 12, 13].map((slot) => ({ slot, role: 'BENCH' as const }))], 2: r[2] };
    for (const [o, i] of [[1, 7], [2, 8], [3, 10], [4, 11], [5, 12], [6, 13]] as [number, number][]) { const q = applySub(t, c, big, 1, o, i, true); expect(q.error).toBeNull(); t = q.state; }
    expect(t.subsUsed[0]).toBe(6); s = t;
    expect(applySub(s, c, big, 1, 7, 1, true).error).toMatch(/At most 6/);
    // QUICK only shows: the limit is not enforced
    expect(applySub(s, c, big, 1, 7, 1, false).error).toBeNull();
  });
  it('comeback and set point triggers come from the engine', () => {
    const c = cfg(); const courts = startCourts(c, roster(), {}); let st = initVb(c, courts); const seen: any[] = [];
    for (const w of [...times(2, 5), ...times(1, 25)] as Side[]) { const r = applyRally(st, w, c, roster(), courts); st = r.state; seen.push(r.info); }
    expect(seen[seen.length - 1].comeback).toEqual({ side: 1, deficit: 5 }); expect(st.sets[0].winnerSide).toBe(1);
    expect(seen.filter((i) => i.setPointAfter === 1 && i.setPointBefore !== 1)).toHaveLength(1);
  });
});

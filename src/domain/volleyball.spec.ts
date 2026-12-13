import { DEFAULT_POINTS, lineupErrors, resolveSetup, rosterErrors, rotate, serverAt, isBackRow } from './volleyball';

describe('volleyball setup and rotation (V2)', () => {
  it('defaults: 25 points, deciding 15; 6-a-side defaults to ROTATION, others FIXED', () => {
    expect(DEFAULT_POINTS).toBe(25);
    expect(resolveSetup({ teamSize: 6, setsToWin: 2 }).value).toMatchObject({ mode: 'ROTATION', pointsPerSet: 25, decidingSetPoints: 15 });
    expect(resolveSetup({ teamSize: 2, setsToWin: 2 }).value).toMatchObject({ mode: 'FIXED', pointsPerSet: 25 });
    expect(resolveSetup({ teamSize: 6, setsToWin: 1 }).value.decidingSetPoints).toBe(25); // a single set is the deciding set
  });
  it('ROTATION and libero need 6-a-side rotation (D-162, D-169)', () => {
    expect(resolveSetup({ teamSize: 4, mode: 'ROTATION', setsToWin: 2 }).errors).toHaveLength(1);
    expect(resolveSetup({ teamSize: 6, mode: 'FIXED', liberoEnabled: true, setsToWin: 2 }).errors).toHaveLength(1);
    expect(resolveSetup({ teamSize: 6, liberoEnabled: true, setsToWin: 2 }).errors).toHaveLength(0);
  });
  it('roster: N starters, bench <= 4, one libero only when enabled', () => {
    const s = Array(6).fill('STARTER');
    expect(rosterErrors(s, 6, false)).toEqual([]);
    expect(rosterErrors(s.slice(1), 6, false)).toHaveLength(1);
    expect(rosterErrors([...s, ...Array(5).fill('BENCH')], 6, false)).toHaveLength(1);
    expect(rosterErrors([...s, 'LIBERO'], 6, false)).toHaveLength(1);
    expect(rosterErrors([...s, 'LIBERO'], 6, true)).toEqual([]);
    expect(rosterErrors([...s, 'LIBERO', 'LIBERO'], 6, true)).toHaveLength(1);
  });
  it('rotation is clockwise and six rotations return to the start', () => {
    const l = { 1: 'a', 2: 'b', 3: 'c', 4: 'd', 5: 'e', 6: 'f' };
    const r1 = rotate(l);
    expect(r1).toEqual({ 1: 'b', 2: 'c', 3: 'd', 4: 'e', 5: 'f', 6: 'a' });
    expect(serverAt(r1)).toBe('b');
    let x: Record<number, string> = l; for (let i = 0; i < 6; i++) x = rotate(x);
    expect(x).toEqual(l);
    expect([1, 2, 3, 4, 5, 6].filter(isBackRow)).toEqual([1, 5, 6]);
  });
  it('lineup validation', () => {
    const ok = [1, 2, 3, 4, 5, 6].map((p) => ({ position: p, key: `k${p}` }));
    expect(lineupErrors(ok)).toEqual([]);
    expect(lineupErrors(ok.slice(1))).not.toEqual([]);
    expect(lineupErrors([...ok.slice(1), { position: 2, key: 'k9' }])).not.toEqual([]);
    expect(lineupErrors([...ok.slice(1), { position: 6, key: 'k2' }])).not.toEqual([]);
  });
});

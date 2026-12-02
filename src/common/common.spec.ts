import { ageOn, Clock, istDate, istWeekday } from './clock';
import { formatInr, pctOf } from './money';
import { buildPage, decodeCursor, encodeCursor, parsePage } from './pagination';

describe('clock', () => {
  it('computes IST dates across the UTC boundary', () => {
    expect(istDate(new Date('2026-03-01T19:00:00Z'))).toBe('2026-03-02'); // 00:30 IST next day
    expect(istWeekday(new Date('2026-03-01T19:00:00Z'))).toBe(1); // Monday
  });
  it('age is evaluated on the IST calendar date', () => {
    expect(ageOn('2008-03-02', new Date('2026-03-01T19:00:00Z'))).toBe(18);
    expect(ageOn('2008-03-02', new Date('2026-03-01T10:00:00Z'))).toBe(17);
  });
  it('can be frozen and advanced', () => {
    const c = new Clock();
    c.freeze('2026-01-01T00:00:00Z');
    c.advance(60_000);
    expect(c.now().toISOString()).toBe('2026-01-01T00:01:00.000Z');
    c.unfreeze();
    expect(c.now().getFullYear()).toBeGreaterThan(2024);
  });
});

describe('money', () => {
  it('rounds once at the end', () => {
    expect(pctOf(99_900, 10)).toBe(9990);
    expect(pctOf(1, 50)).toBe(1); // 0.5 -> 1
    expect(pctOf(333, 10)).toBe(33);
  });
  it('formats paise in Indian grouping', () => {
    expect(formatInr(123456700)).toBe('₹12,34,567');
    expect(formatInr(50)).toBe('₹0.50');
    expect(formatInr(-150000)).toBe('-₹1,500');
  });
});

describe('pagination', () => {
  it('defaults and limits', () => {
    expect(parsePage({}).limit).toBe(20);
    expect(parsePage({ limit: '50' }).limit).toBe(50);
    expect(() => parsePage({ limit: '51' })).toThrow();
    expect(() => parsePage({ cursor: '!!!notbase64json' })).toThrow();
  });
  it('builds pages with next cursor', () => {
    const rows = [1, 2, 3, 4];
    const p = buildPage(rows, 3, (r) => ({ id: r }));
    expect(p.items).toEqual([1, 2, 3]);
    expect(decodeCursor(p.nextCursor!)).toEqual({ id: 3 });
    expect(buildPage([1, 2], 3, (r) => ({ id: r })).nextCursor).toBeNull();
    expect(decodeCursor(encodeCursor({ a: 1 }))).toEqual({ a: 1 });
  });
});

import { newId, uuidV5 } from './ids';
describe('ids', () => {
  it('generates sortable uuidv7', () => {
    const a = Array.from({ length: 50 }, () => newId());
    expect(a.every((x) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x))).toBe(true);
    expect([...a].sort()).toEqual(a);
    expect(new Set(a).size).toBe(50);
  });
  it('uuidv5 matches the RFC test vector', () => {
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
  });
});

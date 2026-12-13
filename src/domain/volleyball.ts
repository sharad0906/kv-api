/** Volleyball setup rules and the rotation model (V2). Pure functions, no I/O. */
export type VbMode = 'ROTATION' | 'FIXED';
export type VbRole = 'STARTER' | 'BENCH' | 'LIBERO';

/** D-182: playing positions, informational and optional, separate from the roster role */
export const POSITIONS = ['SETTER', 'OUTSIDE_HITTER', 'MIDDLE_BLOCKER', 'OPPOSITE', 'DEFENSIVE_SPECIALIST', 'LIBERO'] as const;
export type VbPosition = (typeof POSITIONS)[number];
/** the LIBERO position belongs to the libero role and the other way round */
export function positionError(role: VbRole, position?: string | null): string | null {
  if (!position) return null;
  if (position === 'LIBERO' && role !== 'LIBERO') return 'The LIBERO position needs the libero role';
  if (role === 'LIBERO' && position !== 'LIBERO') return 'A libero plays the LIBERO position';
  return null;
}
export const MAX_TEAM = 9;
export const MAX_BENCH = 4;
/** court positions 1..6; the back row is 1, 5, 6 (position 1 serves) */
export const BACK_ROW = [1, 5, 6] as const;

/** indoor only (D-176) */
export const DEFAULT_POINTS = 25;
/** best of 1/3/5 = setsToWin 1/2/3, stored in the badminton-shaped `format` column too so shared views keep working */
export const formatOf = (setsToWin: number) => (setsToWin === 1 ? 'SINGLE_GAME' : setsToWin === 2 ? 'BEST_OF_3' : 'BEST_OF_5');
export const maxSets = (setsToWin: number) => 2 * setsToWin - 1;

export interface VbSetup { teamSize: number; mode?: VbMode; setsToWin: number; pointsPerSet?: number; decidingSetPoints?: number; liberoEnabled?: boolean }
export interface VbResolved { teamSize: number; mode: VbMode; setsToWin: number; pointsPerSet: number; decidingSetPoints: number; liberoEnabled: boolean }

/** resolves defaults and returns field errors (empty when valid) */
export function resolveSetup(s: VbSetup): { value: VbResolved; errors: { field: string; message: string }[] } {
  const errors: { field: string; message: string }[] = [];
  const mode: VbMode = s.mode ?? (s.teamSize === 6 ? 'ROTATION' : 'FIXED');
  if (mode === 'ROTATION' && s.teamSize !== 6) errors.push({ field: 'volleyball.mode', message: 'ROTATION needs 6 players per side' });
  const liberoEnabled = !!s.liberoEnabled;
  if (liberoEnabled && mode !== 'ROTATION') errors.push({ field: 'volleyball.liberoEnabled', message: 'a libero needs 6-a-side ROTATION' });
  const pointsPerSet = s.pointsPerSet ?? DEFAULT_POINTS;
  const decidingSetPoints = s.setsToWin === 1 ? pointsPerSet : (s.decidingSetPoints ?? 15);
  return { value: { teamSize: s.teamSize, mode, setsToWin: s.setsToWin, pointsPerSet, decidingSetPoints, liberoEnabled }, errors };
}

/** roster shape per side: exactly N starters, at most 4 bench, at most 1 libero (only when enabled) */
export function rosterErrors(roles: VbRole[], teamSize: number, liberoEnabled: boolean): string[] {
  const n = (r: VbRole) => roles.filter((x) => x === r).length;
  const out: string[] = [];
  if (n('STARTER') !== teamSize) out.push(`needs exactly ${teamSize} starters`);
  if (n('BENCH') > MAX_BENCH) out.push(`at most ${MAX_BENCH} on the bench`);
  if (n('LIBERO') > 1) out.push('at most 1 libero');
  if (n('LIBERO') > 0 && !liberoEnabled) out.push('libero is not enabled');
  return out;
}

/** clockwise rotation after winning the serve back: 2->1, 1->6, 6->5, 5->4, 4->3, 3->2. Position 1 serves. */
export function rotate<T>(lineup: Record<number, T>): Record<number, T> {
  return { 1: lineup[2], 6: lineup[1], 5: lineup[6], 4: lineup[5], 3: lineup[4], 2: lineup[3] };
}
export const serverAt = <T>(lineup: Record<number, T>): T => lineup[1];
export const isBackRow = (position: number) => (BACK_ROW as readonly number[]).includes(position);

/** a lineup is exactly positions 1..6, each held by a different roster entry */
export function lineupErrors(positions: { position: number; key: string }[]): string[] {
  const out: string[] = [];
  if (positions.length !== 6) out.push('a lineup has exactly 6 positions');
  const ps = positions.map((p) => p.position);
  if (new Set(ps).size !== ps.length || ps.some((p) => p < 1 || p > 6)) out.push('positions must be 1 to 6, each once');
  if (new Set(positions.map((p) => p.key)).size !== positions.length) out.push('a player can hold one position only');
  return out;
}

/** D-166/D-168/D-170: rated only when N <= 6; counts are the players with accounts on each side (guests never rated); each side needs 1, or 2 when N > 2 */
export function vbRateable(teamSize: number, rated: [number, number]): boolean {
  if (teamSize > 6) return false;
  const need = teamSize > 2 ? 2 : 1;
  return rated[0] >= need && rated[1] >= need;
}

import { z } from 'zod';
import { AppError } from './problem';
import { parse } from './validation';

export interface PageParams { limit: number; cursor?: Record<string, any> }

const querySchema = z.object({
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export function encodeCursor(payload: Record<string, any>): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}
export function decodeCursor(c: string): Record<string, any> {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
    if (v && typeof v === 'object') return v;
  } catch { /* fallthrough */ }
  throw new AppError('VALIDATION_FAILED', 'Invalid cursor', 400, [{ field: 'cursor', message: 'invalid cursor' }]);
}

/** Parse ?cursor=&limit= (default 20, max 50). */
export function parsePage(query: Record<string, any>): PageParams {
  const q = parse(querySchema, { cursor: query?.cursor || undefined, limit: query?.limit });
  return { limit: q.limit, cursor: q.cursor ? decodeCursor(q.cursor) : undefined };
}

/** Fetch `limit + 1` rows, then call this: trims to `limit` and builds the next cursor from the last kept row. */
export function buildPage<T>(rows: T[], limit: number, cursorOf: (row: T) => Record<string, any>) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, nextCursor: hasMore ? encodeCursor(cursorOf(items[items.length - 1])) : null };
}

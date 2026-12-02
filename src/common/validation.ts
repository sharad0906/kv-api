import { z } from 'zod';
import { AppError, zodToErrors } from './problem';

export function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new AppError('VALIDATION_FAILED', 'Request validation failed', 400, zodToErrors(r.error));
  return r.data;
}
export const uuidSchema = z.string().uuid();

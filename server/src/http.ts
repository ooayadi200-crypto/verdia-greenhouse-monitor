import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError } from './util.js';

/** Validates untrusted input with a zod schema; failures become a 400 with field-level details. */
export function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data ?? {});
  if (!result.success) {
    throw new HttpError(400, 'validation_error', 'Some fields are invalid',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return result.data;
}

export const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Invalid id');
export const idParam = (req: FastifyRequest, name = 'id'): string => parse(z.object({ [name]: uuid }), req.params)[name] as string;
export const text = (max: number, min = 1) => z.string().trim().min(min).max(max);
export const optText = (max: number) => z.string().trim().max(max).nullish().transform((v) => (v ? v : null));
export const uuidList = z.union([z.string(), z.array(z.string())]).optional()
  .transform((v) => (v === undefined ? [] : (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean)))
  .pipe(z.array(uuid).max(50));

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
export const timezone = z.string().trim().min(1).max(64).refine(isValidTimeZone, 'Unknown time zone');

/** Maps PostgreSQL unique-violation errors to a 409 instead of a 500. */
export function conflictOn(err: unknown, message: string): never {
  if ((err as any)?.code === '23505') throw new HttpError(409, 'conflict', message);
  throw err;
}

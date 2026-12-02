import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser } from '../../common/auth';
import { AppConfig } from '../../common/app-config.service';
import { Clock } from '../../common/clock';
import { AppError } from '../../common/problem';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';
import defaults from '../../../seed/data/config.json';

const DEFAULTS = defaults as Record<string, unknown>;
const skill = z.object({ code: z.string().regex(/^[A-Z0-9_]{2,40}$/), label: z.string().trim().min(1).max(60), sortOrder: z.number().int().min(0).optional(), optional: z.boolean().optional() });
const sportSchema = z.object({
  code: z.string(),
  name: z.string().trim().min(1).max(60),
  nameHi: z.string().max(60).nullable().optional(),
  abbr: z.string().trim().min(1).max(3),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  sortOrder: z.number().int().min(0).optional(),
  enabled: z.boolean().optional(),
  venueTypes: z.array(z.object({ code: z.string().min(1).max(30), label: z.string().min(1).max(60) })).max(20).optional(),
  skills: z.array(skill).min(1).max(30),
  attributes: z.array(z.object({ code: z.string().min(1), label: z.string().min(1), type: z.enum(['ENUM', 'TEXT', 'NUMBER']), options: z.array(z.string()).optional() })).max(20).optional(),
}).passthrough();

/** True when `v` has the same JSON shape as the seeded default (keys and primitive types). */
function sameShape(v: unknown, d: unknown): boolean {
  if (d === null || v === null) return v === d || d === null;
  if (Array.isArray(d)) return Array.isArray(v) && (d.length === 0 || v.every((x) => sameShape(x, d[0])));
  if (typeof d === 'object') {
    if (typeof v !== 'object' || Array.isArray(v)) return false;
    const dk = Object.keys(d as object); const vk = Object.keys(v as object);
    return dk.length === vk.length && dk.every((k) => k in (v as object) && sameShape((v as any)[k], (d as any)[k]));
  }
  return typeof v === typeof d;
}

@Injectable()
export class AdminConfigService {
  constructor(private readonly prisma: PrismaService, private readonly clock: Clock, private readonly cfg: AppConfig) {}

  async listConfig() {
    const rows = await this.prisma.app_config.findMany();
    const byKey = new Map(rows.map((r) => [r.key, r]));
    const keys = [...new Set([...Object.keys(DEFAULTS), ...byKey.keys()])].sort();
    return keys.map((key) => {
      const r = byKey.get(key);
      return { key, value: r ? r.value : DEFAULTS[key], defaultValue: DEFAULTS[key] ?? null, updatedAt: r?.updated_at.toISOString() ?? null, updatedBy: r?.updated_by ?? null };
    });
  }

  async putConfig(actor: AuthUser, key: string, body: unknown) {
    if (!(key in DEFAULTS)) throw new AppError('NOT_FOUND', 'Unknown config key', 404);
    const b = (body ?? {}) as { value?: unknown };
    if (typeof body !== 'object' || body === null || !('value' in b) || b.value === undefined) {
      throw new AppError('VALIDATION_FAILED', 'value is required', 400, [{ field: 'value', message: 'required' }]);
    }
    if (!sameShape(b.value, DEFAULTS[key])) {
      throw new AppError('VALIDATION_FAILED', `value does not match the shape of ${key}`, 422, [{ field: 'value', message: 'wrong type or shape' }]);
    }
    const before = await this.prisma.app_config.findUnique({ where: { key } });
    const value = b.value as any;
    await this.prisma.$transaction([
      this.prisma.app_config.upsert({ where: { key }, update: { value, updated_by: actor.id, updated_at: this.clock.now() }, create: { key, value, updated_by: actor.id, updated_at: this.clock.now() } }),
      this.prisma.audit_log.create({ data: { actor_user_id: actor.id, action: 'CONFIG_UPDATED', entity_type: 'app_config', entity_id: key, before: (before?.value ?? DEFAULTS[key]) as any, after: value } }),
    ]);
    this.cfg.invalidate();
  }

  async putSport(actor: AuthUser, code: string, body: unknown) {
    if (!/^[A-Z][A-Z0-9_]{1,29}$/.test(code)) throw new AppError('VALIDATION_FAILED', 'Invalid sport code', 400, [{ field: 'sportCode', message: 'UPPER_SNAKE_CASE, 2-30 chars' }]);
    const b = parse(sportSchema, body);
    if (b.code !== code) throw new AppError('VALIDATION_FAILED', 'Body code must match the path', 400, [{ field: 'code', message: 'mismatch' }]);
    const skills = b.skills;
    if (new Set(skills.map((s) => s.code)).size !== skills.length) throw new AppError('VALIDATION_FAILED', 'Duplicate skill codes', 422, [{ field: 'skills', message: 'duplicate code' }]);
    const existing = await this.prisma.sports.findUnique({ where: { code } });
    const maxSort = (await this.prisma.sports.aggregate({ _max: { sort_order: true } }))._max.sort_order ?? 0;
    const data = {
      name: b.name, name_hi: b.nameHi ?? null, abbr: b.abbr, color: b.color,
      sort_order: b.sortOrder ?? existing?.sort_order ?? maxSort + 1, enabled: b.enabled ?? existing?.enabled ?? true,
      venue_types: (b.venueTypes ?? existing?.venue_types ?? []) as any, attributes: (b.attributes ?? existing?.attributes ?? []) as any, updated_at: this.clock.now(),
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.sports.upsert({ where: { code }, update: data, create: { code, ...data } });
      for (const [i, k] of skills.entries()) {
        const kd = { label: k.label, sort_order: k.sortOrder ?? i + 1, optional: !!k.optional, active: true };
        await tx.sport_skills.upsert({ where: { sport_code_code: { sport_code: code, code: k.code } }, update: kd, create: { sport_code: code, code: k.code, ...kd } });
      }
      // removed skills are deactivated, never deleted (assessment history references them)
      await tx.sport_skills.updateMany({ where: { sport_code: code, code: { notIn: skills.map((s) => s.code) } }, data: { active: false } });
      await tx.audit_log.create({ data: { actor_user_id: actor.id, action: existing ? 'SPORT_UPDATED' : 'SPORT_CREATED', entity_type: 'sport', entity_id: code, before: existing ? { name: existing.name, enabled: existing.enabled } : undefined, after: { name: b.name, enabled: data.enabled, skills: skills.map((s) => s.code) } } });
    });
    const row = await this.prisma.sports.findUniqueOrThrow({ where: { code }, include: { sport_skills: { where: { active: true }, orderBy: { sort_order: 'asc' } } } });
    return {
      code: row.code, name: row.name, nameHi: row.name_hi, abbr: row.abbr, color: row.color, sortOrder: row.sort_order, enabled: row.enabled,
      venueTypes: row.venue_types, skills: row.sport_skills.map((k) => ({ code: k.code, label: k.label, sortOrder: k.sort_order, optional: k.optional })), attributes: row.attributes,
    };
  }

  async putSportCity(actor: AuthUser, code: string, cityId: string, body: unknown) {
    const b = parse(z.object({ forceEnabled: z.boolean() }), body);
    if (!(await this.prisma.sports.findUnique({ where: { code } }))) throw new AppError('NOT_FOUND', 'Unknown sport', 404);
    if (!(await this.prisma.cities.findUnique({ where: { id: cityId } }))) throw new AppError('NOT_FOUND', 'Unknown city', 404);
    const key = { sport_code_city_id: { sport_code: code, city_id: cityId } };
    const before = await this.prisma.sport_city_overrides.findUnique({ where: key });
    await this.prisma.$transaction([
      this.prisma.sport_city_overrides.upsert({ where: key, update: { force_enabled: b.forceEnabled }, create: { sport_code: code, city_id: cityId, force_enabled: b.forceEnabled } }),
      this.prisma.audit_log.create({ data: { actor_user_id: actor.id, action: 'SPORT_CITY_OVERRIDE', entity_type: 'sport_city', entity_id: `${code}:${cityId}`, before: before ? { forceEnabled: before.force_enabled } : undefined, after: { forceEnabled: b.forceEnabled } } }),
    ]);
  }
}

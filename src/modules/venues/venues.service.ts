import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { STORAGE, Storage } from '../../adapters/storage/storage';
import { AuthUser } from '../../common/auth';
import { Clock } from '../../common/clock';
import { newId } from '../../common/ids';
import { AppError } from '../../common/problem';
import { PrismaService } from '../../common/prisma.service';
import { parse } from '../../common/validation';

const FACILITIES = ['PARKING', 'CHANGING_ROOM', 'DRINKING_WATER', 'FLOODLIGHTS', 'WASHROOM', 'FIRST_AID'] as const;
const base = z.object({
  name: z.string().trim().min(2).max(100),
  address: z.string().trim().min(5).max(300),
  area: z.string().trim().max(80).optional(),
  cityId: z.string().uuid(),
  pincode: z.string().regex(/^[1-9][0-9]{5}$/, 'Invalid pincode').optional(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  sports: z.array(z.object({ sportCode: z.string().min(1), venueType: z.string().min(1) })).min(1).max(10),
  facilities: z.array(z.enum(FACILITIES)).max(6).optional(),
  photoKeys: z.array(z.string().max(300)).max(6).optional(),
  academyId: z.string().uuid().optional(),
});
const createSchema = base;
const patchSchema = base.partial();

@Injectable()
export class VenuesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    @Inject(STORAGE) private readonly storage: Storage,
  ) {}

  private async actorCoach(user: AuthUser) {
    return this.prisma.coaches.findUnique({ where: { user_id: user.id } });
  }

  /** Coach owner, or admin of the venue's academy, or a coach of that academy (venue is shared inside an academy). */
  private async canEdit(user: AuthUser, v: { owner_coach_id: string | null; academy_id: string | null }) {
    const coach = await this.actorCoach(user);
    if (coach && v.owner_coach_id === coach.id) return true;
    if (v.academy_id) {
      if (await this.prisma.academies.findFirst({ where: { id: v.academy_id, admin_user_id: user.id } })) return true;
      if (coach && coach.academy_id === v.academy_id) return true;
    }
    return false;
  }

  private async checkAcademy(user: AuthUser, academyId: string) {
    const coach = await this.actorCoach(user);
    const admin = await this.prisma.academies.findFirst({ where: { id: academyId, admin_user_id: user.id } });
    if (!admin && coach?.academy_id !== academyId) {
      throw new AppError('FORBIDDEN', 'You do not belong to this academy', 403);
    }
  }

  private async validateRefs(b: { cityId?: string; sports?: { sportCode: string; venueType: string }[]; photoKeys?: string[] }, userId: string) {
    const errors: { field: string; message: string }[] = [];
    if (b.cityId && !(await this.prisma.cities.findFirst({ where: { id: b.cityId, is_active: true } }))) errors.push({ field: 'cityId', message: 'unknown city' });
    if (b.sports) {
      const seen = new Set<string>();
      const rows = await this.prisma.sports.findMany({ where: { code: { in: b.sports.map((s) => s.sportCode) }, enabled: true } });
      b.sports.forEach((s, i) => {
        const sp = rows.find((r) => r.code === s.sportCode);
        if (seen.has(s.sportCode)) errors.push({ field: `sports.${i}.sportCode`, message: 'duplicate sport' });
        seen.add(s.sportCode);
        if (!sp) return void errors.push({ field: `sports.${i}.sportCode`, message: `unknown sport ${s.sportCode}` });
        const types = (sp.venue_types as { code: string }[]).map((t) => t.code);
        if (!types.includes(s.venueType)) errors.push({ field: `sports.${i}.venueType`, message: `must be one of ${types.join(', ')}` });
      });
    }
    if (b.photoKeys?.length) {
      const ups = await this.prisma.uploads.findMany({ where: { key: { in: b.photoKeys }, owner_user_id: userId, purpose: 'VENUE_PHOTO' } });
      b.photoKeys.forEach((k, i) => { if (!ups.some((u) => u.key === k)) errors.push({ field: `photoKeys.${i}`, message: 'unknown VENUE_PHOTO upload' }); });
    }
    if (errors.length) throw new AppError('VALIDATION_FAILED', 'Venue validation failed', 422, errors);
  }

  async create(user: AuthUser, body: unknown) {
    const b = parse(createSchema, body);
    const coach = await this.actorCoach(user);
    if (!coach && !b.academyId) throw new AppError('FORBIDDEN', 'Only coaches or academy admins can add venues', 403);
    if (b.academyId) await this.checkAcademy(user, b.academyId);
    await this.validateRefs(b, user.id);
    const id = newId();
    await this.prisma.$transaction([
      this.prisma.venues.create({ data: {
        id, owner_coach_id: coach?.id ?? null, academy_id: b.academyId ?? null, name: b.name, address: b.address, area: b.area,
        city_id: b.cityId, pincode: b.pincode, lat: b.lat, lng: b.lng, facilities: b.facilities ?? [], photo_keys: b.photoKeys ?? [],
        created_at: this.clock.now(),
      } }),
      this.prisma.venue_sports.createMany({ data: b.sports.map((s) => ({ venue_id: id, sport_code: s.sportCode, venue_type: s.venueType })) }),
    ]);
    return this.get(id);
  }

  async update(user: AuthUser, id: string, body: unknown) {
    const b = parse(patchSchema, body);
    const v = await this.prisma.venues.findUnique({ where: { id } });
    if (!v) throw new AppError('NOT_FOUND', 'Venue not found', 404);
    if (!(await this.canEdit(user, v))) throw new AppError('FORBIDDEN', 'You cannot edit this venue', 403);
    if (b.academyId && b.academyId !== v.academy_id) await this.checkAcademy(user, b.academyId);
    await this.validateRefs(b, user.id);
    const ops: any[] = [this.prisma.venues.update({ where: { id }, data: {
      name: b.name, address: b.address, area: b.area, city_id: b.cityId, pincode: b.pincode, lat: b.lat, lng: b.lng,
      facilities: b.facilities, photo_keys: b.photoKeys, academy_id: b.academyId,
    } })];
    if (b.sports) {
      ops.push(this.prisma.venue_sports.deleteMany({ where: { venue_id: id } }));
      ops.push(this.prisma.venue_sports.createMany({ data: b.sports.map((s) => ({ venue_id: id, sport_code: s.sportCode, venue_type: s.venueType })) }));
    }
    await this.prisma.$transaction(ops);
    return this.get(id);
  }

  /** Venue details are public information for any signed-in user (cards, maps, directions). */
  async get(id: string) {
    const v = await this.prisma.venues.findUnique({ where: { id }, include: { venue_sports: true } });
    if (!v) throw new AppError('NOT_FOUND', 'Venue not found', 404);
    return this.dto(v);
  }

  /** GET /coach/venues: venues the coach owns plus shared academy venues. */
  async listForCoach(user: AuthUser) {
    const coach = await this.actorCoach(user);
    if (!coach) throw new AppError('FORBIDDEN', 'No coach profile', 403);
    const rows = await this.prisma.venues.findMany({
      where: { OR: [{ owner_coach_id: coach.id }, ...(coach.academy_id ? [{ academy_id: coach.academy_id }] : [])] },
      include: { venue_sports: true }, orderBy: { created_at: 'asc' },
    });
    return Promise.all(rows.map((v) => this.dto(v)));
  }

  async listForAcademy(academyId: string) {
    const rows = await this.prisma.venues.findMany({ where: { academy_id: academyId }, include: { venue_sports: true }, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] });
    return Promise.all(rows.map((v) => this.dto(v)));
  }

  private async dto(v: any) {
    return {
      id: v.id, name: v.name, address: v.address, ...(v.area ? { area: v.area } : {}), cityId: v.city_id,
      ...(v.pincode ? { pincode: v.pincode } : {}), lat: Number(v.lat), lng: Number(v.lng),
      sports: v.venue_sports.map((s: any) => ({ sportCode: s.sport_code, venueType: s.venue_type })),
      facilities: v.facilities, photoKeys: v.photo_keys,
      ...(v.academy_id ? { academyId: v.academy_id } : {}),
      photoUrls: await Promise.all(v.photo_keys.map((k: string) => this.storage.presignGet(k))),
    };
  }
}

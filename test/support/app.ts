import { istDateOf } from '../../src/domain/time';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { Clock } from '../../src/common/clock';
import { PrismaService } from '../../src/common/prisma.service';
import { RedisService } from '../../src/common/redis.service';
import { configureApp } from '../../src/setup';

export interface TestCtx { app: INestApplication; prisma: PrismaService; redis: RedisService; clock: Clock; http: () => ReturnType<typeof request> }

export async function createTestApp(): Promise<TestCtx> {
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = mod.createNestApplication({ rawBody: true });
  configureApp(app);
  await app.init();
  const redis = app.get(RedisService);
  return { app, prisma: app.get(PrismaService), redis, clock: app.get(Clock), http: () => request(app.getHttpServer()) };
}

const used = new Set<string>();
/** Unique valid Indian mobile per call; random so parallel jest workers never collide. */
export function testPhone(): string {
  for (;;) {
    const p = `${6 + Math.floor(Math.random() * 4)}${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
    if (!used.has(p) && !p.startsWith('9000000')) { used.add(p); return p; }
  }
}

export async function login(ctx: TestCtx, phone = testPhone()) {
  await ctx.http().post('/v1/auth/otp').send({ phone }).expect(202);
  const res = await ctx.http().post('/v1/auth/verify').send({ phone, otp: '123456', deviceId: 'dev-test' }).expect(200);
  return { phone, ...res.body, auth: { Authorization: `Bearer ${res.body.accessToken}` } } as {
    phone: string; accessToken: string; refreshToken: string; isNewUser: boolean; auth: { Authorization: string };
  };
}

export async function makeAdmin(ctx: TestCtx) {
  const s = await login(ctx);
  const u = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${s.phone}` } });
  await ctx.prisma.user_roles.create({ data: { user_id: u.id, role: 'PLATFORM_ADMIN' } });
  return { ...s, userId: u.id };
}

export const BIO = 'Former state-level volleyball player with ten years of coaching experience across school and club teams in Kochi.';

export async function makeCoach(ctx: TestCtx, name = 'Ravi Kumar') {
  const s = await login(ctx);
  const res = await ctx.http().post('/v1/coach/profile').set(s.auth).send({ displayName: name }).expect(201);
  const user = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${s.phone}` } });
  return { ...s, coachId: res.body.id as string, userId: user.id };
}

export async function upload(ctx: TestCtx, auth: { Authorization: string }, purpose: string, contentType = 'image/png') {
  const r = await ctx.http().post('/v1/uploads').set(auth).send({ purpose, contentType, sizeBytes: 1000 }).expect(201);
  return r.body.key as string;
}

export async function firstCity(ctx: TestCtx) {
  return (await ctx.http().get('/v1/cities')).body[0] as { id: string };
}

export const sportBody = { yearsCoaching: 10, playingLevel: 'STATE', specialisations: ['Setter'], minAge: 10, maxAge: 40 };

/** Coach with VOLLEYBALL on the profile and one venue (INDOOR). */
export async function makeVenueCoach(ctx: TestCtx, name = 'Ravi Kumar', geo: { lat: number; lng: number; area?: string } = { lat: 9.97, lng: 76.28 }) {
  const c = await makeCoach(ctx, name);
  const city = await firstCity(ctx);
  await ctx.http().put('/v1/coach/sports/VOLLEYBALL').set(c.auth).send(sportBody).expect(200);
  const v = await ctx.http().post('/v1/venues').set(c.auth).send({
    name: 'Court One', address: '12 Marine Drive', area: geo.area, cityId: city.id, lat: geo.lat, lng: geo.lng, sports: [{ sportCode: 'VOLLEYBALL', venueType: 'INDOOR' }],
  }).expect(201);
  return { ...c, venueId: v.body.id as string, cityId: city.id };
}

export function batchBody(venueId: string, extra: any = {}) {
  const start = istDateOf(new Date(Date.now() + 86_400_000)); // IST date: UTC date is a day behind between 00:00 and 05:30 IST
  return {
    sportCode: 'VOLLEYBALL', venueId, title: 'Evening Advanced', level: 'ADVANCED', minAge: 18, maxAge: 40, gender: 'OPEN',
    schedule: [{ weekday: 1, startTime: '18:00', durationMin: 90 }, { weekday: 3, startTime: '18:00', durationMin: 90 }],
    capacity: 12, feeType: 'MONTHLY', feePaise: 250000, trialAllowed: true, startDate: start, status: 'ACTIVE', ...extra,
  };
}

/** Parent account with KYC passed and the PARENT role. */
export async function makeParent(ctx: TestCtx) {
  const s = await login(ctx);
  const user = await ctx.prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${s.phone}` } });
  await ctx.http().post('/v1/me/roles').set(s.auth).send({ role: 'PARENT' }).expect(201);
  await ctx.prisma.users.update({ where: { id: user.id }, data: { kyc_status: 'PASSED' } });
  return { ...s, userId: user.id };
}

export function childBody(extra: any = {}) {
  const year = new Date().getUTCFullYear() - 12;
  return { firstName: 'Ananya', lastName: 'Sharma', dob: `${year}-06-15`, gender: 'FEMALE', ...extra };
}

/** Child with DATA_PROCESSING consent granted. */
export async function makeChild(ctx: TestCtx, parent: { auth: { Authorization: string } }, extra: any = {}) {
  const c = await ctx.http().post('/v1/players').set(parent.auth).send(childBody(extra)).expect(201);
  await ctx.http().post(`/v1/players/${c.body.id}/consents`).set(parent.auth).send({ textVersion: '2026-12-01', consents: [{ type: 'DATA_PROCESSING', granted: true }] }).expect(201);
  return c.body as { id: string };
}

export async function verifyCoach(ctx: TestCtx, coachId: string, sportCode = 'VOLLEYBALL') {
  await ctx.prisma.coach_sports.update({ where: { coach_id_sport_code: { coach_id: coachId, sport_code: sportCode } }, data: { status: 'VERIFIED', verified_at: new Date() } });
  await ctx.prisma.coaches.update({ where: { id: coachId }, data: { first_verified_at: new Date() } });
}

/** IST wall time `daysAhead` days from now (default 2) as ISO instant. */
export function istInstant(hhmm: string, daysAhead = 2): string {
  const d = new Date(Date.now() + daysAhead * 86_400_000 + 330 * 60_000).toISOString().slice(0, 10);
  return new Date(new Date(`${d}T${hhmm}:00Z`).getTime() - 330 * 60_000).toISOString();
}

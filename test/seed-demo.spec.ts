import { execSync } from 'child_process';
import { Client } from 'pg';
import { PrismaClient } from '@prisma/client';
import { adminDatabaseUrl } from './support/env';
import { DEMO_LOGINS, seedDemo } from '../seed/lib/demo';

/** Runs the whole demo seed against its own throw-away database so the shared test DB stays clean. */
describe('seed:demo (PRD section 16, BE-29)', () => {
  const DB = 'khelveer_demo_test';
  const url = (() => { const u = new URL(adminDatabaseUrl()); u.pathname = `/${DB}`; return u.toString(); })();
  let prisma: PrismaClient; let result: any;
  jest.setTimeout(240_000);

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminDatabaseUrl() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url }, cwd: process.cwd() });
    prisma = new PrismaClient({ datasourceUrl: url });
    result = await seedDemo(prisma);
  });
  afterAll(async () => {
    await prisma.$disconnect();
    const admin = new Client({ connectionString: adminDatabaseUrl() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  it('keeps every enrolment in the enrolled player\'s own city', async () => {
    const es = await prisma.enrolments.findMany({ include: { players: true, batches: { include: { venues: true } } } });
    expect(es.filter((e) => e.batches.venues.city_id !== e.players.city_id)).toHaveLength(0);
  });

  it('creates the PRD volumes', async () => {
    expect(result.skipped).toBe(false);
    expect(await prisma.cities.count()).toBe(3);
    expect(await prisma.sports.count({ where: { enabled: true } })).toBe(10);
    const freshCoach = { OR: [{ users: { phone_e164: '+919000000005' } }, { academies: { name: 'Kochi Smash Academy' } }] };
    expect(await prisma.coaches.count({ where: { NOT: freshCoach } })).toBe(60);
    for (const s of await prisma.sports.findMany()) expect(await prisma.coach_sports.count({ where: { sport_code: s.code, coaches: { NOT: freshCoach } } })).toBe(6);
    expect(await prisma.coach_sports.count({ where: { status: 'VERIFIED' } })).toBeGreaterThan(40);
    expect(await prisma.coach_sports.count({ where: { status: { not: 'VERIFIED' }, coaches: { NOT: freshCoach } } })).toBeGreaterThan(0);
    expect(await prisma.coaches.count({ where: { academy_id: { not: null }, academies: { name: { not: 'Kochi Smash Academy' } } } })).toBe(4);
    expect(await prisma.batches.count({ where: { coaches: { NOT: { academies: { name: 'Kochi Smash Academy' } } } } })).toBe(80);
    const freshPlayer = { users: { phone_e164: { notIn: ['+919000000004', ...[121, 122, 123, 124, 125, 126].map((n) => `+919000000${n}`)] } } };
    expect(await prisma.players.count({ where: freshPlayer })).toBe(300);
    expect(await prisma.players.count({ where: { is_self: false } })).toBe(40);
    expect(await prisma.venues.count({ where: { academies: { name: 'Kochi Smash Academy' } } })).toBe(2);
    expect(await prisma.venues.count()).toBeGreaterThanOrEqual(25);
    const kids = await prisma.players.groupBy({ by: ['owner_user_id'], where: { is_self: false }, _count: true });
    expect(Math.max(...kids.map((k) => k._count))).toBeLessThanOrEqual(6); // BR-40 limit holds in the demo data too
    expect(await prisma.sport_city_overrides.count({ where: { force_enabled: true } })).toBe(30); // every sport live in every city (BR-01)
  });

  it('has history: sessions, attendance, payments with invoices, reviews, assessments, scores', async () => {
    const past = await prisma.sessions.count({ where: { status: 'COMPLETED' } });
    expect(past).toBeGreaterThan(500);
    expect(await prisma.sessions.count({ where: { status: 'SCHEDULED', starts_at: { gt: new Date() } } })).toBeGreaterThan(100);
    expect(await prisma.attendance.count({ where: { status: 'PRESENT' } })).toBeGreaterThan(1000);
    expect(await prisma.attendance.count({ where: { status: { in: ['ABSENT', 'EXCUSED'] } } })).toBeGreaterThan(50);
    const pay = await prisma.payments.count({ where: { status: 'CAPTURED', coaches: { NOT: { academies: { name: 'Kochi Smash Academy' } } } } });
    expect(pay).toBeGreaterThan(200);
    expect(await prisma.invoices.count()).toBe(pay);
    expect(await prisma.payments.count({ where: { status: 'CAPTURED', coaches: { academies: { name: 'Kochi Smash Academy' } } } })).toBe(12);
    expect(await prisma.reviews.count()).toBeGreaterThan(50);
    expect(await prisma.assessments.count()).toBeGreaterThan(100);
    expect(await prisma.coach_scores.count()).toBeGreaterThan(40);
    expect(await prisma.player_ratings.count()).toBeGreaterThan(50);
    const rating = await prisma.player_ratings.findMany({ select: { rating: true } });
    expect(rating.every((r) => r.rating != null && r.rating > 300 && r.rating < 1800)).toBe(true);
    const scores = await prisma.coach_scores.findMany();
    expect(Math.max(...scores.map((s) => s.score))).toBeGreaterThan(Math.min(...scores.map((s) => s.score))); // realistic spread
    expect(await prisma.enrolments.count({ where: { status: 'WAITLISTED' } })).toBeGreaterThan(0);
    expect(await prisma.enrolments.count({ where: { status: 'RENEWAL_DUE' } })).toBeGreaterThan(0);
    // seats never exceed capacity
    const over = await prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*)::bigint AS n FROM batches b WHERE b.capacity < (SELECT COUNT(*) FROM enrolments e WHERE e.batch_id = b.id AND e.status IN ('ACTIVE','RENEWAL_DUE','PENDING_PAYMENT','OFFERED'))`;
    expect(Number(over[0].n)).toBe(0);
  });

  it('demo logins and mock names are in place', async () => {
    for (const p of Object.values(DEMO_LOGINS)) expect(await prisma.users.findUnique({ where: { phone_e164: `+91${p}` } })).toBeTruthy();
    const ravi = await prisma.coaches.findFirstOrThrow({ where: { users: { phone_e164: `+91${DEMO_LOGINS.coach}` } }, include: { coach_sports: true, batches: true } });
    expect(ravi.display_name).toBe('Ravi Kumar');
    expect(ravi.coach_sports.map((c) => [c.sport_code, c.status])).toEqual([['VOLLEYBALL', 'VERIFIED']]);
    expect(ravi.batches.map((b) => b.title).sort()).toEqual(['Evening Advanced', 'Weekend Juniors']);
    const parent = await prisma.users.findUniqueOrThrow({ where: { phone_e164: `+91${DEMO_LOGINS.parent}` }, include: { players: true } });
    expect(parent.players.map((p) => p.first_name).sort()).toEqual(['Ananya', 'Kabir']);
    for (const n of ['Sneha', 'Arjun', 'Thomas']) expect(await prisma.players.count({ where: { first_name: n } })).toBeGreaterThan(0);
    expect(await prisma.coaches.count({ where: { display_name: 'Prakash K' } })).toBe(1);
    // the demo coach's evening batch is full with a waitlist, and the student is enrolled
    const eve = ravi.batches.find((b) => b.title === 'Evening Advanced')!;
    expect(await prisma.enrolments.count({ where: { batch_id: eve.id, status: 'ACTIVE' } })).toBe(12);
    expect(await prisma.enrolments.count({ where: { batch_id: eve.id, status: 'WAITLISTED' } })).toBe(3);
    expect(await prisma.user_roles.count({ where: { role: 'PLATFORM_ADMIN' } })).toBe(1);
  });

  it('is safe to run twice', async () => {
    const before = await prisma.users.count();
    const again = await seedDemo(prisma);
    expect(again.skipped).toBe(true);
    expect(await prisma.users.count()).toBe(before);
  });
});

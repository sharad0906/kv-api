import { execSync } from 'child_process';
import { Client } from 'pg';
import { PrismaClient } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { adminDatabaseUrl } from './support/env';
import { seedDemo } from '../seed/lib/demo';
import { SettleService } from '../src/modules/matches/settle.service';
import { ensureAwaitingConfirm, seedPhase2, seedSessionDemo } from '../seed/lib/phase2';

/** Whole Phase 2 demo seed against its own throw-away database (after seed:demo). */
describe('seed:phase2 (P2-D)', () => {
  const DB = 'khelveer_phase2_test';
  const url = (() => { const u = new URL(adminDatabaseUrl()); u.pathname = `/${DB}`; return u.toString(); })();
  let session: any; let app: any; let prisma: PrismaClient; let first: any; const saved = process.env.DATABASE_URL;
  jest.setTimeout(420_000);

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminDatabaseUrl() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url }, cwd: process.cwd() });
    prisma = new PrismaClient({ datasourceUrl: url });
    await seedDemo(prisma);
    process.env.DATABASE_URL = url;
    const { AppModule } = await import('../src/app.module');
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication(); await app.init();
    first = await seedPhase2(app);
    session = await seedSessionDemo(app);
  });
  afterAll(async () => {
    await app?.close(); await prisma.$disconnect(); process.env.DATABASE_URL = saved;
    const admin = new Client({ connectionString: adminDatabaseUrl() });
    await admin.connect(); await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end();
  });

  it('seeds the demo play session once', async () => {
    expect(session.skipped).toBe(false);
    const s = await prisma.play_sessions.findUniqueOrThrow({ where: { id: session.sessionId } });
    expect(s).toMatchObject({ visibility: 'PUBLIC', status: 'OPEN' });
    expect(await prisma.session_members.count({ where: { session_id: s.id, status: 'ACCEPTED' } })).toBe(6); // Arjun, Rohit, Divya, Kiran + Meera and Anjali, who joined by accepting their match
    expect((await prisma.matches.findMany({ where: { session_id: s.id }, orderBy: { queue_pos: 'asc' } })).map((m) => [m.queue_pos, m.status])).toEqual([[1, 'SCHEDULED'], [2, 'SCHEDULED']]);
    expect(await prisma.follows.count({ where: { target_id: s.id, target_type: 'SESSION' } })).toBe(1);
    expect((await seedSessionDemo(app)).skipped).toBe(true);
  });

  it('builds the scenarios, gives Sneha a rating, and is idempotent', async () => {
    expect(first.skipped).toBe(false);
    const status = async (id: string) => (await prisma.matches.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(first.live)).toBe('LIVE'); expect(await status(first.awaiting)).toBe('SUBMITTED'); expect(await status(first.disputed)).toBe('DISPUTED');
    expect(await prisma.commentary_lines.count({ where: { match_id: first.live } })).toBeGreaterThan(20);
    const sneha = await prisma.players.findFirstOrThrow({ where: { is_self: true, users: { phone_e164: '+919000000001' } } });
    const c = await prisma.player_career_stats.findUniqueOrThrow({ where: { player_id_sport_code: { player_id: sneha.id, sport_code: 'BADMINTON' } } });
    expect(c.rated_matches).toBeGreaterThanOrEqual(7);
    const awaitingSides = await prisma.match_side_players.findMany({ where: { match_id: first.awaiting } });
    expect(awaitingSides.some((s) => s.player_id === sneha.id)).toBe(true);
    expect((await prisma.competitions.findUniqueOrThrow({ where: { id: first.openTournament } })).status).toBe('ENTRIES_OPEN');
    expect(await prisma.competition_entries.count({ where: { competition_id: first.openTournament, status: 'CONFIRMED' } })).toBe(5);
    expect(await prisma.competition_entries.count({ where: { competition_id: first.openTournament, status: 'PENDING_PARTNER' } })).toBe(1);
    const ko = await prisma.matches.findMany({ where: { competition_id: first.knockout }, orderBy: { position: 'asc' }, include: { fixtures_rounds: true } });
    expect(ko.map((m) => m.status).sort()).toEqual(['CONFIRMED', 'SCHEDULED', 'SCHEDULED']);
    expect(await prisma.user_roles.count({ where: { role: 'SELECTOR', users: { phone_e164: '+919000000007' } } })).toBe(1);
    expect(await prisma.contact_requests.count({ where: { player_id: sneha.id, status: 'PENDING' } })).toBe(1);
    const su = await prisma.users.findUniqueOrThrow({ where: { phone_e164: '+919000000007' } });
    await prisma.user_roles.create({ data: { user_id: su.id, role: 'ACADEMY_ADMIN' } }); // e.g. picked by mistake in the app
    const before = await prisma.matches.count();
    expect((await seedPhase2(app)).skipped).toBe(true);
    expect(await prisma.matches.count()).toBe(before);
    expect((await prisma.user_roles.findMany({ where: { user_id: su.id } })).map((r) => r.role)).toEqual(['SELECTOR']); // reseed repairs the demo selector
  });

  it('cleaner support: rebuildRatings reproduces the ratings; the confirm card is restored after a journey confirms it', async () => {
    const before = await prisma.player_career_stats.findMany({ orderBy: [{ player_id: 'asc' }, { sport_code: 'asc' }] });
    await app.get(SettleService).rebuildRatings();
    const after = await prisma.player_career_stats.findMany({ orderBy: [{ player_id: 'asc' }, { sport_code: 'asc' }] });
    expect(after.map((c) => [c.player_id, c.matches, c.rated_matches, Math.round(c.rating)])).toEqual(before.map((c) => [c.player_id, c.matches, c.rated_matches, Math.round(c.rating)]));
    expect((await ensureAwaitingConfirm(app)).skipped).toBe(true);
    await prisma.matches.updateMany({ where: { status: 'SUBMITTED' }, data: { status: 'CONFIRMED' } });
    const r: any = await ensureAwaitingConfirm(app);
    expect(r.skipped).toBe(false);
    expect((await prisma.matches.findUniqueOrThrow({ where: { id: r.matchId } })).status).toBe('SUBMITTED');
  });
});

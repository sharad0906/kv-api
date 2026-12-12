import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/common/prisma.service';
import { ensureAwaitingConfirm } from './lib/phase2';
import { SettleService } from '../src/modules/matches/settle.service';

/**
 * Removes end-to-end test residue from the dev DB: matches, sessions, tournaments, follows and rating effects made by
 * test users (created after the phase 2 seed, not a seed phone) or with test names ("J3 Cup 123"), plus anything created
 * after the seed finished. Then replays ratings and clears leaderboard snapshots. `--dry` only prints the counts.
 * Test phone range for journeys: 97xxxxxxxx (9700000000-9799999999), see coordination/THREAD.md.
 */
const SEED_PHONE = /^\+91(90000000\d\d|9400000\d{3})$/;
const TEST_NAME = /^J\d+ /;

async function main() {
  const dry = process.argv.includes('--dry');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  try {
    const seedStart = (await prisma.users.findUnique({ where: { phone_e164: '+919400000101' } }))?.created_at;
    if (!seedStart) throw new Error('Run seed:phase2 first: there is no baseline to clean back to');
    const seedUsers = await prisma.users.findMany({ where: { OR: [{ phone_e164: { startsWith: '+9190000000' } }, { phone_e164: { startsWith: '+919400000' } }] }, select: { id: true } });
    const keep = new Set(seedUsers.map((u) => u.id));
    const testUsers = (await prisma.users.findMany({ where: { created_at: { gt: seedStart } }, select: { id: true, phone_e164: true } })).filter((u) => !keep.has(u.id) && !SEED_PHONE.test(u.phone_e164)).map((u) => u.id);
    const ravi = await prisma.users.findUnique({ where: { phone_e164: '+919000000010' } });
    const lastSeedMatch = ravi ? await prisma.matches.findFirst({ where: { created_by_user_id: ravi.id }, orderBy: { created_at: 'desc' } }) : null;
    const baseline = lastSeedMatch?.created_at ?? seedStart;
    const T = new Set(testUsers);

    const sessions = (await prisma.play_sessions.findMany()).filter((s) => TEST_NAME.test(s.name) || T.has(s.creator_id) || s.created_at > baseline).map((s) => s.id);
    const comps = (await prisma.competitions.findMany()).filter((c) => TEST_NAME.test(c.name) || T.has(c.organiser_user_id) || c.created_at > baseline).map((c) => c.id);
    const SS = new Set(sessions); const CC = new Set(comps);
    const all = await prisma.matches.findMany({ include: { match_side_players: { include: { players: { select: { owner_user_id: true } } } } } });
    const matches = all.filter((m) => m.created_at > baseline || T.has(m.created_by_user_id) || (m.scorer_user_id && T.has(m.scorer_user_id)) || (m.pending_scorer_user_id && T.has(m.pending_scorer_user_id))
      || m.match_side_players.some((x) => x.players && T.has(x.players.owner_user_id)) || (m.session_id && SS.has(m.session_id)) || (m.competition_id && CC.has(m.competition_id))).map((m) => m.id);
    const follows = (await prisma.follows.findMany()).filter((f) => T.has(f.user_id) || f.created_at > baseline || (f.target_type === 'USER' && T.has(f.target_id)) || (f.target_type === 'SESSION' && SS.has(f.target_id)) || (f.target_type === 'TOURNAMENT' && CC.has(f.target_id))).map((f) => f.id);
    console.log(`baseline ${baseline.toISOString()}; test users ${testUsers.length}; delete: ${matches.length} matches, ${sessions.length} sessions, ${comps.length} tournaments, ${follows.length} follows`);
    if (dry) return;

    // generic delete: remove dependent rows first, following foreign keys (single-column keys)
    const del = async (table: string, ids: string[], seen: string[] = []): Promise<void> => {
      if (!ids.length) return;
      const fks = await prisma.$queryRawUnsafe<{ child: string; col: string }[]>(
        `SELECT c.conrelid::regclass::text AS child, a.attname AS col FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
         WHERE c.contype = 'f' AND c.confrelid = $1::regclass AND array_length(c.conkey, 1) = 1`, table);
      for (const { child, col } of fks) {
        if (child === table) { await prisma.$executeRawUnsafe(`UPDATE ${child} SET ${col} = NULL WHERE ${col} = ANY($1::uuid[])`, ids); continue; }
        if (seen.includes(child)) continue;
        const hasId = (await prisma.$queryRawUnsafe<any[]>(`SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = 'id' AND table_schema = 'public'`, child.replace(/"/g, ''))).length > 0;
        if (hasId) {
          const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM ${child} WHERE ${col} = ANY($1::uuid[])`, ids);
          await del(child, rows.map((r) => r.id), [...seen, table]);
        } else await prisma.$executeRawUnsafe(`DELETE FROM ${child} WHERE ${col} = ANY($1::uuid[])`, ids);
      }
      await prisma.$executeRawUnsafe(`DELETE FROM ${table} WHERE id = ANY($1::uuid[])`, ids);
    };
    await del('follows', follows);
    await del('matches', matches);
    await del('play_sessions', sessions);
    await del('competitions', comps);
    const players = await app.get(SettleService).rebuildRatings();
    await ensureAwaitingConfirm(app, (m) => console.log(m));
    console.log(`ratings replayed from the remaining confirmed matches (${players} career rows); leaderboard snapshots cleared`);
  } finally { await app.close(); }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

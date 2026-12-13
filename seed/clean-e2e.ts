import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/common/prisma.service';
import { ensureAwaitingConfirm } from './lib/phase2';
import { SettleService } from '../src/modules/matches/settle.service';

/**
 * Removes end-to-end journey data from the dev DB: matches, sessions, tournaments (with their team entries), saved teams and follows that belong to the journey
 * test users, i.e. accounts with a 97xxxxxxxx phone (the FE fresh() users). Nothing else is touched: demo logins, seed data and
 * anything made by hand (e.g. sessions on 9000000001) survive. Then it replays ratings and clears leaderboard snapshots.
 * `--session="Name"` adds one exact-named session (and its matches). `--dry` lists exactly what would be deleted and changes nothing.
 */
async function main() {
  const dry = process.argv.includes('--dry');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  try {
    const T = new Set((await prisma.users.findMany({ where: { phone_e164: { startsWith: '+9197' } }, select: { id: true } })).map((u) => u.id));
    const only = process.argv.find((a) => a.startsWith('--session='))?.slice('--session='.length); // also delete this one named session (exact name) and its matches
    const sessionRows = (await prisma.play_sessions.findMany()).filter((s) => T.has(s.creator_id) || (only !== undefined && s.name === only));
    const compRows = (await prisma.competitions.findMany()).filter((c) => T.has(c.organiser_user_id));
    const sessions = sessionRows.map((s) => s.id); const comps = compRows.map((c) => c.id);
    const SS = new Set(sessions); const CC = new Set(comps);
    const all = await prisma.matches.findMany({ include: { match_side_players: { include: { players: { select: { owner_user_id: true } } } } } });
    const matchRows = all.filter((m) => T.has(m.created_by_user_id) || (m.scorer_user_id && T.has(m.scorer_user_id)) || (m.pending_scorer_user_id && T.has(m.pending_scorer_user_id))
      || m.match_side_players.some((x) => x.players && T.has(x.players.owner_user_id)) || (m.session_id && SS.has(m.session_id)) || (m.competition_id && CC.has(m.competition_id)));
    const matches = matchRows.map((m) => m.id);
    const followRows = (await prisma.follows.findMany()).filter((f) => T.has(f.user_id) || (f.target_type === 'USER' && T.has(f.target_id)) || (f.target_type === 'SESSION' && SS.has(f.target_id)) || (f.target_type === 'TOURNAMENT' && CC.has(f.target_id)));
    const follows = followRows.map((f) => f.id);
    const teamRows = (await prisma.teams.findMany()).filter((t) => T.has(t.owner_user_id)); // saved volleyball teams (members go with them)
    const teams = teamRows.map((t) => t.id);
    console.log(`journey test users (97xxxxxxxx): ${T.size}; ${dry ? 'would delete' : 'deleting'}: ${matches.length} matches, ${sessions.length} sessions, ${comps.length} tournaments, ${teams.length} saved teams, ${follows.length} follows`);
    if (dry) {
      for (const s of sessionRows) console.log(`  session "${s.name}" ${s.id}`);
      for (const c of compRows) console.log(`  tournament "${c.name}" ${c.id}`);
      for (const t of teamRows) console.log(`  team "${t.name}" ${t.id}`);
      for (const m of matchRows) console.log(`  match ${m.id} ${m.status} ${m.kind}${m.session_id ? ' (session)' : ''}${m.competition_id ? ' (tournament)' : ''}`);
      const keep = await prisma.play_sessions.findMany({ where: { id: { notIn: sessions } }, select: { name: true } });
      console.log(`  kept sessions: ${keep.map((s) => s.name).join(', ') || '-'}`);
      return;
    }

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
    // a journey team may sit on a match or entry that survives: detach it first, then drop the team and its members
    for (const tbl of ['match_sides', 'competition_entries']) await prisma.$executeRawUnsafe(`UPDATE ${tbl} SET team_id = NULL WHERE team_id = ANY($1::uuid[])`, teams);
    await del('teams', teams);
    const players = await app.get(SettleService).rebuildRatings();
    await ensureAwaitingConfirm(app, (m) => console.log(m));
    console.log(`ratings replayed from the remaining confirmed matches (${players} career rows); leaderboard snapshots cleared`);
  } finally { await app.close(); }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

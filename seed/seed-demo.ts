import 'reflect-metadata';
import { PrismaClient } from '@prisma/client';
import { DEMO_LOGINS, seedDemo } from './lib/demo';
import { Clock } from '../src/common/clock';
import { LeaderboardsService } from '../src/modules/scores/leaderboards.service';

async function main() {
  const prisma = new PrismaClient();
  try {
    const r = await seedDemo(prisma, (m) => console.log(m));
    // players show every sport they are enrolled or booked in (idempotent backfill)
    const added = await prisma.$executeRaw`INSERT INTO player_sports (player_id, sport_code) SELECT DISTINCT e.player_id, b.sport_code FROM enrolments e JOIN batches b ON b.id = e.batch_id WHERE e.status <> 'CANCELLED' UNION SELECT player_id, sport_code FROM bookings ON CONFLICT DO NOTHING`;
    console.log(`player sports backfilled: ${added}`);
    // fresh leaderboard snapshots so rank boards match the demo cities (snapshotAll never touches storage)
    const snaps = await new LeaderboardsService(prisma as any, new Clock(), null as any).snapshotAll();
    console.log(`leaderboard snapshots: ${snaps}`);
    console.log(JSON.stringify(r));
    console.log(`demo logins (OTP 123456 in mock mode): student ${DEMO_LOGINS.student}, parent ${DEMO_LOGINS.parent} (2 children), coach ${DEMO_LOGINS.coach} (Ravi Kumar, volleyball), admin ${DEMO_LOGINS.admin}`);
  } finally {
    await prisma.$disconnect();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });

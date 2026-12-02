import 'reflect-metadata';
import { PrismaClient } from '@prisma/client';
import { seedReference } from './lib/ref';

async function main() {
  const prisma = new PrismaClient();
  try {
    await seedReference(prisma);
    const [s, k, b, c, cfg] = await Promise.all([
      prisma.sports.count(), prisma.sport_skills.count(), prisma.badges.count(), prisma.cities.count(), prisma.app_config.count(),
    ]);
    console.log(`seed:ref done: ${s} sports, ${k} skills, ${b} badges, ${c} cities, ${cfg} config keys`);
  } finally {
    await prisma.$disconnect();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });

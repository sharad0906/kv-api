import 'reflect-metadata';
import { PrismaClient } from '@prisma/client';
import { ADMIN_PHONE, seedAdmin } from './lib/admin';

async function main() {
  const prisma = new PrismaClient();
  try {
    const id = await seedAdmin(prisma);
    console.log(`seed:admin done: PLATFORM_ADMIN ${ADMIN_PHONE} (user ${id}); OTP 123456 in mock mode`);
  } finally {
    await prisma.$disconnect();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });

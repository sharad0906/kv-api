import 'reflect-metadata';
import { PrismaClient } from '@prisma/client';
import { DEMO_LOGINS, seedDemo } from './lib/demo';

async function main() {
  const prisma = new PrismaClient();
  try {
    const r = await seedDemo(prisma, (m) => console.log(m));
    console.log(JSON.stringify(r));
    console.log(`demo logins (OTP 123456 in mock mode): student ${DEMO_LOGINS.student}, parent ${DEMO_LOGINS.parent} (2 children), coach ${DEMO_LOGINS.coach} (Ravi Kumar, volleyball), admin ${DEMO_LOGINS.admin}`);
  } finally {
    await prisma.$disconnect();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });

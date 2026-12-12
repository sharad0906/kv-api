import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { PHASE2_LOGINS, ensureAwaitingConfirm, seedPersonaDemo, seedPhase2, seedSessionDemo } from './lib/phase2';

/** Phase 2 demo data. Run `seed:demo` first. Idempotent: skips when already seeded. */
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  try {
    const r = await seedPhase2(app, (m) => console.log(m));
    console.log(JSON.stringify(r));
    console.log(JSON.stringify(await seedSessionDemo(app, (m) => console.log(m))));
    console.log(JSON.stringify(await seedPersonaDemo(app, (m) => console.log(m))));
    console.log(JSON.stringify(await ensureAwaitingConfirm(app, (m) => console.log(m))));
    console.log(`phase 2 logins (OTP 123456): Sneha ${PHASE2_LOGINS.student} (badminton rating, confirm card), coach/organiser ${PHASE2_LOGINS.coach}, admin ${PHASE2_LOGINS.admin} (dispute queue), selector ${PHASE2_LOGINS.selector}, scorer ${PHASE2_LOGINS.scorer}, student-only 9000000004, player-only 9000000010`);
  } finally { await app.close(); }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

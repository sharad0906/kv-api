import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { seedVolleyball } from './lib/volleyball';

/** Volleyball demo data (D-187). Run `seed:demo` (and `seed:phase2` for the scorer) first. Idempotent: skips when already seeded. */
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  try {
    console.log(JSON.stringify(await seedVolleyball(app, (m) => console.log(m))));
    console.log('volleyball logins (OTP 123456): player Sneha 9000000001 (Kochi Kings: Profile > Playing > Volleyball, Rankings, Home), organiser 9000000003 (Kochi Volleyball League, Kerala Volleyball Open), scorer 9000000008 (the LIVE match on Live now)');
  } finally { await app.close(); }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

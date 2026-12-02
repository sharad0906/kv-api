import { execSync } from 'child_process';
import { Client } from 'pg';
import './env';
import { adminDatabaseUrl, TEST_DB } from './env';

export default async function globalSetup() {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  await admin.connect();
  const r = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [TEST_DB]);
  if (!r.rowCount) await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  execSync('npx prisma migrate deploy', { stdio: 'pipe', env: process.env, cwd: process.cwd() });
  const { PrismaClient } = await import('@prisma/client');
  const { seedReference } = await import('../../seed/lib/ref');
  const prisma = new PrismaClient();
  await seedReference(prisma);
  await prisma.$disconnect();
}

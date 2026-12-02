import { PrismaClient } from '@prisma/client';
import { newId } from '../../src/common/ids';

export const ADMIN_PHONE = '9000000009';

/** Idempotent: ensures the demo PLATFORM_ADMIN login (AGENTS-BE §8, OTP 123456 in mock mode) exists. */
export async function seedAdmin(prisma: PrismaClient) {
  const phone = `+91${ADMIN_PHONE}`;
  const user = await prisma.users.upsert({
    where: { phone_e164: phone },
    update: { deleted_at: null, is_suspended: false, name: 'Whistle-Up Admin' },
    create: { id: newId(), phone_e164: phone, name: 'Whistle-Up Admin', last_active_role: 'PLATFORM_ADMIN' },
  });
  await prisma.user_roles.upsert({
    where: { user_id_role: { user_id: user.id, role: 'PLATFORM_ADMIN' } }, update: {}, create: { user_id: user.id, role: 'PLATFORM_ADMIN' },
  });
  if (!user.last_active_role) await prisma.users.update({ where: { id: user.id }, data: { last_active_role: 'PLATFORM_ADMIN' } });
  return user.id;
}

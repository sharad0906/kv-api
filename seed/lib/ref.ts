import { PrismaClient } from '@prisma/client';
import { uuidV5 as uuidv5 } from '../../src/common/ids';
import badges from '../data/badges.json';
import config from '../data/config.json';
import sports from '../data/sports.json';

/** sports with match scoring (CC-31); mirrors migration 0015 */
const SCORING_SPORTS = ['BADMINTON', 'VOLLEYBALL'];

const NS = '6f1c2f0e-6d5b-4d34-9a57-0c1f9a3b7e11'; // fixed namespace -> stable city ids across environments

export const CITIES = [
  { name: 'Kochi', state: 'Kerala', lat: 9.9312, lng: 76.2673 },
  { name: 'Bengaluru', state: 'Karnataka', lat: 12.9716, lng: 77.5946 },
  { name: 'Pune', state: 'Maharashtra', lat: 18.5204, lng: 73.8567 },
];
export const cityId = (name: string) => uuidv5(`city:${name}`, NS);

export async function seedReference(prisma: PrismaClient) {
  for (const c of CITIES) {
    await prisma.cities.upsert({
      where: { id: cityId(c.name) },
      update: { name: c.name, state: c.state, lat: c.lat, lng: c.lng, is_active: true },
      create: { id: cityId(c.name), ...c },
    });
  }

  for (const s of sports.sports as any[]) {
    const data = {
      name: s.name, name_hi: s.nameHi ?? null, abbr: s.abbr, color: s.color, sort_order: s.sortOrder,
      enabled: s.enabled ?? true, scoring_enabled: SCORING_SPORTS.includes(s.code), venue_types: s.venueTypes ?? [], attributes: s.attributes ?? [], updated_at: new Date(),
    };
    await prisma.sports.upsert({ where: { code: s.code }, update: data, create: { code: s.code, ...data } });
    const codes: string[] = [];
    for (const k of s.skills as any[]) {
      codes.push(k.code);
      const kd = { label: k.label, label_hi: k.labelHi ?? null, sort_order: k.sortOrder, optional: !!k.optional, active: true };
      await prisma.sport_skills.upsert({
        where: { sport_code_code: { sport_code: s.code, code: k.code } }, update: kd, create: { sport_code: s.code, code: k.code, ...kd },
      });
    }
    // skills removed from the template are deactivated, never deleted (assessment history keeps its references)
    await prisma.sport_skills.updateMany({ where: { sport_code: s.code, code: { notIn: codes } }, data: { active: false } });
    for (const b of (s.skillBadges ?? []) as any[]) {
      const bd = { sport_code: s.code, label: b.label, rule: { type: 'SKILL_MIN', skillCode: b.skillCode, minScore: b.minScore } };
      await prisma.badges.upsert({ where: { code: b.code }, update: bd, create: { code: b.code, ...bd } });
    }
  }

  for (const b of badges.badges as any[]) {
    const bd = { sport_code: null, label: b.label, rule: { type: 'GENERIC', description: b.rule } };
    await prisma.badges.upsert({ where: { code: b.code }, update: bd, create: { code: b.code, ...bd } });
  }

  // config: create missing keys only, so admin edits are never overwritten by a re-seed
  for (const [key, value] of Object.entries(config)) {
    await prisma.app_config.upsert({ where: { key }, update: {}, create: { key, value: value as any } });
  }
}

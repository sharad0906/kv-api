import { ageOn } from '../../common/clock';

export const dateStr = (d: Date) => d.toISOString().slice(0, 10);

export function maskPhone(e164: string): string {
  const n = e164.replace(/^\+91/, '');
  return `+91 ${n.slice(0, 2)}${'•'.repeat(5)}${n.slice(-3)}`;
}

export function cityDto(c: { id: string; name: string; state: string; lat: any; lng: any } | null | undefined) {
  return c ? { id: c.id, name: c.name, state: c.state, lat: Number(c.lat), lng: Number(c.lng) } : undefined;
}

/** Player as seen by its owner (dob included). */
export function playerDto(p: any, now: Date, avatarUrl: string | null, consentsComplete: boolean) {
  const age = ageOn(dateStr(p.dob), now);
  const isMinor = age < 18;
  return {
    id: p.id,
    isSelf: p.is_self,
    isMinor,
    firstName: p.first_name,
    lastName: p.last_name,
    displayName: `${p.first_name} ${p.last_name.charAt(0)}`.trim(),
    initials: `${p.first_name.charAt(0)}${p.last_name.charAt(0)}`.toUpperCase(),
    dob: dateStr(p.dob),
    age,
    gender: p.gender,
    ...(p.city ? { city: cityDto(p.city) } : {}),
    avatarUrl,
    sports: (p.player_sports ?? []).map((s: any) => ({
      sportCode: s.sport_code,
      level: s.level ?? undefined,
      attributes: s.attributes ?? {},
      progressScore: p.ratings?.[s.sport_code] ?? null,
      rating: p.ratings?.[s.sport_code] ?? null, // deprecated alias of progressScore
      coachName: null,
    })),
    ...(isMinor ? { consentsComplete } : {}),
  };
}

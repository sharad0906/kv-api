/** Review as the API shows it. `r` needs players(first_name,last_name) and optionally enrolments(created_at). */
export function reviewDto(r: any, now: Date) {
  const months = r.enrolments?.created_at ? Math.floor((now.getTime() - r.enrolments.created_at.getTime()) / (30.44 * 86_400_000)) : 0;
  const tenure = months >= 1 ? `${months} month${months === 1 ? '' : 's'}` : 'new';
  return {
    id: r.id, stars: r.stars, tags: r.tags, body: r.body ?? null,
    authorLabel: `${r.players.first_name} ${r.players.last_name.charAt(0)} · verified student${tenure === 'new' ? '' : `, ${tenure}`}`,
    coachReply: r.coach_reply ?? null, status: r.status, createdAt: r.created_at.toISOString(), editableUntil: r.editable_until.toISOString(),
  };
}
export const REVIEW_INCLUDE = { players: { select: { first_name: true, last_name: true } }, enrolments: { select: { created_at: true } } } as const;

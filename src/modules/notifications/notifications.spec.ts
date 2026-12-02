import { inQuietHours, quietHoursEnd } from './notifications.service';
import { TEMPLATES } from './templates';

const Q = { start: '21:30', end: '07:30' };
const ist = (s: string) => new Date(new Date(`${s}:00Z`).getTime() - 330 * 60_000); // IST wall clock -> instant

describe('quiet hours (21:30-07:30 IST)', () => {
  it('wraps midnight, boundaries start-inclusive / end-exclusive', () => {
    expect(inQuietHours(ist('2026-03-02T21:29'), Q)).toBe(false);
    expect(inQuietHours(ist('2026-03-02T21:30'), Q)).toBe(true);
    expect(inQuietHours(ist('2026-03-03T03:00'), Q)).toBe(true);
    expect(inQuietHours(ist('2026-03-03T07:29'), Q)).toBe(true);
    expect(inQuietHours(ist('2026-03-03T07:30'), Q)).toBe(false);
    expect(inQuietHours(ist('2026-03-03T12:00'), Q)).toBe(false);
  });
  it('defers to the next 07:30 IST', () => {
    expect(quietHoursEnd(ist('2026-03-02T22:00'), Q).toISOString()).toBe(ist('2026-03-03T07:30').toISOString());
    expect(quietHoursEnd(ist('2026-03-03T05:00'), Q).toISOString()).toBe(ist('2026-03-03T07:30').toISOString());
  });
});

describe('template registry follows the PRD §10 matrix', () => {
  it.each([
    ['COACH_VERIFIED', ['PUSH', 'SMS', 'INBOX']], ['COACH_REJECTED', ['PUSH', 'SMS', 'INBOX']],
    ['SESSION_REMINDER', ['PUSH']], ['SESSION_CANCELLED', ['PUSH', 'SMS', 'INBOX']], ['WAITLIST_OFFER', ['PUSH', 'SMS', 'INBOX']],
    ['PAYMENT_SUCCESS', ['PUSH', 'INBOX']], ['RENEWAL_DUE', ['PUSH', 'INBOX', 'WHATSAPP']], ['AUTOPAY_UPCOMING', ['PUSH', 'SMS']],
    ['ATTENDANCE_MARKED', ['PUSH']], ['ASSESSMENT_NEW', ['PUSH', 'INBOX']], ['REVIEW_PROMPT', ['PUSH', 'INBOX']],
    ['MESSAGE_NEW', ['PUSH']], ['PAYOUT_SENT', ['PUSH', 'INBOX']], ['BADGE_EARNED', ['PUSH', 'INBOX']],
  ])('%s -> %j', (event, channels) => {
    expect([...TEMPLATES[event].channels].sort()).toEqual([...(channels as string[])].sort());
  });
  it('every SMS channel has a DLT template id', () => {
    for (const [event, t] of Object.entries(TEMPLATES)) if (t.channels.includes('SMS')) expect([event, !!t.smsTemplateId]).toEqual([event, true]);
  });
});

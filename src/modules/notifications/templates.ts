export type Channel = 'PUSH' | 'SMS' | 'WHATSAPP' | 'INBOX';
export type Category = 'REMINDERS' | 'PAYMENTS' | 'ATTENDANCE' | 'ASSESSMENTS' | 'MESSAGES' | 'MARKETING';
export const CATEGORIES: Category[] = ['REMINDERS', 'PAYMENTS', 'ATTENDANCE', 'ASSESSMENTS', 'MESSAGES', 'MARKETING'];

export interface Template {
  /** PRD §10 matrix. WHATSAPP is only used for users who opted in. */
  channels: Channel[];
  /** null = transactional/system: the user cannot switch push/SMS off */
  category: Category | null;
  /** exempt from quiet hours (21:30-07:30 IST) */
  quietExempt?: boolean;
  /** DLT-registered SMS template id (placeholder ids; real ids go in env/config when registered) */
  smsTemplateId?: string;
  render?: (v: Record<string, string>) => { title: string; body: string };
}

const sys = (channels: Channel[], extra: Partial<Template> = {}): Template => ({ channels, category: null, ...extra });

/** Backend template registry, keyed by event. Callers may pass an explicit title/body, which wins over `render`. */
export const TEMPLATES: Record<string, Template> = {
  COACH_VERIFIED: sys(['PUSH', 'SMS', 'INBOX'], { smsTemplateId: 'KV_COACH_VERIFIED' }),
  COACH_REJECTED: sys(['PUSH', 'SMS', 'INBOX'], { smsTemplateId: 'KV_COACH_REJECTED' }),
  COACH_INFO_REQUESTED: sys(['PUSH', 'SMS', 'INBOX'], { smsTemplateId: 'KV_COACH_INFO' }),
  COACH_SUSPENDED: sys(['PUSH', 'SMS', 'INBOX'], { smsTemplateId: 'KV_COACH_SUSPENDED' }),
  KYC_PASSED: sys(['PUSH', 'INBOX']),
  KYC_FAILED: sys(['PUSH', 'INBOX']),
  TRIAL_BOOKED: sys(['PUSH', 'INBOX', 'WHATSAPP'], { render: (v) => ({ title: 'Trial booked', body: `${v.player} has a trial for ${v.what} on ${v.when}.` }) }),
  TRIAL_BOOKED_COACH: sys(['PUSH', 'INBOX'], { render: (v) => ({ title: 'New trial booking', body: `${v.player} booked a trial for ${v.what} on ${v.when}.` }) }),
  ENROLMENT_CONFIRMED: sys(['PUSH', 'INBOX', 'WHATSAPP']),
  SESSION_REMINDER: { channels: ['PUSH'], category: 'REMINDERS', render: (v) => ({ title: 'Session starting soon', body: `${v.what} starts at ${v.time}${v.venue ? ` at ${v.venue}` : ''}.` }) },
  SESSION_CANCELLED: sys(['PUSH', 'SMS', 'INBOX'], { smsTemplateId: 'KV_SESSION_CANCELLED' }), // quiet-hour exemption applies when same-day
  BOOKING_CANCELLED_BY_COACH: sys(['PUSH', 'SMS', 'INBOX'], { smsTemplateId: 'KV_SESSION_CANCELLED' }),
  BOOKING_CANCELLED: sys(['PUSH', 'INBOX']),
  SEAT_OPENED: { channels: ['PUSH', 'INBOX'], category: 'REMINDERS' },
  WAITLIST_OFFER: sys(['PUSH', 'SMS', 'INBOX'], { smsTemplateId: 'KV_WAITLIST_OFFER' }),
  PAYMENT_SUCCESS: { channels: ['PUSH', 'INBOX'], category: 'PAYMENTS' },
  PAYMENT_FAILED: { channels: ['PUSH', 'INBOX'], category: 'PAYMENTS' },
  REFUND_PROCESSED: { channels: ['PUSH', 'INBOX'], category: 'PAYMENTS' },
  REFUND_REQUESTED: sys(['PUSH', 'INBOX']),
  REFUND_DECISION: { channels: ['PUSH', 'INBOX'], category: 'PAYMENTS' },
  ENROLMENT_LAPSED: sys(['PUSH', 'INBOX']),
  AUTOPAY_ACTIVATED: { channels: ['PUSH', 'INBOX'], category: 'PAYMENTS' },
  RENEWAL_DUE: { channels: ['PUSH', 'INBOX', 'WHATSAPP'], category: 'PAYMENTS' },
  AUTOPAY_UPCOMING: { channels: ['PUSH', 'SMS'], category: 'PAYMENTS', smsTemplateId: 'KV_AUTOPAY_UPCOMING' },
  ATTENDANCE_MARKED: { channels: ['PUSH'], category: 'ATTENDANCE' },
  ASSESSMENT_NEW: { channels: ['PUSH', 'INBOX'], category: 'ASSESSMENTS' },
  REVIEW_PROMPT: { channels: ['PUSH', 'INBOX'], category: 'REMINDERS' },
  MESSAGE_NEW: { channels: ['PUSH'], category: 'MESSAGES' },
  ACADEMY_INVITE: { channels: ['PUSH', 'INBOX'], category: null },
  ACADEMY_COACH_JOINED: { channels: ['PUSH', 'INBOX'], category: null },
  PAYOUT_FAILED: { channels: ['PUSH', 'INBOX'], category: 'PAYMENTS' },
  PAYOUT_SENT: { channels: ['PUSH', 'INBOX'], category: 'PAYMENTS' },
  MATCH_INVITE: { channels: ['PUSH', 'INBOX'], category: null },
  MATCH_INVITE_ACCEPTED: { channels: ['PUSH', 'INBOX'], category: null },
  MATCH_INVITE_DECLINED: { channels: ['PUSH', 'INBOX'], category: null },
  MATCH_SCORER_ASSIGNED: { channels: ['PUSH', 'INBOX'], category: null },
  MATCH_CONFIRM_REQUEST: { channels: ['PUSH', 'INBOX'], category: null },
  MATCH_DISPUTED: { channels: ['PUSH', 'INBOX'], category: null },
  MATCH_RESOLVED: { channels: ['PUSH', 'INBOX'], category: null },
  CONTACT_REQUEST: { channels: ['PUSH', 'INBOX'], category: null },
  CONTACT_RESPONSE: { channels: ['PUSH', 'INBOX'], category: null },
  SESSION_INVITE: { channels: ['PUSH', 'INBOX'], category: null },
  BADGE_EARNED: { channels: ['PUSH', 'INBOX'], category: 'ASSESSMENTS' },
};

/** OTP is delivered by the OtpSender adapter (SMS, always immediate); listed here for the matrix test. */
export const QUIET_EXEMPT_EVENTS = new Set(['OTP']);

/** BR-50: strip phone numbers, e-mails and links from text sent before any booking exists. */
export const MASK_TEXT = '[Share contact after booking]';

const PATTERNS: RegExp[] = [
  /https?:\/\/\S+/gi,
  /\bwww\.\S+/gi,
  /[A-Z0-9._%+-]+\s?(?:@|\[at\]|\(at\))\s?[A-Z0-9.-]+\.[A-Z]{2,}/gi,
  /\b[a-z0-9-]+\.(?:com|in|co|org|net|io|me|app|link|ly|gl)\b(?:\/\S*)?/gi,
  /\+?\d(?:[\s().-]*\d){6,}/g, // 7+ digits with optional separators (also catches +91 98xxxxxx)
];

export function maskContact(text: string): { text: string; masked: boolean } {
  let out = text; let masked = false;
  for (const p of PATTERNS) {
    out = out.replace(p, () => { masked = true; return MASK_TEXT; });
  }
  return { text: out, masked };
}

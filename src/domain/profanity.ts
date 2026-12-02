/** BR-31: minimal profanity filter. Lists are small on purpose; admin moderation catches the rest. */
const WORDS = ['fuck', 'shit', 'bitch', 'bastard', 'asshole', 'cunt', 'slut', 'whore', 'bsdk', 'madarchod', 'behenchod', 'chutiya', 'gandu', 'harami', 'randi'];
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };
const squash = (s: string) => s.replace(/(.)\1+/g, '$1');
const SQUASHED = WORDS.map((w) => ({ w, sq: squash(w) }));

export function normalise(text: string): string {
  const t = text.toLowerCase().replace(/[013457@$!]/g, (c) => LEET[c] ?? c).replace(/[^a-z\s]/g, '');
  // "f u c k": single letters separated by spaces are joined (and kept as their own token)
  return t.replace(/\b(?:[a-z]\s){3,}[a-z]\b/g, (m) => ` ${m.replace(/\s/g, '')} `);
}
export function hasProfanity(text: string | null | undefined): boolean {
  if (!text) return false;
  return normalise(text).split(/\s+/).some((tok) => {
    const sq = squash(tok);
    return SQUASHED.some(({ sq: w }) => sq === w || (sq.startsWith(w) && sq.length <= w.length + 3)); // fucking, shits, afuck
  });
}

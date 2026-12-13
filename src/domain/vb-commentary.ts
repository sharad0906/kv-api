/** Volleyball commentary (V3, D-185): rally lines and moment lines in English and Hindi, three tones. Pure, seeded. */
import { effectiveTone, hash, Kind, Line, Pair, Tone } from './commentary';
export { effectiveTone };

export type VbAction = 'ACE' | 'SERVICE_ERROR' | 'KILL' | 'BLOCK' | 'ATTACK_ERROR' | 'BALL_HANDLING_ERROR' | 'NET_OR_FAULT' | 'RECEPTION_ERROR';
export type VbKind = Extract<Kind, 'RALLY' | 'MATCH_POINT' | 'MATCH_END' | 'STREAK' | 'COMEBACK' | 'SET_POINT' | 'SET_END' | 'LONG_RALLY' | 'TIMEOUT' | 'SUBSTITUTION' | 'LIBERO_SWAP' | 'SIDE_SWITCH'>;
type T = Record<Tone, Pair[]>;
const fill = (t: string, v: Record<string, string | number>) => t.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''));
const choose = (arr: Pair[], seed: string) => arr[hash(seed) % arr.length];

// {p} the acting player, {q} the assisting / digging player, {team} the point winner, {score}
const ACTION: Record<VbAction, T> = {
  ACE: {
    NEUTRAL: [['Ace from {p}. {score}', '{p} का ऐस। {score}']], KIND: [['Lovely serve by {p}, an ace. {score}', '{p} की शानदार सर्व, ऐस। {score}']],
    FUN: [['Ace! {p} serves it untouched. {score}', 'ऐस! {p} की सर्व को कोई छू भी न सका। {score}'], ['{p} fires a rocket serve and nobody sees it. {score}', '{p} की रॉकेट सर्व, किसी को दिखी ही नहीं। {score}']],
  },
  SERVICE_ERROR: {
    NEUTRAL: [['Service error by {p}. {score}', '{p} की सर्विस गलती। {score}']], KIND: [['{p} misses the serve, no worries. {score}', '{p} की सर्व चूक गई, कोई बात नहीं। {score}']],
    FUN: [['{p} serves it into trouble. {score}', '{p} ने सर्व गलत जगह भेज दी। {score}'], ['That serve is still travelling, {p}. {score}', '{p}, वो सर्व अभी तक उड़ रही है। {score}']],
  },
  KILL: {
    NEUTRAL: [['Kill by {p}. {score}', '{p} का किल। {score}'], ['{p} finishes the rally. {score}', '{p} ने रैली खत्म की। {score}']],
    KIND: [['Great attack from {p}. {score}', '{p} का बढ़िया अटैक। {score}']],
    FUN: [['Thunderous kill from {p} down the line. {score}', '{p} का धमाकेदार किल, सीधी लाइन में। {score}'], ['{p} hammers it home. {score}', '{p} ने ज़ोरदार स्मैश जमाया। {score}'], ['Boom! {p} nails it. {score}', 'धमाका! {p} ने गेंद ठोक दी। {score}']],
  },
  BLOCK: {
    NEUTRAL: [['Block by {p}. {score}', '{p} का ब्लॉक। {score}']], KIND: [['Solid block from {p}. {score}', '{p} का मज़बूत ब्लॉक। {score}']],
    FUN: [['Stuffed! {p} roofs it. {score}', 'स्टफ! {p} ने गेंद लौटा दी। {score}'], ['Not today. {p} slams the door. {score}', 'आज नहीं। {p} ने दरवाज़ा बंद कर दिया। {score}']],
  },
  ATTACK_ERROR: {
    NEUTRAL: [['Attack error by {p}. {score}', '{p} का अटैक गलती। {score}']], KIND: [['{p} goes for it and misses. {score}', '{p} ने कोशिश की पर चूक गए। {score}']],
    FUN: [['{p} swings big and finds the net. {score}', '{p} ने ज़ोर से मारा, गेंद नेट में। {score}'], ['That one sailed out, {p}. {score}', '{p}, गेंद बाहर चली गई। {score}']],
  },
  BALL_HANDLING_ERROR: {
    NEUTRAL: [['Ball handling error on {p}. {score}', '{p} की बॉल हैंडलिंग गलती। {score}']], KIND: [['A tricky touch for {p}. {score}', '{p} के लिए मुश्किल टच। {score}']],
    FUN: [['The ref did not like that touch from {p}. {score}', '{p} का टच रेफरी को पसंद नहीं आया। {score}']],
  },
  NET_OR_FAULT: {
    NEUTRAL: [['Net or fault called on {p}. {score}', '{p} पर नेट या फॉल्ट। {score}']], KIND: [['A small fault from {p}. {score}', '{p} से छोटी सी गलती। {score}']],
    FUN: [['{p} meets the net. The net wins. {score}', '{p} नेट से टकराए। नेट जीत गया। {score}']],
  },
  RECEPTION_ERROR: {
    NEUTRAL: [['Reception error by {p}. {score}', '{p} की रिसेप्शन गलती। {score}']], KIND: [['{p} could not get that one up. {score}', '{p} गेंद ऊपर नहीं उठा पाए। {score}']],
    FUN: [['{p} gets a ball they would rather forget. {score}', '{p} से रिसेप्शन छूट गया। {score}']],
  },
};
const CHAIN: T = {
  NEUTRAL: [['{q} digs, {p} finishes. {score}', '{q} की डिग, {p} का फिनिश। {score}']], KIND: [['{q} keeps it up and {p} scores. {score}', '{q} ने गेंद बचाई, {p} ने पॉइंट बनाया। {score}']],
  FUN: [['{q} digs it, {p} puts it away. {score}', '{q} ने डिग की, {p} ने पॉइंट जड़ दिया। {score}']],
};
const ASSISTED: T = {
  NEUTRAL: [['{q} sets, {p} kills. {score}', '{q} का सेट, {p} का किल। {score}']], KIND: [['Nice set from {q}, finished by {p}. {score}', '{q} का अच्छा सेट, {p} का फिनिश। {score}']],
  FUN: [['{q} sets it up, {p} swings. Gone! {score}', '{q} ने सेट बनाया, {p} ने जड़ दिया। {score}']],
};
const BARE: T = { NEUTRAL: [['Point to {team}. {score}', '{team} को पॉइंट। {score}']], KIND: [['Good rally. Point to {team}. {score}', 'अच्छी रैली। {team} को पॉइंट। {score}']], FUN: [['{team} take that one. {score}', '{team} ने ये पॉइंट ले लिया। {score}']] };

const MOMENT: Record<Exclude<VbKind, 'RALLY'>, T> = {
  SET_POINT: { NEUTRAL: [['Set point for {team}.', '{team} के लिए सेट पॉइंट।']], KIND: [['{team} are one point from the set.', '{team} सेट से एक पॉइंट दूर हैं।']], FUN: [['Set point! {team} can smell it.', 'सेट पॉइंट! {team} को जीत की महक आ रही है।']] },
  MATCH_POINT: { NEUTRAL: [['Match point for {team}.', '{team} के लिए मैच पॉइंट।']], KIND: [['{team} are one point from the match.', '{team} मैच से एक पॉइंट दूर हैं।']], FUN: [['Match point! Hearts racing for {team}.', 'मैच पॉइंट! {team} की धड़कनें तेज़।']] },
  SET_END: { NEUTRAL: [['{team} win set {n}, {score}. Sets {sets}.', '{team} ने सेट {n} जीता, {score}। सेट {sets}।']], KIND: [['Well played, {team} take set {n}, {score}. Sets {sets}.', 'शाबाश, {team} ने सेट {n} जीता, {score}। सेट {sets}।']], FUN: [['Set {n} goes to {team}, {score}! Sets {sets}.', 'सेट {n} {team} के नाम, {score}! सेट {sets}।']] },
  MATCH_END: { NEUTRAL: [['{team} win the match, sets {sets}.', '{team} ने मैच जीता, सेट {sets}।']], KIND: [['Great match. {team} win, sets {sets}.', 'शानदार मैच। {team} जीते, सेट {sets}।']], FUN: [['{team} take the match! Sets {sets}. What a game!', '{team} ने मैच जीत लिया! सेट {sets}। क्या खेल था!']] },
  LONG_RALLY: { NEUTRAL: [['A long rally of {n} touches.', '{n} टच की लंबी रैली।']], KIND: [['What a long rally, {n} touches!', 'कितनी लंबी रैली, {n} टच!']], FUN: [['{n} touches! Somebody get these players some water.', '{n} टच! इन खिलाड़ियों को पानी दो।']] },
  STREAK: { NEUTRAL: [['{team} win {n} points in a row.', '{team} ने लगातार {n} पॉइंट जीते।']], KIND: [['{team} are on a run: {n} in a row.', '{team} लगातार {n} पॉइंट पर हैं।']], FUN: [['{team} are rolling: {n} straight!', '{team} रुकने का नाम नहीं ले रहे: लगातार {n}!']] },
  COMEBACK: { NEUTRAL: [['{team} come back from {n} down to win the set.', '{team} ने {n} पॉइंट पीछे रहकर सेट जीता।']], KIND: [['What a fight, {team} win after trailing by {n}.', '{n} पॉइंट पीछे रहकर {team} की शानदार वापसी।']], FUN: [['Comeback! {team} were {n} down and still won the set.', 'वापसी! {team} {n} पीछे थे और सेट फिर भी जीता।']] },
  TIMEOUT: { NEUTRAL: [['Timeout, {team}. Score {score}.', '{team} का टाइमआउट। स्कोर {score}।']], KIND: [['{team} take a breather at {score}.', '{team} ने {score} पर थोड़ा आराम लिया।']], FUN: [['Timeout {team}! Time for a pep talk at {score}.', '{team} का टाइमआउट! {score} पर कोच की क्लास।']] },
  SUBSTITUTION: { NEUTRAL: [['Substitution for {team}: {q} on for {p}.', '{team} में बदलाव: {p} की जगह {q}।']], KIND: [['{team} bring on {q} for {p}.', '{team} ने {p} की जगह {q} को उतारा।']], FUN: [['Fresh legs! {q} replaces {p} for {team}.', 'ताज़ा दम! {team} में {p} की जगह {q}।']] },
  LIBERO_SWAP: { NEUTRAL: [['Libero swap for {team}: {q} for {p}.', '{team} में लिबरो बदलाव: {p} की जगह {q}।']], KIND: [['{team} swap the libero: {q} for {p}.', '{team} ने लिबरो बदला: {p} की जगह {q}।']], FUN: [['Libero swap! {q} steps in for {p} at the back.', 'लिबरो स्वैप! पीछे {p} की जगह {q}।']] },
  SIDE_SWITCH: { NEUTRAL: [['Teams switch ends in the deciding set.', 'निर्णायक सेट में टीमें साइड बदलेंगी।']], KIND: [['Time to switch ends.', 'साइड बदलने का समय।']], FUN: [['Switch! Teams swap ends in the decider.', 'साइड बदलो! निर्णायक सेट में टीमें दिशा बदलती हैं।']] },
};

export interface VbRallyInput { action?: VbAction | null; actorName?: string | null; assistName?: string | null; digName?: string | null; winnerTeam: string; score: string }
/** the per-rally line (DETAILED only) */
export function vbRallyLine(r: VbRallyInput, tone: Tone, seed: string): Line {
  const v = { p: r.actorName ?? '', q: r.assistName ?? r.digName ?? '', team: r.winnerTeam, score: r.score };
  let pairs: Pair[];
  if (r.action === 'KILL' && r.actorName && r.assistName) pairs = ASSISTED[tone];
  else if (r.action === 'KILL' && r.actorName && r.digName) pairs = CHAIN[tone];
  else if (r.action && r.actorName) pairs = ACTION[r.action][tone];
  else pairs = BARE[tone];
  const [en, hi] = choose(pairs, seed);
  return { kind: 'RALLY', tone, en: fill(en, v), hi: fill(hi, v) };
}
export function vbMomentLine(kind: Exclude<VbKind, 'RALLY'>, tone: Tone, seed: string, v: { team?: string; n?: number | string; score?: string; sets?: string; p?: string; q?: string }): Line {
  const [en, hi] = choose(MOMENT[kind][tone], seed + kind);
  const vars = { team: v.team ?? '', n: v.n ?? '', score: v.score ?? '', sets: v.sets ?? '', p: v.p ?? '', q: v.q ?? '' };
  return { kind, tone, en: fill(en, vars), hi: fill(hi, vars) };
}

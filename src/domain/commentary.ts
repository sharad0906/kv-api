/**
 * Phase 2 live commentary (TOURNAMENTS.md §4): reviewed template library, locales en and hi, no free text.
 * Fun lines joke about the play only (never names, looks, age, gender or region). If any player is a minor the
 * caller passes tone KIND. Lines never contain player names; sides are "Side A/B".
 */
export type Tone = 'NEUTRAL' | 'FUN' | 'KIND';
export type Kind = 'RALLY' | 'GAME_POINT' | 'MATCH_POINT' | 'DEUCE' | 'STREAK' | 'COMEBACK' | 'GAME_END' | 'MATCH_END' | 'SET_POINT' | 'SET_END' | 'LONG_RALLY' | 'TIMEOUT' | 'SUBSTITUTION' | 'LIBERO_SWAP' | 'SIDE_SWITCH';
export interface Line { kind: Kind; tone: Tone; en: string; hi: string }
export type Pair = [string, string];
type Vars = Record<string, string | number>;
const fill = (t: string, v: Vars) => t.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''));
export const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

const SHOT: Record<string, Pair> = {
  SMASH: ['smash', 'स्मैश'], CLEAR: ['clear', 'क्लियर'], DROP: ['drop shot', 'ड्रॉप शॉट'], NET: ['net shot', 'नेट शॉट'],
  DRIVE: ['drive', 'ड्राइव'], LIFT: ['lift', 'लिफ्ट'], SERVE: ['serve', 'सर्व'],
};
const ROW: Record<string, Pair> = { FRONT: ['front', 'आगे'], MID: ['mid-court', 'बीच'], BACK: ['back', 'पीछे'] };
const COL: Record<string, Pair> = { LEFT: ['left', 'बाएँ'], CENTRE: ['centre', 'बीच'], RIGHT: ['right', 'दाएँ'] };
export function zonePhrase(row?: string | null, col?: string | null): Pair | null {
  if (!row && !col) return null;
  if (row === 'MID' && col === 'CENTRE') return ['the centre of the court', 'कोर्ट के बीच'];
  const corner = row && col && row !== 'MID' && col !== 'CENTRE';
  if (row && col) {
    if (row === 'MID') return [`mid-court ${COL[col][0]}`, `बीच ${COL[col][1]}`];
    if (col === 'CENTRE') return [`the ${ROW[row][0]} centre`, `${ROW[row][1]} बीच में`];
    return [`the ${ROW[row][0]}-${COL[col][0]}${corner ? ' corner' : ''}`, `${ROW[row][1]} ${COL[col][1]} कोने`];
  }
  if (row) return [`the ${ROW[row][0]} of the court`, `कोर्ट के ${ROW[row][1]}`];
  return [`the ${COL[col!][0]} side`, `${COL[col!][1]} तरफ`];
}
/** D-94 landing zones outside the 3x3 grid; every one is an error. {shw} = the shot word, or "shot" when unknown. */
export const LANDINGS = ['NET', 'OUT_LEFT', 'OUT_RIGHT', 'OUT_LONG', 'SHORT_SERVE'] as const;
export type Landing = (typeof LANDINGS)[number];
const LANDING: Record<Landing, Record<Tone, Pair[]>> = {
  NET: {
    NEUTRAL: [['The {shw} hits the net. Point to {side}. {score}', '{shw} नेट में लगा। पॉइंट {side} को। {score}']],
    KIND: [['The {shw} just caught the net, so close. Point to {side}. {score}', '{shw} नेट में अटक गया, बहुत करीब था। पॉइंट {side} को। {score}']],
    FUN: [['The {shw} clips the tape and dies. Point to {side}. {score}', '{shw} नेट की पट्टी से टकराकर वहीं ढेर हो गया। पॉइंट {side} को। {score}']],
  },
  OUT_LEFT: {
    NEUTRAL: [['The {shw} lands wide of the left line. Point to {side}. {score}', '{shw} बाईं लाइन के बाहर गिरा। पॉइंट {side} को। {score}']],
    KIND: [['The {shw} drifts just wide on the left. Point to {side}. {score}', '{shw} बाईं ओर थोड़ा बाहर चला गया। पॉइंट {side} को। {score}']],
    FUN: [['The {shw} sails wide of the left line. Point to {side}. {score}', '{shw} बाईं लाइन से दूर उड़ गया। पॉइंट {side} को। {score}']],
  },
  OUT_RIGHT: {
    NEUTRAL: [['The {shw} lands wide of the right line. Point to {side}. {score}', '{shw} दाईं लाइन के बाहर गिरा। पॉइंट {side} को। {score}']],
    KIND: [['The {shw} drifts just wide on the right. Point to {side}. {score}', '{shw} दाईं ओर थोड़ा बाहर चला गया। पॉइंट {side} को। {score}']],
    FUN: [['The {shw} sails wide of the right line. Point to {side}. {score}', '{shw} दाईं लाइन से दूर उड़ गया। पॉइंट {side} को। {score}']],
  },
  OUT_LONG: {
    NEUTRAL: [['The {shw} lands long, beyond the back line. Point to {side}. {score}', '{shw} पीछे की लाइन के बाहर गिरा। पॉइंट {side} को। {score}']],
    KIND: [['The {shw} carries just long. Point to {side}. {score}', '{shw} थोड़ा लंबा चला गया। पॉइंट {side} को। {score}']],
    FUN: [['The {shw} sails long, the back wall is safe. Point to {side}. {score}', '{shw} बहुत लंबा उड़ गया, पीछे की दीवार सुरक्षित है। पॉइंट {side} को। {score}']],
  },
  SHORT_SERVE: {
    NEUTRAL: [['Short serve, it does not reach the line. Point to {side}. {score}', 'छोटी सर्व, लाइन तक नहीं पहुँची। पॉइंट {side} को। {score}']],
    KIND: [['The serve falls short. Point to {side}. {score}', 'सर्व थोड़ी छोटी रह गई। पॉइंट {side} को। {score}']],
    FUN: [['That serve ran out of ambition halfway. Point to {side}. {score}', 'वह सर्व आधे रास्ते में ही थक गई। पॉइंट {side} को। {score}']],
  },
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// Rally templates: {sh}=shot, {z}=zone, {side}=side label, {score}. Each tone has variants chosen by hash(seed).
const WIN_SHOT_ZONE: Record<Tone, Pair[]> = {
  NEUTRAL: [['{Sh} to {z}, clean winner. {score}', '{z} में {sh}, शानदार विनर। {score}']],
  KIND: [['Lovely {sh} to {z}, well played! {score}', '{z} में बढ़िया {sh}, शाबाश! {score}']],
  FUN: [['{Sh} to {z}. The shuttle never saw it coming. {score}', '{z} में {sh}। शटल को भनक तक नहीं लगी। {score}'], ['{Sh} to {z}, and the shuttle files a complaint. {score}', '{z} में {sh}, शटल ने शिकायत दर्ज कर दी। {score}']],
};
const WIN_SHOT: Record<Tone, Pair[]> = {
  NEUTRAL: [['{Sh}, clean winner. {score}', '{sh}, शानदार विनर। {score}']],
  KIND: [['Lovely {sh}, well played! {score}', 'बढ़िया {sh}, शाबाश! {score}']],
  FUN: [['{Sh}! The shuttle took the express route. {score}', '{sh}! शटल ने एक्सप्रेस रास्ता पकड़ा। {score}']],
};
const WIN_ZONE: Record<Tone, Pair[]> = {
  NEUTRAL: [['Clean winner to {z}. {score}', '{z} में शानदार विनर। {score}']],
  KIND: [['A lovely winner to {z}! {score}', '{z} में बढ़िया विनर! {score}']],
  FUN: [['Winner to {z}. Nobody was invited to that corner. {score}', '{z} में विनर। उस कोने में किसी को बुलाया ही नहीं था। {score}']],
};
const WIN_PLAIN: Record<Tone, Pair[]> = {
  NEUTRAL: [['Clean winner. {score}', 'शानदार विनर। {score}']],
  KIND: [['Well played, a lovely winner! {score}', 'शाबाश, बढ़िया विनर! {score}']],
  FUN: [['Winner! The shuttle barely touched the sides. {score}', 'विनर! शटल ने किनारों को छुआ तक नहीं। {score}']],
};
const OTHER: Record<string, Record<Tone, Pair[]>> = {
  UNFORCED_ERROR: {
    NEUTRAL: [['Unforced error, the point goes to {side}. {score}', 'अनफोर्स्ड एरर, पॉइंट {side} को। {score}']],
    KIND: [['A loose one, no worries. Point to {side}. {score}', 'थोड़ी चूक हो गई, कोई बात नहीं। पॉइंट {side} को। {score}']],
    FUN: [['The shuttle had other plans. Point to {side}. {score}', 'शटल के इरादे कुछ और थे। पॉइंट {side} को। {score}'], ['That one took an unscheduled holiday. Point to {side}. {score}', 'वह शॉट अचानक छुट्टी पर चला गया। पॉइंट {side} को। {score}']],
  },
  FORCED_ERROR: {
    NEUTRAL: [['Forced error under pressure, point to {side}. {score}', 'दबाव में फोर्स्ड एरर, पॉइंट {side} को। {score}']],
    KIND: [['Great pressure from {side} forces the error. {score}', '{side} के शानदार दबाव से गलती हुई। {score}']],
    FUN: [['Pressure cooker moment, and the shuttle blinked first. Point to {side}. {score}', 'प्रेशर कुकर वाला पल, और शटल ने पहले पलकें झपकाईं। पॉइंट {side} को। {score}']],
  },
  SERVICE_FAULT: {
    NEUTRAL: [['Service fault, point to {side}. {score}', 'सर्विस फॉल्ट, पॉइंट {side} को। {score}']],
    KIND: [['Service fault. Reset and breathe, point to {side}. {score}', 'सर्विस फॉल्ट। गहरी साँस लें, पॉइंट {side} को। {score}']],
    FUN: [['That serve went off the map. Point to {side}. {score}', 'वह सर्व नक्शे से बाहर चली गई। पॉइंट {side} को। {score}']],
  },
  BARE: {
    NEUTRAL: [['Point to {side}. {score}', 'पॉइंट {side} को। {score}']],
    KIND: [['Good point for {side}. {score}', '{side} के लिए बढ़िया पॉइंट। {score}']],
    FUN: [['Another one for {side}, the scoreboard approves. {score}', '{side} का एक और पॉइंट, स्कोरबोर्ड खुश है। {score}']],
  },
};
const MOMENTS: Record<string, Record<Tone, Pair[]>> = {
  GAME_POINT: {
    NEUTRAL: [['Game point for {side}.', 'गेम पॉइंट {side} के लिए।']],
    KIND: [['Game point for {side}. Stay strong, both sides!', 'गेम पॉइंट {side} के लिए। दोनों टीमें डटी रहें!']],
    FUN: [['Game point for {side}. The nerves have joined the match.', 'गेम पॉइंट {side} के लिए। घबराहट भी मैच में आ गई।']],
  },
  MATCH_POINT: {
    NEUTRAL: [['Match point for {side}.', 'मैच पॉइंट {side} के लिए।']],
    KIND: [['Match point for {side}. What a contest!', 'मैच पॉइंट {side} के लिए। क्या मुकाबला है!']],
    FUN: [['Match point for {side}. Even the shuttle is holding its breath.', 'मैच पॉइंट {side} के लिए। शटल भी साँस रोके हुए है।']],
  },
  DEUCE: {
    NEUTRAL: [['Deuce at {n}-{n}. Two clear points needed.', '{n}-{n} पर ड्यूस। जीत के लिए दो पॉइंट की बढ़त चाहिए।']],
    KIND: [['Deuce at {n}-{n}. A close, lovely game!', '{n}-{n} पर ड्यूस। कड़ा और शानदार खेल!']],
    FUN: [['Deuce at {n}-{n}. Nobody blinks.', '{n}-{n} पर ड्यूस। कोई पलक नहीं झपका रहा।']],
  },
  STREAK: {
    NEUTRAL: [['{n} points in a row for {side}.', '{side} के लगातार {n} पॉइंट।']],
    KIND: [['{n} in a row for {side}, great rhythm!', '{side} के लगातार {n} पॉइंट, शानदार लय!']],
    FUN: [['{n} in a row for {side}. The shuttle is on a leash.', '{side} के लगातार {n} पॉइंट। शटल पूरी तरह काबू में है।']],
  },
  COMEBACK: {
    NEUTRAL: [['Comeback! {side} has recovered from {n} points down.', 'वापसी! {side} ने {n} पॉइंट के अंतर से वापसी की।']],
    KIND: [['What a fightback by {side}, {n} points down and never gave up!', '{side} की क्या शानदार वापसी, {n} पॉइंट पीछे होकर भी हार नहीं मानी!']],
    FUN: [['Comeback! {side} was {n} points down and the scoreboard got dizzy.', 'वापसी! {side} {n} पॉइंट पीछे था और स्कोरबोर्ड चकरा गया।']],
  },
  GAME_END: {
    NEUTRAL: [['Game {g} to {side}, {score}. Games {games}.', 'गेम {g} {side} के नाम, {score}। गेम {games}।']],
    KIND: [['Game {g} to {side}, {score}. Well played both sides! Games {games}.', 'गेम {g} {side} के नाम, {score}। दोनों टीमों को शाबाश! गेम {games}।']],
    FUN: [['Game {g} to {side}, {score}. The shuttle needs a sit down. Games {games}.', 'गेम {g} {side} के नाम, {score}। शटल को आराम चाहिए। गेम {games}।']],
  },
  MATCH_END: {
    NEUTRAL: [['Match to {side}, {games}. Well played both sides.', 'मैच {side} के नाम, {games}। दोनों टीमों को शाबाश।']],
    KIND: [['Match to {side}, {games}. Great sport from everyone!', 'मैच {side} के नाम, {games}। सभी को खेल भावना के लिए शाबाश!']],
    FUN: [['Match to {side}, {games}. The shuttle is retiring for the day.', 'मैच {side} के नाम, {games}। शटल आज के लिए रिटायर हो रही है।']],
  },
};
const sideLabel = (s: 1 | 2): Pair => (s === 1 ? ['Side A', 'टीम A'] : ['Side B', 'टीम B']);
export const pick = (arr: Pair[], seed: string) => arr[hash(seed) % arr.length];

export interface RallyInput { landing?: string | null; shotType?: string | null; zoneRow?: string | null; zoneCol?: string | null; result?: string | null; pointWinnerSide: 1 | 2 }
export function rallyLine(r: RallyInput, score: [number, number], tone: Tone, seed: string): Line {
  const z = zonePhrase(r.zoneRow, r.zoneCol); const sh = r.shotType ? SHOT[r.shotType] : null;
  const scoreTxt: Pair = [`${score[0]}-${score[1]}.`, `${score[0]}-${score[1]}।`];
  const side = sideLabel(r.pointWinnerSide);
  let pairs: Pair[];
  if (r.landing && LANDING[r.landing as Landing]) pairs = LANDING[r.landing as Landing][tone];
  else if (r.result === 'WINNER') pairs = sh && z ? WIN_SHOT_ZONE[tone] : sh ? WIN_SHOT[tone] : z ? WIN_ZONE[tone] : WIN_PLAIN[tone];
  else if (r.result && OTHER[r.result]) pairs = OTHER[r.result][tone];
  else pairs = OTHER.BARE[tone];
  const [en, hi] = pick(pairs, seed);
  const mk = (idx: 0 | 1, t: string) => fill(t, { sh: sh?.[idx] ?? '', Sh: cap(sh?.[idx] ?? ''), shw: sh?.[idx] ?? (idx === 0 ? 'shot' : 'शॉट'), z: z?.[idx] ?? '', side: side[idx], score: scoreTxt[idx] }).replace(/\s+\./g, '.').trim();
  const out: Line = { kind: 'RALLY', tone, en: mk(0, en), hi: mk(1, hi) };
  out.en = out.en.replace(/^(.)/, (c) => c.toUpperCase()).replace(/\.\./g, '.');
  return out;
}
export function momentLine(kind: Exclude<Kind, 'RALLY'>, tone: Tone, seed: string, v: { side?: 1 | 2; n?: number; g?: number; score?: string; games?: string }): Line {
  const [en, hi] = pick(MOMENTS[kind][tone], seed + kind);
  const side = v.side ? sideLabel(v.side) : (['', ''] as Pair);
  const mk = (i: 0 | 1, t: string) => fill(t, { side: side[i], n: v.n ?? '', g: v.g ?? '', score: v.score ?? '', games: v.games ?? '' });
  return { kind, tone, en: mk(0, en), hi: mk(1, hi) };
}
/** Effective tone: any minor forces KIND, otherwise FUN only when the toggle is on. */
export function effectiveTone(funOn: boolean, anyMinor: boolean): Tone { return anyMinor ? 'KIND' : funOn ? 'FUN' : 'NEUTRAL'; }
export const TEMPLATE_COUNT = () => ({ rally: Object.keys(OTHER).length + 4, moments: Object.keys(MOMENTS).length });
/** every template pair (for review tests): en and hi must share the same placeholders */
export function allTemplates(): Pair[] {
  const lists: Pair[][] = [];
  for (const g of [WIN_SHOT_ZONE, WIN_SHOT, WIN_ZONE, WIN_PLAIN]) for (const t of Object.values(g)) lists.push(t);
  for (const g of [...Object.values(OTHER), ...Object.values(LANDING), ...Object.values(MOMENTS)]) for (const t of Object.values(g)) lists.push(t);
  return lists.flat();
}

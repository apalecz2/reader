/* "Read aloud in full": the spoken-form rules and vocabulary used when the `spoken` category
 * is on (the "Read aloud in full" preset, prompts.ts CLEAN_PRESETS).
 *
 * The standard pass only rewords the few forms that read badly. In full mode everything a
 * narrator wouldn't read exactly as printed gets a spoken form: titles and shortened words,
 * months, units, currency, percentages, ordinals, decades and symbols. Rules here catch the
 * unambiguous cases for free; models get the rest (years, ranges, "St.", roman numerals in
 * names), and checkSay lets them add the words an abbreviation stands for (fullWordOk). */
import { Proposal, type Doc } from './doc';
import { splitWs } from './py';

const SOURCE = 'rule';
export const CATEGORY = 'spoken';

/* ------------------------------------------------------------ numbers in words */
const ONES = splitWs('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen');
const TENS = splitWs('_ _ twenty thirty forty fifty sixty seventy eighty ninety');
const SCALES: [number, string][] = [[1e12, 'trillion'], [1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']];

function under1000(n: number): string {
  const out: string[] = [];
  if (n >= 100) { out.push(ONES[Math.floor(n / 100)], 'hundred'); n %= 100; if (n) out.push('and'); }
  if (n >= 20) out.push(TENS[Math.floor(n / 10)] + (n % 10 ? '-' + ONES[n % 10] : ''));
  else if (n || !out.length) out.push(ONES[n]);
  return out.join(' ');
}

/** 1234 → "one thousand two hundred and thirty-four". Whole numbers below 10^15. */
export function cardinal(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) return String(n);
  if (n < 1000) return under1000(n);
  const out: string[] = [];
  for (const [v, name] of SCALES) {
    if (n >= v) { out.push(under1000(Math.floor(n / v)), name); n %= v; }
  }
  if (n) out.push(n < 100 ? 'and ' + under1000(n) : under1000(n));
  return out.join(' ');
}

const ORD: Record<string, string> = {
  one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth',
};
/** 21 → "twenty-first". */
export function ordinal(n: number): string {
  const c = cardinal(n);
  return c.replace(/([a-z]+)$/, (w) => ORD[w] ?? (w.endsWith('y') ? w.slice(0, -1) + 'ieth' : w + 'th'));
}

/** "1,234.5" → "one thousand two hundred and thirty-four point five". */
export function numberWords(s: string): string | null {
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const whole = parseInt(m[1].replace(/,/g, ''), 10);
  if (!Number.isSafeInteger(whole)) return null;
  const frac = m[2] ? ' point ' + [...m[2]].map((d) => ONES[+d]).join(' ') : '';
  return cardinal(whole) + frac;
}

const plural = (w: string) => (w.endsWith('y') ? w.slice(0, -1) + 'ies' : w + 's');

/** How a year is said: 1066 → "ten sixty-six", 1900 → "nineteen hundred", 2005 → "two thousand and five". */
export function yearWords(y: number): string {
  if (y >= 2000 && y < 2010) return y === 2000 ? 'two thousand' : `two thousand and ${ONES[y - 2000]}`;
  if (y < 1000 || y >= 10000) return cardinal(y);
  const hi = Math.floor(y / 100), lo = y % 100;
  if (lo === 0) return `${under1000(hi)} hundred`;
  return `${under1000(hi)} ${lo < 10 ? 'oh ' + ONES[lo] : under1000(lo)}`;
}

/** 1990 → "nineteen nineties", 1900 → "nineteen hundreds", 2000 → "two thousands". */
export function decadeWords(y: number): string {
  if (y === 2000) return 'two thousands';
  const w = yearWords(y).split(' ');
  w[w.length - 1] = plural(w[w.length - 1].split('-').pop()!);
  return w.join(' ');
}

/* ------------------------------------------------------------ vocabulary */
/** Words a full-mode rewording may add beyond the standard guard's. */
export const FULL_WORDS = new Set(splitWs(`
tens twenties thirties forties fifties sixties seventies eighties nineties hundreds thousands
million millions billion billions trillion trillions half halves quarter quarters third thirds minus negative
dollar dollars cent cents pound pounds pence penny euro euros yen sterling rupee rupees franc francs
percent per degree degrees celsius fahrenheit kelvin
kilometre kilometres kilometer kilometers metre metres meter meters centimetre centimetres centimeter centimeters
millimetre millimetres millimeter millimeters mile miles foot feet inch inches yard yards
kilogram kilograms gram grams milligram milligrams ounce ounces ton tons tonne tonnes stone
litre litres liter liters millilitre millilitres milliliter milliliters gallon gallons pint pints
hour hours minute minutes second seconds
kilowatt kilowatts watt watts volt volts hertz kilohertz megahertz megabyte megabytes gigabyte gigabytes kilobyte kilobytes
mister missus miss doctor saint street mount fort professor reverend father sergeant captain general colonel
lieutenant governor senator representative president honourable honorable junior senior messieurs avenue road boulevard
january february march april may june july august september october november december
monday tuesday wednesday thursday friday saturday sunday
plus times equals equal divided over squared cubed root square cube approximately about with without
number ampersand at slash dash or and others versus that is for example
`).map((w) => w.toLowerCase()));

/** A word the model added is fine if it spells out one of the original's shortened forms:
 *  "Dr." → doctor, "km" → kilometres, "approx." → approximately, "U.S." → United States. */
export function expandsShortForm(word: string, original: string): boolean {
  const w = word.toLowerCase();
  for (const tok of splitWs(original)) {
    const letters = (tok.match(/[A-Za-zÀ-ɏ]/g) || []).join('');
    if (!letters || letters.length > 6) continue;
    const abbreviated = /\./.test(tok) || /\d/.test(tok) || /[A-Z].*[A-Z]/.test(tok) || letters.length <= 3;
    if (!abbreviated) continue;
    const low = letters.toLowerCase();
    // Initialism (US, U.S.A., BBC): each letter starts a word.
    if (/^[A-Z]+$/.test(letters) && letters.length >= 2 && low.includes(w[0])) return true;
    // Contraction (Dr, approx, km): first letter matches and the rest appear in order.
    if (w[0] !== low[0]) continue;
    let i = 1;
    for (const c of w.slice(1)) if (i < low.length && c === low[i]) i++;
    if (i === low.length) return true;
  }
  return false;
}

/* ------------------------------------------------------------ rules */
/** Before a capitalised name. */
const TITLES: Record<string, string> = {
  'Dr.': 'Doctor', 'Mr.': 'Mister', 'Mrs.': 'Missus', 'Messrs.': 'Messieurs', 'Prof.': 'Professor', 'Rev.': 'Reverend',
  'Gen.': 'General', 'Capt.': 'Captain', 'Col.': 'Colonel', 'Lt.': 'Lieutenant', 'Sgt.': 'Sergeant', 'Gov.': 'Governor',
  'Sen.': 'Senator', 'Rep.': 'Representative', 'Hon.': 'Honourable', 'Fr.': 'Father', 'Mt.': 'Mount', 'Ft.': 'Fort',
  'Pres.': 'President', 'St.': 'Saint',
};
/** After a name. */
const AFTER_NAME: Record<string, string> = { 'Jr.': 'Junior', 'Sr.': 'Senior', 'St.': 'Street', 'Ave.': 'Avenue', 'Rd.': 'Road', 'Blvd.': 'Boulevard' };
/** Anywhere. */
const SHORT: Record<string, string> = {
  'vs.': 'versus', vs: 'versus', 'v.': 'versus', 'approx.': 'approximately', 'esp.': 'especially', 'incl.': 'including',
  'Dept.': 'Department', 'dept.': 'department', 'Govt.': 'Government', 'govt.': 'government', 'w/': 'with', 'w/o': 'without',
  '+': 'plus', '=': 'equals', '×': 'times', '÷': 'divided by', '±': 'plus or minus', '≈': 'approximately', '~': 'about',
};
/** Next to a number. */
const MONTHS: Record<string, string> = {
  'Jan.': 'January', 'Feb.': 'February', 'Mar.': 'March', 'Apr.': 'April', 'Jun.': 'June', 'Jul.': 'July', 'Aug.': 'August',
  'Sep.': 'September', 'Sept.': 'September', 'Oct.': 'October', 'Nov.': 'November', 'Dec.': 'December',
};
/** unit → [singular, plural]. */
const UNITS: Record<string, [string, string]> = {
  km: ['kilometre', 'kilometres'], cm: ['centimetre', 'centimetres'], mm: ['millimetre', 'millimetres'],
  kg: ['kilogram', 'kilograms'], mg: ['milligram', 'milligrams'], lb: ['pound', 'pounds'], lbs: ['pounds', 'pounds'],
  oz: ['ounce', 'ounces'], ft: ['foot', 'feet'], mi: ['mile', 'miles'], yd: ['yard', 'yards'], yds: ['yards', 'yards'],
  ml: ['millilitre', 'millilitres'], mph: ['mile per hour', 'miles per hour'], 'km/h': ['kilometre per hour', 'kilometres per hour'],
  kph: ['kilometre per hour', 'kilometres per hour'], hr: ['hour', 'hours'], hrs: ['hours', 'hours'],
  kWh: ['kilowatt hour', 'kilowatt hours'], kW: ['kilowatt', 'kilowatts'], Hz: ['hertz', 'hertz'], kHz: ['kilohertz', 'kilohertz'],
  MHz: ['megahertz', 'megahertz'], KB: ['kilobyte', 'kilobytes'], MB: ['megabyte', 'megabytes'], GB: ['gigabyte', 'gigabytes'],
  '°': ['degree', 'degrees'], '°C': ['degree Celsius', 'degrees Celsius'], '°F': ['degree Fahrenheit', 'degrees Fahrenheit'],
  '%': ['percent', 'percent'],
};
const CURRENCY: Record<string, [string, string, string]> = { // symbol → [one, many, hundredth]
  $: ['dollar', 'dollars', 'cents'], '£': ['pound', 'pounds', 'pence'], '€': ['euro', 'euros', 'cents'], '¥': ['yen', 'yen', ''],
};
const SCALE_WORDS = new Set(['thousand', 'million', 'billion', 'trillion']);

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const NUM_RE = new RegExp(`^(?:${NUM})$`);
const LEAD = /^[([“‘"']+/;
const TRAIL = /[,;:!?)\]”’"']+$/;
/** Short forms that end in a full stop of their own. */
const DOTTED = new Set([...Object.keys(TITLES), ...Object.keys(AFTER_NAME), ...Object.keys(SHORT), ...Object.keys(MONTHS), 'al.']);

/** "(Dr." → ["(", "Dr.", ""]; "km." → ["", "km", "."]: a full stop stays only on a known short form. */
function split(tok: string): [string, string, string] {
  const lead = LEAD.exec(tok)?.[0] ?? '';
  const rest = tok.slice(lead.length);
  let trail = TRAIL.exec(rest)?.[0] ?? '';
  let core = rest.slice(0, rest.length - trail.length);
  if (core.length > 1 && core.endsWith('.') && !DOTTED.has(core)) { core = core.slice(0, -1); trail = '.' + trail; }
  return [lead, core, trail];
}

const isNumber = (s: string) => NUM_RE.test(s);
const capital = (s: string) => /^[A-Z]/.test(s.replace(LEAD, ''));
const isOne = (n: string) => n === '1';

function quantity(num: string, unit: [string, string]): string {
  return `${numberWords(num)} ${isOne(num) ? unit[0] : unit[1]}`;
}

function money(sym: string, num: string, scale?: string): string | null {
  const [one, many, small] = CURRENCY[sym];
  if (scale) return `${numberWords(num)} ${scale} ${many}`;
  const [whole, frac] = num.replace(/,/g, '').split('.');
  const w = numberWords(whole);
  if (!w) return null;
  let s = `${w} ${whole === '1' ? one : many}`;
  if (frac && small && frac.length === 2 && +frac) s += ` and ${cardinal(+frac)} ${small}`;
  else if (frac) return `${numberWords(num)} ${many}`;
  return s;
}

/** The spoken form of tokens ws[k…], or null: [how many tokens it covers, say, reason]. */
export function fullSay(ws: string[], k: number): [number, string, string] | null {
  const [lead, core, trail] = split(ws[k]);
  const nextTok = ws[k + 1] ?? '', prevTok = ws[k - 1] ?? '';
  const [, next, nextTrail] = split(nextTok);
  const [, prev] = split(prevTok);
  const one = (say: string, why: string): [number, string, string] => [1, lead + say + trail, why];
  const two = (say: string, why: string): [number, string, string] => [2, lead + say + nextTrail, why];

  if (core in TITLES && capital(nextTok)) return one(TITLES[core], `'${core}' as a title`);
  if (core in AFTER_NAME && capital(prevTok) && !capital(nextTok)) return one(AFTER_NAME[core], `'${core}' after a name`);
  if (core in SHORT) return one(SHORT[core], `'${core}' read in full`);
  if (core in MONTHS && (isNumber(next) || isNumber(prev))) return one(MONTHS[core], `'${core}' as a month`);
  if (core === 'et' && next === 'al.') return two('and others', "'et al.' read in full");

  let m: RegExpExecArray | null;
  // $5, £3.50, $2 million
  if ((m = new RegExp(`^([$£€¥])(${NUM})$`).exec(core))) {
    if (SCALE_WORDS.has(next)) return two(money(m[1], m[2], next)!, 'Amount of money read in full');
    const say = money(m[1], m[2]);
    if (say) return one(say, 'Amount of money read in full');
  }
  // 5%, 5km, 20°C
  if ((m = new RegExp(`^(${NUM})(%|°[CF]?|[A-Za-z]{1,3}(?:/h)?)$`).exec(core)) && m[2] in UNITS) {
    return one(quantity(m[1], UNITS[m[2]]), 'Measurement read in full');
  }
  // 5 km, 12 %
  if (isNumber(core) && !lead && !trail && next in UNITS) return two(quantity(core, UNITS[next]), 'Measurement read in full');
  // 21st
  if ((m = /^(\d+)(st|nd|rd|th)$/.exec(core))) {
    const n = parseInt(m[1], 10);
    const suf = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
    if (suf === m[2] && Number.isSafeInteger(n)) return one(ordinal(n), 'Ordinal read in full');
  }
  // 1990s, '60s
  if ((m = /^(1[0-9]|20)(\d)0[’']?s$/.exec(core))) return one(decadeWords(+(m[1] + m[2] + '0')), 'Decade read in full');
  if ((m = /^[’'](\d)0s$/.exec(core)) && +m[1] >= 1) return one(plural(TENS[+m[1]] ?? 'ten'), 'Decade read in full');
  // #5
  if ((m = /^#(\d+)$/.exec(core))) return one(`number ${cardinal(+m[1])}`, "'#' read as number");
  return null;
}

/** Full spoken forms for a whole book. `taken` holds word indexes other rules already reworded. */
export function run(doc: Doc, taken: Set<number>): Proposal[] {
  const out: Proposal[] = [];
  for (const b of doc.blocks) {
    const ws = b.words;
    for (let k = 0; k < ws.length; k++) {
      if (taken.has(b.w0 + k)) continue;
      const hit = fullSay(ws, k);
      if (!hit) continue;
      const [n, say, why] = hit;
      if (n > 1 && taken.has(b.w0 + k + 1)) continue;
      if (say === ws.slice(k, k + n).join(' ')) continue;
      out.push(new Proposal(b.w0 + k, b.w0 + k + n, CATEGORY, why, SOURCE, 0.85, b.id, b.id, say));
      k += n - 1;
    }
  }
  return out;
}

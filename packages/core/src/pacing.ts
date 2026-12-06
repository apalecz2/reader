/* Pacing curve: how much longer a word is shown for being rare, from two license-free
 * signals: a built-in list of the most common English words, and how often the word
 * occurs in this book. A name or term the book keeps using gets faster with each
 * occurrence, while a one-off rare word gets the most time. The rarity term is
 * centred on the book's mean, so it redistributes time between words without
 * changing the book's average pace. */

/** About 300 of the most frequent English words (function words and very common verbs/nouns). */
export const COMMON_WORDS: ReadonlySet<string> = new Set((
  'the of and to a in is it you that he was for on are with as i his they be at one have this from or had by ' +
  'not but what all were we when your can said there use an each which she do how their if will up other about ' +
  'out many then them these so some her would make like him into time has look two more write go see number no ' +
  'way could people my than first been call who its now find long down day did get come made may part over new ' +
  'after also back any because before between both came even every few give good great here home just know last ' +
  'little man men most much must never next off old only our own place put right same say says should show small ' +
  'still such take tell than thing think those three through too under very want well went where while why work ' +
  'world year years yes yet am does done don\'t i\'m it\'s that\'s can\'t won\'t didn\'t isn\'t let me us mr mrs ' +
  'once upon again against always another around away being below best better big end far few found four got ' +
  'hand high house however keep kind large later left less life live made might mind miss move near need off ' +
  'often open order own point read real seem seemed set side since something sometimes soon start state still ' +
  'thought together took turn until used want water ways whole without word words young each other side face ' +
  'eyes head felt asked began called going knew left looked saw seen told went left asked night room door ' +
  'away nothing anything everything someone nobody himself herself itself myself themselves yourself ' +
  'within upon toward towards among during across along behind beyond above off onto per via whether either ' +
  'neither nor though although unless whose whom shall ought cannot almost already enough quite rather ' +
  'perhaps maybe really later early today tomorrow yesterday ever also else less least more most many much'
).split(' ').filter(Boolean));

const EDGE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}']+$/gu;

/** Lower-case word without surrounding punctuation ('' for pure punctuation). */
export function normWord(w: string): string {
  return w.replace(EDGE, '').replace(/[’‘]/g, "'").toLowerCase();
}

export interface WordStats {
  counts: Map<string, number>;
  /** Mean rarity over the book's words (the curve is centred on it). */
  meanRarity: number;
}

const cache = new WeakMap<readonly string[], WordStats>();

function rawRarity(n: string, count: number): number {
  if (!n) return 0;
  if (COMMON_WORDS.has(n)) return 0;
  if (/^\p{N}+([.,:/-]\p{N}+)*$/u.test(n)) return 0.5; // numbers, dates, times
  return 1 / (1 + Math.log2(Math.max(1, count)));
}

/** Word counts for a book (computed once per words array). */
export function wordStats(words: readonly string[]): WordStats {
  let s = cache.get(words);
  if (s) return s;
  const counts = new Map<string, number>();
  for (const w of words) {
    const n = normWord(w);
    if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  let sum = 0, k = 0;
  for (const w of words) {
    const n = normWord(w);
    if (!n) continue;
    sum += rawRarity(n, counts.get(n) ?? 1);
    k++;
  }
  s = { counts, meanRarity: k ? sum / k : 0 };
  cache.set(words, s);
  return s;
}

/** How unfamiliar a word is, 0 (common) … 1 (a one-off rare word). */
export function rarity(w: string, stats: WordStats): number {
  const n = normWord(w);
  return rawRarity(n, stats.counts.get(n) ?? 1);
}

/** Extra display-time multiplier for word w (0 on average over the book). */
export function rarityBoost(w: string, stats: WordStats, weight: number): number {
  if (!weight) return 0;
  return weight * 0.45 * (rarity(w, stats) - stats.meanRarity);
}

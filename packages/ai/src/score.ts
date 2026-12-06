/* Eval scoring, per word. Port of skip_marker/eval/__main__.py's score().
 * recall = gold skip words that were marked; precision = marked words that are gold.
 * Per category, recall uses the gold category and precision the proposed one.
 * `ignore` ranges are judgement calls: neither rewarded nor penalised. */
export interface RangeMark { w0: number; w1: number; category: string }

export interface CategoryScore { recall: number | null; precision: number | null; gold: number; marked: number }
export interface Score {
  precision: number;
  recall: number;
  marked: number;
  gold: number;
  cats: Record<string, CategoryScore>;
}

function wordsOf(marks: RangeMark[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const m of marks) for (let w = m.w0; w < m.w1; w++) if (!out.has(w)) out.set(w, m.category);
  return out;
}

export function score(pred: RangeMark[], gold: RangeMark[], ignore: { w0: number; w1: number }[] = []): Score {
  const p = wordsOf(pred), g = wordsOf(gold);
  for (const r of ignore) for (let w = r.w0; w < r.w1; w++) { p.delete(w); g.delete(w); }
  let tp = 0;
  for (const w of p.keys()) if (g.has(w)) tp++;
  const res: Score = { precision: p.size ? tp / p.size : 1, recall: g.size ? tp / g.size : 1, marked: p.size, gold: g.size, cats: {} };
  const goldBy = new Map<string, number[]>(), predBy = new Map<string, number[]>();
  for (const [w, c] of g) (goldBy.get(c) ?? goldBy.set(c, []).get(c)!).push(w);
  for (const [w, c] of p) (predBy.get(c) ?? predBy.set(c, []).get(c)!).push(w);
  for (const c of [...new Set([...goldBy.keys(), ...predBy.keys()])].sort()) {
    const gw = goldBy.get(c) ?? [], pw = predBy.get(c) ?? [];
    res.cats[c] = {
      recall: gw.length ? gw.filter((w) => p.has(w)).length / gw.length : null,
      precision: pw.length ? pw.filter((w) => g.has(w)).length / pw.length : null,
      gold: gw.length, marked: pw.length,
    };
  }
  return res;
}

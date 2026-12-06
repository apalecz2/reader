/* The TS port against the Python prototype's own outputs (make_golden.py). */
import { describe, expect, it } from 'vitest';
import golden from './fixtures/golden.json';
import {
  allowedCategories, coveredBlocks, Doc, docSummary, marksSchema, merge, Proposal, render, resolve, Reviewer,
  reviewerSystem, REVIEW_SCHEMA, romanValue, rules, score, systemPrompt, windows, type DocJSON,
} from '../src';
import { Invalid } from '../src/validate';

const G = golden as any;
const PREFS = [
  { categories: ['header_footer', 'page_number', 'url', 'footnote_marker', 'footnote_body', 'caption', 'toc',
    'index', 'front_matter', 'citation', 'glued_marker', 'numbering', 'abbreviation'],
  instructions: 'back matter for reference: glossary, further reading / bibliography, notes' },
  { categories: ['page_number', 'url'] },
  { categories: [], instructions: '' },
  { categories: ['header_footer', 'page_number', 'url', 'footnote_marker', 'footnote_body', 'caption', 'toc', 'index',
    'front_matter', 'citation', 'code', 'table', 'other', 'glued_marker', 'numbering', 'abbreviation', 'reword'],
  instructions: 'skip the dedication' },
];

const docOf = (name: string) => Doc.fromJSON(G.docs[name] as DocJSON);
const json = (doc: Doc, ps: Proposal[]) => ps.map((p) => p.toJSON(doc));

describe.each(['synthetic', 'spoken'])('%s doc', (name) => {
  const doc = docOf(name);
  const c = G.cases[name];

  it('rules match for every preference set', () => {
    PREFS.forEach((p, k) => expect(json(doc, rules.run(doc, p))).toEqual(c.rules[k]));
  });

  it('renders blocks identically', () => {
    const cov = coveredBlocks(doc, rules.run(doc, PREFS[0]));
    expect(render(doc, doc.blocks, 220, cov)).toBe(c.render220);
    expect(render(doc, doc.blocks, 60)).toBe(c.render60);
    expect(render(doc, doc.blocks, 0)).toBe(c.render0);
    expect(docSummary(doc)).toBe(c.summary);
  });

  it('cuts the same windows', () => {
    for (const n of [500, 2000, 12000, 10 ** 7]) expect(windows(doc, n).map((w) => w.map((b) => b.id))).toEqual(c.windows[String(n)]);
  });

  it('shows proposals to the reviewer identically', () => {
    const known = rules.run(doc, PREFS[0]).slice(0, 12);
    const shown = known.map((p) => Reviewer.show(doc, p));
    if (doc.blocks.length > 20) {
      shown.push(Reviewer.show(doc, new Proposal(doc.blocks[3].w0, doc.blocks[15].w1, 'toc', 'r', 'x', 0.8, 4, 16)));
    }
    expect(shown).toEqual(c.review_show);
  });
});

describe('prompts', () => {
  it('system and reviewer prompts, allowed categories, schemas', () => {
    expect(PREFS.map(systemPrompt)).toEqual(G.prompts.system);
    expect(PREFS.map(reviewerSystem)).toEqual(G.prompts.reviewer);
    expect(PREFS.map((p) => [...allowedCategories(p)].sort())).toEqual(G.prompts.allowed);
    expect(marksSchema(allowedCategories(PREFS[0]))).toEqual(G.prompts.schema);
    expect(REVIEW_SCHEMA).toEqual(G.prompts.review_schema);
  });
});

describe('validation', () => {
  const all = new Set(['header_footer', 'page_number', 'url', 'footnote_marker', 'footnote_body', 'caption', 'toc', 'index',
    'front_matter', 'citation', 'code', 'table', 'other', 'glued_marker', 'numbering', 'abbreviation']);
  const check = (doc: Doc, raw: unknown) => {
    try { return { ok: resolve(doc, raw, all, 't').toJSON(doc) }; } catch (e) {
      if (e instanceof Invalid) return { error: e.message };
      throw e;
    }
  };
  it.each(['synthetic', 'spoken'])('resolve gives the same marks and errors (%s)', (name) => {
    const doc = docOf(name);
    const raws = G.resolve[`raws_${name}`] as unknown[];
    raws.forEach((raw, k) => expect(check(doc, raw), JSON.stringify(raw)).toEqual(G.resolve[name][k]));
  });

  it('merge collapses duplicates the same way', () => {
    const ps = G.merge.in.map((m: any) => new Proposal(m.w0, m.w1, m.category, 'r', m.source, m.confidence, null, null, m.say));
    expect(merge(ps).map((p) => ({ id: p.id, sources: p.sources, confidence: p.confidence, w0: p.w0, w1: p.w1, say: p.say }))).toEqual(G.merge.out);
  });

  it('ids and roman numerals', () => {
    for (const [k, id] of Object.entries(G.ids)) {
      const [a, b, cat] = k.split(':');
      expect(new Proposal(+a, +b, cat, '', '').id).toBe(id);
    }
    for (const [s, v] of Object.entries(G.roman)) expect(romanValue(s)).toBe(v);
  });
});

describe('eval score', () => {
  it('matches the prototype', () => {
    expect(score(G.score.pred, G.score.gold)).toEqual(G.score.result);
    expect(score(G.score.pred, G.score.gold, G.score.ignore)).toEqual(G.score.result_ignore);
  });
});

import { describe, expect, it } from 'vitest';
import { CHAT_PRESETS, chatPrompt, DEFAULT_CHAT_PREFS, Doc, importChatReply, parseChatReply, wordKey, type BlockJSON } from '../src';

/** A small PDF-like book: running headers, page numbers, a footnote and an index. */
function book(): Doc {
  const lines: [string, string?][] = [
    ['THE REPUBLIC', 'line'],
    ['Socrates went down to the Piraeus with Glaucon, e.g. to pray to the goddess.1', 'p'],
    ['12', 'line'],
    ['THE REPUBLIC', 'line'],
    ['He saw the procession and found it beau- tiful, as the republic was.', 'p'],
    ['13', 'line'],
    ['1 The goddess is Bendis, a Thracian deity.', 'p'],
    ['Index Abelard, Peter, 12 Bendis, 13 Zeno of Citium, 45, 112', 'p'],
  ];
  const blocks: BlockJSON[] = [];
  let w = 0;
  lines.forEach(([text, kind], id) => {
    const n = text.split(' ').length;
    blocks.push({ id, w0: w, w1: w + n, text, kind });
    w += n;
  });
  return Doc.fromJSON({ kind: 'pdf', title: 'The Republic', blocks });
}

const textOf = (d: Doc, p: { w0: number; w1: number }) => d.textOf(p.w0, p.w1);

describe('chat prompt', () => {
  it('lists what to skip, what to say and what to leave', () => {
    const p = chatPrompt(DEFAULT_CHAT_PREFS, { title: 'The Republic', file: 'republic.pdf' });
    expect(p).toContain('"The Republic", file "republic.pdf"');
    expect(p).toMatch(/SKIP these[\s\S]*- page_number:/);
    expect(p).toMatch(/SPEAK these differently[\s\S]*- abbreviation:/);
    expect(p).toContain('Leave these as printed');
    expect(p).toContain('"format": "reader-cleanup"');
  });

  it('changes with the options', () => {
    const minimal = chatPrompt({ ...DEFAULT_CHAT_PREFS, actions: CHAT_PRESETS.minimal.actions });
    expect(minimal).not.toContain('SPEAK these');
    expect(minimal).not.toContain('- index:');
    const full = chatPrompt({ ...DEFAULT_CHAT_PREFS, actions: CHAT_PRESETS.spoken.actions, instructions: 'skip the Greek', part: 'chapters 1–3' });
    expect(full).toContain('as an audiobook narrator would read it');
    expect(full).toContain('- spoken: Other spoken forms');
    expect(full).toContain('"skip the Greek"');
    expect(full).toContain('Only work on this part of the document: chapters 1–3');
  });

  it('example marks in the prompt parse as a reply', () => {
    const r = parseChatReply(chatPrompt(DEFAULT_CHAT_PREFS));
    expect(r.blocks).toBe(1);
    expect(r.marks.length).toBeGreaterThanOrEqual(3);
  });
});

describe('parseChatReply', () => {
  it('reads several fenced replies, with prose and slips', () => {
    const text = 'Here you go:\n```json\n{"format":"reader-cleanup","done":false,"marks":[{"action":"skip","category":"page_number","text":"12",},]}\n```\nCONTINUE\n' +
      'Sure, continuing.\n```\n{"marks":[{"action":"skip","category":"page_number","text":"13"}],"done":true}\n```';
    const r = parseChatReply(text);
    expect(r.blocks).toBe(2);
    expect(r.marks.map((m) => m.text)).toEqual(['12', '13']);
    expect(r.incomplete).toBe(false);
  });

  it('reads bare JSON and a bare array', () => {
    expect(parseChatReply('{"marks":[{"text":"a"}]}').marks).toHaveLength(1);
    expect(parseChatReply('result: [{"text":"a"},{"text":"b"}] end').marks).toHaveLength(2);
    expect(parseChatReply('```json\n{"marks":[{"text":"a"}],"done":false}\n```').incomplete).toBe(true);
  });
});

describe('importChatReply', () => {
  it('places quotes, using context for short ones', () => {
    const d = book();
    const r = importChatReply(d, JSON.stringify({ marks: [
      { action: 'skip', category: 'page_number', text: '13', before: 'as the republic was.' },
      { action: 'skip', category: 'page_number', text: '12', after: 'THE REPUBLIC He saw' },
    ] }));
    expect(r.unplaced).toEqual([]);
    expect(r.proposals.map((p) => [textOf(d, p), d.blockAt(p.w0)!.id])).toEqual([['12', 2], ['13', 5]]);
    expect(r.proposals[0].source).toBe('chat');
  });

  it('ignores case and punctuation, and joins hyphenated words', () => {
    const d = book();
    const r = importChatReply(d, { marks: [{ action: 'say', category: 'spoken', text: 'found it beautiful', say: 'found it lovely' }], blocks: 1, incomplete: false });
    expect(r.unplaced).toEqual([]);
    expect(textOf(d, r.proposals[0])).toBe('found it beau- tiful,');
    expect(r.proposals[0].say).toBe('found it lovely');
    expect(wordKey('“Tiful,”')).toBe('tiful');
  });

  it('“all” skips a running header only where it is its own line', () => {
    const d = book();
    const r = importChatReply(d, '{"marks":[{"action":"skip","category":"header_footer","text":"The Republic","all":true}]}');
    // two header lines; "the republic" inside block 4 is body text
    expect(r.proposals.map((p) => d.blockAt(p.w0)!.id)).toEqual([0, 3]);
  });

  it('“all” rewords everywhere', () => {
    const d = book();
    const r = importChatReply(d, '{"marks":[{"action":"say","category":"abbreviation","text":"e.g.","say":"for example","all":true}]}');
    expect(r.proposals).toHaveLength(1);
    expect(r.proposals[0].category).toBe('abbreviation');
  });

  it('start … end spans a long section', () => {
    const d = book();
    const r = importChatReply(d, '{"marks":[{"action":"skip","category":"index","start":"Index Abelard, Peter","end":"Zeno of Citium, 45, 112"}]}');
    expect(textOf(d, r.proposals[0])).toBe(d.blocks[7].text);
  });

  it('repeated quotes without context take the next occurrence in order', () => {
    const d = book();
    const r = importChatReply(d, '{"marks":[{"category":"header_footer","action":"skip","text":"THE REPUBLIC"},{"category":"header_footer","action":"skip","text":"THE REPUBLIC"}]}');
    expect(r.proposals.map((p) => d.blockAt(p.w0)!.id)).toEqual([0, 3]);
  });

  it('reports what it could not place', () => {
    const d = book();
    const r = importChatReply(d, JSON.stringify({ marks: [
      { action: 'skip', category: 'caption', text: 'Figure 9: not in this book' },
      { action: 'say', category: 'abbreviation', text: 'e.g.' },
      { action: 'skip', category: 'glued_marker', text: 'goddess.1' },
      { action: 'skip', category: 'page_number' },
      { action: 'skip', category: 'nonsense', text: 'Bendis, a Thracian deity.' },
    ] }));
    expect(r.unplaced.map((u) => u.why)).toEqual([
      '“Figure 9: not in this book” isn’t in the book’s text',
      'action is "say" but there is no "say"',
      'Markers stuck to words marks need "say"',
      'no "text" or "start"',
    ]);
    expect(r.proposals[0].category).toBe('other');
    expect(r.total).toBe(5);
  });
});

/* Rough token and cost estimate shown before a run (the "cost guard"). It renders the
 * same prompts the processor will send, so the input side is close; the output side is
 * a guess from how many marks books usually get. */
import type { AIProfile } from '@reader/shared';
import type { Doc } from './doc';
import * as prompts from './prompts';
import type { CleanPrefs } from './prompts';
import { shape, windows } from './processors';

/** Characters per token for English prompt text with tags and ids. */
const CHARS_PER_TOKEN = 3.6;

export interface CostEstimate {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** USD at API prices; null when the profile has no price. On a subscription this is only a size guide. */
  usd: number | null;
}

export function estimateCost(doc: Doc, prefs: CleanPrefs, p: AIProfile, votes = 1): CostEstimate {
  const { windowChars, blockLimit } = shape(prefs, p.windowChars ?? 1_500_000, 220);
  const wins = windows(doc, windowChars);
  const system = prompts.systemPrompt(prefs).length;
  const summary = prompts.docSummary(doc).length;
  let chars = 0;
  for (const w of wins) chars += system + summary + prompts.render(doc, w, blockLimit).length + 200;
  const calls = wins.length * votes;
  const inputTokens = Math.round((chars / CHARS_PER_TOKEN) * votes);
  // ~1 mark per 25 blocks, ~45 tokens each, plus a little per call; in full spoken mode
  // ~1 reworded form per 60 words, ~55 tokens each
  const marks = doc.blocks.length / 25 * 45 + (prompts.isFullSpoken(prefs) ? doc.nWords / 60 * 55 : 0);
  const outputTokens = Math.round(marks * votes + calls * 60);
  const usd = p.priceIn !== undefined || p.priceOut !== undefined
    ? (inputTokens * (p.priceIn ?? 0) + outputTokens * (p.priceOut ?? 0)) / 1e6
    : null;
  return { calls, inputTokens, outputTokens, usd };
}

/* Rough token and cost estimate shown before a run (the "cost guard"). It renders the
 * same prompts the processor will send, so the input side is close; the output side is
 * a guess from how many marks books usually get. */
import type { AIProfile } from '@reader/shared';
import type { Doc } from './doc';
import * as prompts from './prompts';
import type { CleanPrefs } from './prompts';
import { windows } from './processors';

/** Characters per token for English prompt text with tags and ids. */
const CHARS_PER_TOKEN = 3.6;

export interface CostEstimate {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** USD at list price; null when the profile has no price (local models). */
  usd: number | null;
  subscription: boolean;
}

export function estimateCost(doc: Doc, prefs: CleanPrefs, p: AIProfile, votes = 1): CostEstimate {
  const tools = p.strategy === 'tools';
  const wins = windows(doc, p.windowChars ?? (tools ? 12000 : 1_500_000));
  const system = prompts.systemPrompt(prefs).length + (tools ? 900 : 0);
  const summary = prompts.docSummary(doc).length;
  let chars = 0;
  for (const w of wins) chars += system + summary + prompts.render(doc, w, tools ? 160 : 220).length + 200;
  // tool loops resend the growing conversation: about 2.5 calls a window
  const perWindowCalls = tools ? 2.5 : 1;
  const calls = Math.ceil(wins.length * perWindowCalls) * votes;
  const inputTokens = Math.round((chars / CHARS_PER_TOKEN) * (tools ? 2.2 : 1) * votes);
  // ~1 mark per 25 blocks, ~45 tokens each, plus a little per call
  const outputTokens = Math.round((doc.blocks.length / 25) * 45 * votes + calls * 60);
  const usd = p.priceIn !== undefined || p.priceOut !== undefined
    ? (inputTokens * (p.priceIn ?? 0) + outputTokens * (p.priceOut ?? 0)) / 1e6
    : null;
  return { calls, inputTokens, outputTokens, usd, subscription: !!p.subscription };
}

/* How a passage is scored. Today the listener checks themselves (recall and dictation);
 * an automatic scorer (Whisper transcribing the rendered audio, see the plan) can
 * register here later and the calibration flow stays the same. */
import { wordAccuracy } from '@reader/core';
import type { Passage } from './passages';

export interface CheckAnswers {
  /** Chosen option index, in the shuffled order shown (null = not asked). */
  recall: number | null;
  /** Right option index in the shown order. */
  recallAnswer: number;
  /** Typed last sentence (null = not asked). */
  dictation: string | null;
}

export interface CheckScore { score: number; recall: number | null; dictation: number | null }

export interface Scorer {
  id: string;
  label: string;
  score(p: Passage, a: CheckAnswers): CheckScore | Promise<CheckScore>;
}

/** The listener's own answers: recall right/wrong, dictation by word accuracy, averaged. */
export const selfCheck: Scorer = {
  id: 'self',
  label: 'Your answers',
  score(p, a) {
    const recall = a.recall == null ? null : a.recall === a.recallAnswer ? 1 : 0;
    const dictation = a.dictation == null ? null : wordAccuracy(p.dictation, a.dictation);
    const parts = [recall, dictation].filter((x): x is number => x != null);
    return { score: parts.length ? parts.reduce((s, x) => s + x, 0) / parts.length : 0, recall, dictation };
  },
};

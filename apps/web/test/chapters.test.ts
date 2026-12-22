import { expect, it } from 'vitest';
import { chapterWords } from '../src/panels/ChaptersPanel';

it('an entry runs to the next one at its level or above, its sub-entries included', () => {
  const toc = [{ depth: 0, wordIndex: 0 }, { depth: 1, wordIndex: 10 }, { depth: 1, wordIndex: 40 }, { depth: 0, wordIndex: 100 }];
  expect(chapterWords(toc, 150)).toEqual([100, 30, 60, 50]);
  // two entries at one place (a part and its first chapter, say): neither is empty
  expect(chapterWords([{ depth: 0, wordIndex: 0 }, { depth: 0, wordIndex: 0 }, { depth: 0, wordIndex: 20 }], 30)).toEqual([20, 20, 10]);
});

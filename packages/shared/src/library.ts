/* Library records. Stored in IndexedDB now and synced by the server later, so they
 * live here, versioned, rather than in the web app. A book's id is the SHA-256 of
 * its file: the same book has the same id on every device. */
import { z } from 'zod';

export const BookKind = z.enum(['epub', 'pdf', 'text', 'html']);

export const BookMeta = z.object({
  id: z.string(),                 // sha-256 hex of the file
  name: z.string(),               // file name
  size: z.number(),
  kind: BookKind,
  title: z.string(),
  author: z.string().default(''),
  words: z.number(),
  /** Chapter labels and start words, for library cards (pages-only TOCs are omitted). */
  toc: z.array(z.object({ l: z.string(), w: z.number() })).default([]),
  cover: z.string().nullable().default(null), // data URL thumbnail
  addedAt: z.number(),
  lastOpened: z.number(),
  /** A copy of the file is stored locally. */
  stored: z.boolean().default(false),
  finishedAt: z.number().nullable().default(null),
  /** Keep this book on this device only (never synced). Used once sync exists. */
  localOnly: z.boolean().default(false),
});
export type BookMeta = z.infer<typeof BookMeta>;

export const ReadingPosition = z.object({
  index: z.number().int().min(0),
  at: z.number(),                 // ms epoch, for last-writer-wins sync
});
export type ReadingPosition = z.infer<typeof ReadingPosition>;

/** Reserved for summaries (built later): anchored to word ranges like skip maps. */
export const SummaryRecord = z.object({
  bookId: z.string(),
  scope: z.enum(['chapter', 'book']),
  sourceRanges: z.array(z.tuple([z.number(), z.number()])),
  model: z.string(),
  promptVersion: z.number(),
  text: z.string(),
  createdAt: z.number(),
});
export type SummaryRecord = z.infer<typeof SummaryRecord>;

/* Library records, shared by the web app and the server (which holds the only real copy;
 * devices cache it). Ids are short and random (newId). A document's file is stored once by its
 * SHA-256, which is not its id; adding the same file again returns its existing document. Each document has zero or
 * more clean-ups (sets of skip and reword marks) and zero or more recordings (saved speech);
 * a recording belongs to one clean-up, or to none (the document as is). */
import { z } from 'zod';

export const BookKind = z.enum(['epub', 'pdf', 'text', 'html']);
export type BookKind = z.infer<typeof BookKind>;

export const ReadingPosition = z.object({
  index: z.number().int().min(0),
  at: z.number().int(),           // ms epoch: the newer position wins
});
export type ReadingPosition = z.infer<typeof ReadingPosition>;

/** What the browser reads from a file when adding it (parsing happens in the browser). */
export const DocumentUpload = z.object({
  name: z.string().max(500),
  size: z.number().int().min(0),
  kind: BookKind,
  title: z.string().max(1000),
  author: z.string().max(1000).default(''),
  words: z.number().int().min(0),
  /** Chapter labels and start words, for library cards (pages-only TOCs are omitted). */
  toc: z.array(z.object({ l: z.string(), w: z.number() })).max(5000).default([]),
  /** Small data-URL thumbnail. */
  cover: z.string().max(400_000).nullable().default(null),
});
export type DocumentUpload = z.infer<typeof DocumentUpload>;

/** Add a document: its details, and the SHA-256 (hex) of its file, uploaded first. */
export const DocumentCreate = DocumentUpload.extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export type DocumentCreate = z.infer<typeof DocumentCreate>;

/** Ids of documents, clean-ups and recordings: random, URL-safe, short enough for links. */
export const ID_RE = /^[A-Za-z0-9]{8}$/;

export const CleanupOrigin = z.enum(['rules', 'ai', 'manual', 'copy']);
export type CleanupOrigin = z.infer<typeof CleanupOrigin>;

export const CleanupInfo = z.object({
  id: z.string(),
  documentId: z.string(),
  name: z.string(),
  origin: CleanupOrigin,
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Bumped on every save: a save must name the rev it started from. */
  rev: z.number().int(),
  /** Marks in it (all states). */
  marks: z.number().int(),
});
export type CleanupInfo = z.infer<typeof CleanupInfo>;

/** A clean-up with its marks (packages/core SkipMapJSON; null = nothing saved yet). */
export const Cleanup = CleanupInfo.extend({ map: z.unknown().nullable() });
export type Cleanup = z.infer<typeof Cleanup>;

export const CleanupCreate = z.object({
  name: z.string().min(1).max(200),
  origin: CleanupOrigin.default('manual'),
  /** Start as a copy of this clean-up. */
  from: z.string().optional(),
});
export type CleanupCreate = z.infer<typeof CleanupCreate>;

export const SavedFormatId = z.enum(['opus16', 'opus24', 'opus32', 'pcm']);

export const RecordingInfo = z.object({
  id: z.string(),
  documentId: z.string(),
  /** The clean-up it speaks (null: the document without one). */
  cleanupId: z.string().nullable(),
  voice: z.string(),
  /** Kokoro speed it was made at (playback stretches it to the reader's pace). */
  ks: z.number(),
  format: SavedFormatId,
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Segments stored, and their bytes. */
  stored: z.number().int(),
  bytes: z.number().int(),
  /** Segments and words with something to say (from the recording's details; 0 before the first save). */
  segments: z.number().int(),
  words: z.number().int(),
});
export type RecordingInfo = z.infer<typeof RecordingInfo>;

export const RecordingCreate = z.object({
  cleanupId: z.string().nullable(),
  voice: z.string().min(1).max(100),
  ks: z.number().min(0.5).max(3),
  format: SavedFormatId,
});
export type RecordingCreate = z.infer<typeof RecordingCreate>;

/** Everything needed to open a recording: its details (SavedMeta JSON) and which segments exist. */
export const RecordingIndex = z.object({
  info: RecordingInfo,
  meta: z.unknown().nullable(),
  sizes: z.record(z.string(), z.number()),
});
export type RecordingIndex = z.infer<typeof RecordingIndex>;

/** Companion documents: things kept beside a book and opened as tabs. A summary (AI, over a range of
 *  words), a note (the user's own text) or an attached file (stored like a book's, by its SHA-256). */
export const CompanionKind = z.enum(['summary', 'note', 'file']);
export type CompanionKind = z.infer<typeof CompanionKind>;

export const WordRange = z.object({ w0: z.number().int().min(0), w1: z.number().int().min(0) });
export type WordRange = z.infer<typeof WordRange>;

export const CompanionInfo = z.object({
  id: z.string(),
  documentId: z.string(),
  kind: CompanionKind,
  title: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Bumped on every save of the body: a save must name the rev it started from. */
  rev: z.number().int(),
  /** An attached file: its SHA-256 and kind (null otherwise). */
  sha256: z.string().nullable(),
  fileKind: BookKind.nullable(),
  /** A summary: the words it covers (null otherwise). */
  scope: WordRange.nullable(),
});
export type CompanionInfo = z.infer<typeof CompanionInfo>;

/** A companion with its text (a note's or a summary's; '' for a file). */
export const Companion = CompanionInfo.extend({ body: z.string() });
export type Companion = z.infer<typeof Companion>;

/** Notes and summaries stay well under this. */
export const COMPANION_BODY_MAX = 1_000_000;

export const CompanionCreate = z.object({
  kind: CompanionKind,
  title: z.string().min(1).max(200),
  body: z.string().max(COMPANION_BODY_MAX).default(''),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  fileKind: BookKind.optional(),
  scope: WordRange.optional(),
}).refine((c) => (c.kind === 'file') === !!(c.sha256 && c.fileKind), { message: 'a file companion needs sha256 and fileKind (and only a file has them)' });
export type CompanionCreate = z.input<typeof CompanionCreate>;

/** A document as the library lists it. */
export const DocumentInfo = DocumentUpload.extend({
  id: z.string(),
  sha256: z.string(),
  /** The file is on the server. In the cloud it may be kept only on the owner's devices. */
  fileStored: z.boolean(),
  addedAt: z.number(),
  lastOpened: z.number(),
  finishedAt: z.number().nullable(),
  position: ReadingPosition.nullable(),
  /** What was loaded last time: the default when it is next opened. */
  lastCleanupId: z.string().nullable(),
  lastRecordingId: z.string().nullable(),
  cleanups: z.array(CleanupInfo),
  recordings: z.array(RecordingInfo),
  companions: z.array(CompanionInfo),
});
export type DocumentInfo = z.infer<typeof DocumentInfo>;

/** Reading state; each field is optional. A position only replaces a newer one's absence. */
export const DocumentPatch = z.object({
  position: ReadingPosition.optional(),
  lastOpened: z.number().int().optional(),
  finishedAt: z.number().int().nullable().optional(),
  lastCleanupId: z.string().nullable().optional(),
  lastRecordingId: z.string().nullable().optional(),
});
export type DocumentPatch = z.infer<typeof DocumentPatch>;

/** Segment keys are content hashes (packages/voice segmentKey): safe as file names. */
export const SEGMENT_KEY = /^[A-Za-z0-9_-]{1,80}$/;

/** Ask where to upload a file of this size (its SHA-256 is in the path). */
export const FileUploadRequest = z.object({ size: z.number().int().min(0) });
/** null: the server already has it. Otherwise send the bytes there, then commit. */
export const FileUploadTarget = z.object({ url: z.string(), method: z.literal('PUT'), headers: z.record(z.string(), z.string()) }).nullable();
export type FileUploadTarget = z.infer<typeof FileUploadTarget>;

/** The signed-in account: what it may do and how much it holds. Self-hosted: one owner, no limits. */
export const Me = z.object({
  id: z.string(),
  /** 'self' (no login) or 'cloud' (accounts). */
  mode: z.enum(['self', 'cloud']),
  /** May book and attached files be stored on the server? (Otherwise they stay on the devices.) */
  storeFiles: z.boolean(),
  storage: z.object({ used: z.number(), quota: z.number().nullable() }),
  entitlements: z.array(z.object({ feature: z.string(), quota: z.number().nullable(), expiresAt: z.number().nullable() })),
});
export type Me = z.infer<typeof Me>;

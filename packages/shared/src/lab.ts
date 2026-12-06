/* Voice Lab results: the listener's own comprehension at speed (calibration runs) and
 * blind A/B picks. Stored on the device now; the same records sync later (Phase 6). */
import { z } from 'zod';

/** A way of reading: what is heard (voice + speed split + pauses) or read. */
export const LabConfig = z.object({
  /** Voice engine id ('' when reading silently). */
  engine: z.string().catch(''),
  voice: z.string().catch(''),
  kokoroCap: z.number().catch(1.3),
  stretchMax: z.number().catch(2.4),
  pauseScale: z.number().catch(1),
});
export type LabConfig = z.infer<typeof LabConfig>;

export const LabPoint = z.object({
  wpm: z.number(),
  /** Pace measured while it played (voices trail or lead the set pace). */
  actualWpm: z.number().nullable().catch(null),
  /** Combined comprehension, 0…1. */
  score: z.number(),
  recall: z.number().nullable().catch(null),
  dictation: z.number().nullable().catch(null),
  passage: z.string().catch(''),
});
export type LabPoint = z.infer<typeof LabPoint>;

export const LabModality = z.enum(['listen', 'read', 'both']);
export type LabModality = z.infer<typeof LabModality>;

export const LabRun = z.object({
  id: z.string(),
  at: z.number(),
  modality: LabModality,
  check: z.enum(['recall', 'dictation', 'both']).catch('both'),
  config: LabConfig,
  threshold: z.number().catch(0.7),
  points: z.array(LabPoint).catch([]),
  /** Fastest pace still followed (null = not even the slowest). */
  ceiling: z.number().nullable().catch(null),
});
export type LabRun = z.infer<typeof LabRun>;

export const ABTrial = z.object({
  at: z.number(),
  wpm: z.number(),
  a: LabConfig,
  b: LabConfig,
  pick: z.enum(['a', 'b', 'same']),
});
export type ABTrial = z.infer<typeof ABTrial>;

export const SpeedProfile = z.object({
  version: z.literal(1).catch(1),
  runs: z.array(LabRun.nullable().catch(null)).catch([]).transform((r) => r.filter((x): x is LabRun => !!x)),
  ab: z.array(ABTrial.nullable().catch(null)).catch([]).transform((r) => r.filter((x): x is ABTrial => !!x)),
});
export type SpeedProfile = z.infer<typeof SpeedProfile>;

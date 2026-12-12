/* User settings: one schema shared by the web app and (later) the server's sync.
 *
 * Settings are layered: defaults → device profile → user → per-book overrides.
 * Phase 1 stores the user layer in localStorage; per-book and device layers use the
 * same partial shape, so they can be added without a migration. Parsing is lenient:
 * unknown keys are dropped and invalid values fall back to defaults, so an old or
 * hand-edited store never breaks the app. */
import { z } from 'zod';

export const SETTINGS_VERSION = 1;

/** The premade themes (palettes in the web app's styles.css). */
export const THEME_PRESETS = ['system', 'light', 'dark', 'sepia', 'contrast', 'dusk', 'black'] as const;

/** A user's own theme: CSS colour variable (without --) → #rrggbb; unset colours come from its light or dark base. */
export const CustomTheme = z.object({
  id: z.string().min(1),
  name: z.string().max(60).catch('My theme'),
  dark: z.boolean().catch(false),
  colors: z.record(z.string(), z.string().regex(/^#[0-9a-f]{6}$/i)).catch({}),
});

export const ReaderSettings = z.object({
  wpm: z.number().min(50).max(2000).catch(300),
  /** Linger on punctuation, paragraphs and long words. */
  smart: z.boolean().catch(true),
  /** Ease in over the first few words after play. */
  ramp: z.boolean().catch(true),
  /** How the word is styled: the focus letter in colour, the start of each word bold, or plain. */
  fixation: z.enum(['pivot', 'bold', 'plain']).catch('pivot'),
  /** Words shown at once (1 = one at a time). */
  chunkSize: z.number().int().min(1).max(4).catch(1),
  /** Chunks end at commas and other clause punctuation. */
  chunkPhrase: z.boolean().catch(true),
  /** Extra time for long words (1 = default curve, 0 = none). */
  lengthWeight: z.number().min(0).max(2).catch(1),
  /** Extra time for rare words, less for common ones (0 = off); the average pace stays the same. */
  rarityWeight: z.number().min(0).max(2).catch(1),
  /** One word (or chunk) at a time, or the text scrolling past a reading line. */
  view: z.enum(['rsvp', 'scroll']).catch('rsvp'),
  /** Training ramp: raise the pace from `from` to `to` over `minutes` of reading. */
  speedRamp: z.object({
    on: z.boolean().catch(false),
    from: z.number().min(50).max(2000).catch(300),
    to: z.number().min(50).max(2000).catch(450),
    minutes: z.number().min(1).max(600).catch(20),
  }).catch({ on: false, from: 300, to: 450, minutes: 20 }),
  /** RSVP word size in px. */
  size: z.number().min(20).max(160).catch(64),
  font: z.enum(['serif', 'sans', 'mono', 'dyslexic']).catch('serif'),
  /** App colours: a THEME_PRESETS id or a customThemes id (parseSettings falls back to 'system'). */
  theme: z.string().catch('system'),
  customThemes: z.array(z.unknown()).catch([])
    .transform((a) => a.flatMap((t) => { const r = CustomTheme.safeParse(t); return r.success ? [r.data] : []; })),
  keepAwake: z.boolean().catch(true),
  /** Size of the centred pop-up that shows a value you just changed (text size, wpm, zoom). */
  hudSize: z.enum(['small', 'medium', 'large']).catch('small'),
  /** Show explanatory notes and diagnostic details throughout the app (off: just the controls). */
  showDetails: z.boolean().catch(false),
  /** Show every voice setting (off: a quality preset and the voice, the rest set by the preset). */
  advanced: z.boolean().catch(false),
});

export const VoiceSettings = z.object({
  /** Read aloud on. */
  enabled: z.boolean().catch(false),
  /** Which engine: 'auto' picks the best available; others name an engine id. */
  engine: z.string().catch('auto'),
  /** Browser voice (voiceURI; '' = automatic). */
  voice: z.string().catch(''),
  /** Kokoro voice id such as af_heart ('' = the engine's default). */
  kokoroVoice: z.string().catch(''),
  autoPace: z.boolean().catch(true),
  /** Shift words earlier (+) or later (−), ms: output latency the browser doesn't report (Bluetooth). */
  syncMs: z.number().min(-500).max(500).catch(0),
  /** Natural voice: Kokoro speaks up to this speed, then the browser stretches (clarity tests: 1.3). */
  kokoroCap: z.number().min(0.7).max(2.5).catch(1.3),
  /** Natural voice: the browser stretches up to this before Kokoro speeds up further (2.4). */
  stretchMax: z.number().min(1).max(4).catch(2.4),
  /** Natural voice: scale of the pauses at sentence and paragraph ends. */
  pauseScale: z.number().min(0).max(3).catch(1),
  /** Natural voice on this device: free the model's memory (≈2 GB) after this many idle minutes; 0 = keep it loaded. */
  unloadAfterMin: z.number().min(0).max(240).catch(5),
  /** Recording: how hard to work the device (pacing.ts): gentle rests most between segments. */
  renderLoad: z.enum(['gentle', 'balanced', 'full']).catch('gentle'),
  /** Recording: rest longer when the device seems busy (CPU pressure, or the voice slowing down). */
  adaptiveLoad: z.boolean().catch(true),
  /** Natural voice on this device: CPU threads the model may use; 0 = automatic (leaves two cores free). */
  cpuThreads: z.number().int().min(0).max(16).catch(0),
  /** New recordings: how speech is stored (Opus bitrate; docs/prerender-feasibility.md). */
  savedFormat: z.enum(['opus16', 'opus24', 'opus32']).catch('opus24'),
  /** Natural voice: several sentences per pass instead of about one (fewer seams; for faster devices). */
  longSegments: z.boolean().catch(false),
});

export const PageSettings = z.object({
  look: z.enum(['auto', 'paper', 'sepia', 'night']).catch('auto'),
  zoom: z.number().min(0.5).max(3).catch(1),
  /** PDFs: every page in one scrolling column, or one page at a time. */
  pdfMode: z.enum(['scroll', 'page']).catch('scroll'),
});

/** Categories on by default: tuned in skip_marker (README, "Recommended settings"). */
export const DEFAULT_CLEAN_CATEGORIES = ['header_footer', 'page_number', 'url', 'footnote_marker', 'footnote_body', 'caption', 'toc',
  'index', 'front_matter', 'citation', 'glued_marker', 'numbering', 'abbreviation'];

/** Clean-up (skip and reword marks). AI runs on the reader server; the browser holds no keys. */
export const CleanSettings = z.object({
  /** Reading uses accepted marks: skip and reword. */
  apply: z.boolean().catch(true),
  categories: z.array(z.string()).catch(DEFAULT_CLEAN_CATEGORIES),
  instructions: z.string().catch('back matter for reference: glossary, further reading / bibliography, notes'),
  /** AI profile id on the server ('' = rules only). */
  profile: z.string().catch(''),
  /** Second-opinion reviewer profile ('' = none). */
  reviewer: z.string().catch(''),
  /** The prompt for cleaning with the user's own AI chat (packages/ai external.ts). */
  chat: z.object({
    preset: z.enum(['minimal', 'standard', 'spoken', 'custom']).catch('standard'),
    /** category → skip | say | keep; empty = the preset's. */
    actions: z.record(z.string(), z.enum(['skip', 'say', 'keep'])).catch({}),
    instructions: z.string().catch(''),
  }).catch({ preset: 'standard', actions: {}, instructions: '' }),
});

export const Settings = z.object({
  version: z.literal(SETTINGS_VERSION).catch(SETTINGS_VERSION),
  reader: ReaderSettings.catch(ReaderSettings.parse({})),
  voice: VoiceSettings.catch(VoiceSettings.parse({})),
  page: PageSettings.catch(PageSettings.parse({})),
  clean: CleanSettings.catch(CleanSettings.parse({})),
});

export type Settings = z.infer<typeof Settings>;
export type ReaderSettings = z.infer<typeof ReaderSettings>;
export type VoiceSettingsT = z.infer<typeof VoiceSettings>;
export type PageSettings = z.infer<typeof PageSettings>;
export type CleanSettings = z.infer<typeof CleanSettings>;
export type CustomTheme = z.infer<typeof CustomTheme>;

/** Recursive partial: the shape of a settings layer (device, per-book). */
export type SettingsLayer = { [K in keyof Settings]?: Partial<Settings[K]> };

export function defaultSettings(): Settings {
  return Settings.parse({});
}

/** Parse anything into valid settings, keeping every valid value. */
export function parseSettings(raw: unknown): Settings {
  const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const reader = { ...(obj.reader as Record<string, unknown>) };
  // before fixation styles: pivot on/off
  if (reader.fixation === undefined && reader.pivot === false) reader.fixation = 'plain';
  // before several custom themes: one, chosen as 'custom'
  if (reader.customThemes === undefined && reader.customTheme && typeof reader.customTheme === 'object') {
    reader.customThemes = [{ ...reader.customTheme, id: 'custom', name: 'My theme' }];
  }
  const s = Settings.parse({
    version: SETTINGS_VERSION,
    reader,
    voice: { ...(obj.voice as object) },
    page: { ...(obj.page as object) },
    clean: { ...(obj.clean as object) },
  });
  const r = s.reader;
  if (!(THEME_PRESETS as readonly string[]).includes(r.theme) && !r.customThemes.some((t) => t.id === r.theme)) r.theme = 'system';
  return s;
}

/** Apply layers in order (later wins). */
export function resolveSettings(base: Settings, ...layers: (SettingsLayer | undefined)[]): Settings {
  const out: Settings = structuredClone(base);
  for (const layer of layers) {
    if (!layer) continue;
    for (const k of ['reader', 'voice', 'page', 'clean'] as const) {
      if (layer[k]) Object.assign(out[k], layer[k]);
    }
  }
  return parseSettings(out);
}

/* User settings: one schema shared by the web app and (later) the server's sync.
 *
 * Settings are layered: defaults → device profile → user → per-book overrides.
 * Phase 1 stores the user layer in localStorage; per-book and device layers use the
 * same partial shape, so they can be added without a migration. Parsing is lenient:
 * unknown keys are dropped and invalid values fall back to defaults, so an old or
 * hand-edited store never breaks the app. */
import { z } from 'zod';

export const SETTINGS_VERSION = 1;

export const ReaderSettings = z.object({
  wpm: z.number().min(50).max(2000).catch(300),
  /** Linger on punctuation, paragraphs and long words. */
  smart: z.boolean().catch(true),
  /** Ease in over the first few words after play. */
  ramp: z.boolean().catch(true),
  /** Highlight the focus letter. */
  pivot: z.boolean().catch(true),
  /** RSVP word size in px. */
  size: z.number().min(20).max(160).catch(64),
  font: z.enum(['serif', 'sans', 'mono', 'dyslexic']).catch('serif'),
  theme: z.enum(['system', 'light', 'dark']).catch('system'),
  keepAwake: z.boolean().catch(true),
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
  /** Address of the self-hosted voice server (workers/voice); the dev server proxies /voice-api. */
  serverUrl: z.string().catch('/voice-api'),
  /** Shift words earlier (+) or later (−), ms: output latency the browser doesn't report (Bluetooth). */
  syncMs: z.number().min(-500).max(500).catch(0),
});

export const PageSettings = z.object({
  look: z.enum(['auto', 'paper', 'sepia', 'night']).catch('auto'),
  zoom: z.number().min(0.5).max(3).catch(1),
});

/** Categories on by default: tuned in skip_marker (README, "Recommended settings"). */
export const DEFAULT_CLEAN_CATEGORIES = ['header_footer', 'page_number', 'url', 'footnote_marker', 'footnote_body', 'caption', 'toc',
  'index', 'front_matter', 'citation', 'glued_marker', 'numbering', 'abbreviation'];

/** AI clean-up (skip and reword marks). Keys and the server token are secrets kept apart from settings. */
export const CleanSettings = z.object({
  /** Reading uses accepted marks: skip and reword. */
  apply: z.boolean().catch(true),
  /** Run the free rules pass when a book is opened for the first time. */
  autoRules: z.boolean().catch(true),
  categories: z.array(z.string()).catch(DEFAULT_CLEAN_CATEGORIES),
  instructions: z.string().catch('back matter for reference: glossary, further reading / bibliography, notes'),
  /** AI profile id ('' = rules only). */
  profile: z.string().catch(''),
  /** Second-opinion reviewer profile ('' = none). */
  reviewer: z.string().catch(''),
  /** The reader server (apps/server); the dev server proxies /api to it. */
  serverUrl: z.string().catch('/api'),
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

/** Recursive partial: the shape of a settings layer (device, per-book). */
export type SettingsLayer = { [K in keyof Settings]?: Partial<Settings[K]> };

export function defaultSettings(): Settings {
  return Settings.parse({});
}

/** Parse anything into valid settings, keeping every valid value. */
export function parseSettings(raw: unknown): Settings {
  const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return Settings.parse({
    version: SETTINGS_VERSION,
    reader: { ...(obj.reader as object) },
    voice: { ...(obj.voice as object) },
    page: { ...(obj.page as object) },
    clean: { ...(obj.clean as object) },
  });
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

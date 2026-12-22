/* Command registry and keymap. Every action the user can take is a command with an
 * id; keys map to command ids. The palette, menus and shortcuts all go through
 * here, so panels added later just register their commands. Default keys are the
 * prototype's shortcuts; user overrides are stored by command id. */

export interface Command {
  id: string;
  title: string;
  /** Group label in the palette. */
  category: string;
  run(): void;
  /** Only offered/handled when true (e.g. a book is open). */
  when?(): boolean;
}

/** Key strings: e.key with modifiers, e.g. "Space", "Shift+ArrowUp", "Mod+k", "[". */
const DEFAULT_KEYS: Record<string, string[]> = {
  'player.toggle': ['Space'],
  'player.faster': ['ArrowUp'],
  'player.slower': ['ArrowDown'],
  'player.faster100': ['Shift+ArrowUp'],
  'player.slower100': ['Shift+ArrowDown'],
  'nav.prevWord': ['ArrowLeft'],
  'nav.nextWord': ['ArrowRight'],
  'nav.prevSentence': ['Shift+ArrowLeft'],
  'nav.nextSentence': ['Shift+ArrowRight'],
  'nav.prevParagraph': [',', '<'],
  'nav.nextParagraph': ['.', '>'],
  'nav.prevChapter': ['[', '{'],
  'nav.nextChapter': [']', '}'],
  'nav.chapterStart': ['Home'],
  'nav.bookEnd': ['End'],
  'nav.rewind': ['r'],
  'voice.toggle': ['v'],
  'view.smallerWord': ['-', '_'],
  'view.largerWord': ['=', '+'],
  'view.fullscreen': ['f'],
  'panel.library': ['h'],
  'panel.chapters': ['t'],
  'panel.original': ['p'],
  'panel.lab': ['l'],
  'view.controlsBar': ['Mod+j'],
  'view.sidebar': ['Mod+b'],
  'settings.open': ['Mod+,'],
  'view.scroll': ['g'],
  'view.chunks': ['c'],
  'palette.open': ['Mod+k', 'Mod+Shift+p'],
  'help.shortcuts': ['?'],
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`player.wpm${(i + 1) * 100}`, [String(i + 1)]])),
};

const OVERRIDES_KEY = 'reader:keymap';
const commands = new Map<string, Command>();
let keymap: Record<string, string[]> = loadKeymap();
let index = buildIndex();

function loadKeymap(): Record<string, string[]> {
  let overrides: Record<string, string[]> = {};
  try { overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || '{}'); } catch { /* ignore */ }
  return { ...DEFAULT_KEYS, ...overrides };
}

function buildIndex(): Map<string, string> {
  const m = new Map<string, string>();
  for (const [id, keys] of Object.entries(keymap)) for (const k of keys) m.set(k, id);
  return m;
}

export function registerCommands(list: Command[]): () => void {
  for (const c of list) commands.set(c.id, c);
  return () => { for (const c of list) if (commands.get(c.id) === c) commands.delete(c.id); };
}

export function allCommands(): Command[] {
  return [...commands.values()].filter((c) => !c.when || c.when());
}

export function keysFor(id: string): string[] { return keymap[id] || []; }

export function setKeys(id: string, keys: string[]) {
  let overrides: Record<string, string[]> = {};
  try { overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || '{}'); } catch { /* ignore */ }
  overrides[id] = keys;
  try { localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides)); } catch { /* ignore */ }
  keymap = loadKeymap();
  index = buildIndex();
}

export function runCommand(id: string): boolean {
  const c = commands.get(id);
  if (!c || (c.when && !c.when())) return false;
  c.run();
  return true;
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** Normalize a keyboard event to a key string. Shift is implied for printable symbols. */
export function keyString(e: KeyboardEvent): string {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  let key = e.key === ' ' ? 'Space' : e.key;
  if (key.length === 1) key = key.toLowerCase() === key.toUpperCase() ? key : key.toLowerCase();
  const parts: string[] = [];
  if (mod) parts.push('Mod');
  if (e.altKey) parts.push('Alt');
  // Shift matters for named keys and letters with Mod; symbols like "?" already include it
  if (e.shiftKey && (key.length > 1 || mod)) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

export function displayKey(k: string): string {
  return k.replace('Mod', isMac ? '⌘' : 'Ctrl').replace('Shift', isMac ? '⇧' : 'Shift').replace('ArrowUp', '↑').replace('ArrowDown', '↓')
    .replace('ArrowLeft', '←').replace('ArrowRight', '→').replace(/(^|\+)[a-z]$/, (x) => x.toUpperCase()).replace(/\+(?!$)/g, isMac ? '' : '+'); // joins, not a final "+" key
}

/** Handle a keydown from the app or from the page-view frame. Returns true if handled. */
export function handleKey(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  const k = keyString(e);
  const editable = t && t.matches && t.matches('input[type="number"], input[type="text"], input[type="search"], input:not([type]), select, [role="listbox"], textarea, [contenteditable="true"]');
  if (editable && !k.startsWith('Mod+')) {
    if (e.key === 'Escape' || e.key === 'Enter') { if (t.matches('input[type="number"], select')) t.blur(); }
    return false;
  }
  if (!k.startsWith('Mod+') && (e.ctrlKey || e.metaKey) ) return false;
  // inside an options popover, keys work its controls (arrows move a slider), not the reader
  if (!k.startsWith('Mod+') && t && t.closest && t.closest('.options-pop')) return false;
  // let buttons and checkboxes keep native Space/Enter activation
  if ((k === 'Space' || k === 'Enter') && t && t.matches && t.matches('button, input[type="checkbox"], [role="tab"]')) return false;
  const id = index.get(k);
  if (!id) return false;
  if (!runCommand(id)) return false;
  e.preventDefault();
  return true;
}

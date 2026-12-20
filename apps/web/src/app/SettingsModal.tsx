/* Settings: the app-wide preferences, in an overlay like VS Code's (⌘/Ctrl+,), with a search box
 * and a list of sections. Settings that belong to one thing live with it instead, and Settings
 * points to them (searching for any of them finds the pointer):
 *  - how words are shown: the Focal Reader's ⚙; how the pace flexes: ⚙ by the pace in the controls;
 *  - read aloud: the Voice view; a new recording's voice, speed and quality: Recording;
 *  - applying a clean-up and the AI status: Clean-up; the page's colour and text size: Original. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  choosePreset, deletePreset, isPanelOpen, resetLayout, saveCurrentAsPreset, setControlsBar, setFullSpan, showPanel, useWorkspace, type FullSpan,
} from './workspace';
import { Find, openOptions, Query, Row, useDetails, inPopover } from './settingsUi';
import { customById, customColors, isDark, paletteColors, PALETTES, recordColor, THEME_COLORS, THEMES, undoColor, useColorUndo } from './themes';
import type { CustomTheme } from '@reader/shared';
import { toast } from '../state/reader';
import { useSettings } from '../state/settings';
import { scrollToVoiceSettings } from '../panels/VoicePanel';
import { Icon } from '../panels/icons';
import { Select } from './Select';

/** Which bar spans the window. */
function SpanRow() {
  const span = useWorkspace((s) => s.fullSpan);
  return (
    <Row label="Which bar spans the window" keywords="layout side bar controls bar bottom height width span"
      note={span === 'side' ? 'The side bar runs the full height of the window; the controls bar sits under the layout only.' : 'The controls bar runs the full width of the window, under the side bar too.'}>
      <Select value={span} aria-label="Which bar spans the window" onChange={(e) => setFullSpan(e.target.value as FullSpan)}>
        <option value="side">Side bar (full height)</option>
        <option value="controls">Controls bar (full width)</option>
      </Select>
    </Row>
  );
}

/** Explanations and diagnostics across the app: off by default; also the ⓘ in the side bar. */
function DetailsRow() {
  const on = useSettings((s) => s.settings.reader.showDetails);
  const set = useSettings((s) => s.set);
  return (
    <Row label="Show explanations" keywords="help hints notes details tips diagnostics advanced info"
      note="Short tips under settings. Also the ⓘ button at the top of the side bar.">
      <input type="checkbox" checked={on} onChange={(e) => set('reader', { showDetails: e.target.checked })} />
    </Row>
  );
}

/** Technical options across the app: the Voice view's Advanced section, and developer exports in Clean-up. */
function AdvancedRow() {
  const on = useSettings((s) => s.settings.reader.advanced);
  const set = useSettings((s) => s.set);
  return (
    <Row label="Show advanced options" keywords="advanced technical engine diagnostics device troubleshooting log developer export text blocks"
      note="Technical voice settings, device details and troubleshooting tools, in the Voice view.">
      <input type="checkbox" checked={on} onChange={(e) => set('reader', { advanced: e.target.checked })} />
    </Row>
  );
}

/** Theme picker, and the editor for the user's own themes. */
function ThemeRows() {
  const r = useSettings((s) => s.settings.reader);
  const set = useSettings((s) => s.set);
  const list = r.customThemes;
  const custom = customById(r);
  const palettes = useMemo(() => Object.fromEntries(PALETTES.map((p) => [p.id, paletteColors(p.id)])), []);

  const undoStacks = useColorUndo((s) => s.stacks);
  const update = (patch: Partial<CustomTheme>) =>
    set('reader', { customThemes: list.map((t) => (t.id === custom?.id ? { ...t, ...patch } : t)) });
  /** Change colours, keeping each changed one's old value for its undo button. */
  const setColors = (next: Record<string, string>, patch: Partial<CustomTheme> = {}) => {
    if (!custom) return;
    for (const [k] of THEME_COLORS) if (next[k] !== custom.colors[k]) recordColor(`${custom.id}:${k}`, custom.colors[k]);
    update({ ...patch, colors: next });
  };
  const undo = (k: string) => {
    const prev = custom && undoColor(`${custom.id}:${k}`);
    if (!prev) return;
    const { [k]: _, ...rest } = custom.colors;
    update({ colors: prev.value ? { ...rest, [k]: prev.value } : rest });
  };
  /** A new theme with the colours on screen now: from a premade theme, or a copy of a custom one. */
  const create = () => {
    const from = custom ? `${custom.name} copy` : `My ${THEMES.find((t) => t.id === r.theme)?.name ?? 'theme'}`;
    let name = from;
    for (let n = 2; list.some((t) => t.name === name); n++) name = `${from} ${n}`;
    const dark = isDark(r);
    const t: CustomTheme = { id: `t${Date.now().toString(36)}`, name, dark, colors: custom ? customColors(custom) : palettes[document.documentElement.dataset.palette ?? 'light'] };
    set('reader', { customThemes: [...list, t], theme: t.id });
  };
  const remove = () => {
    if (!custom || !confirm(`Delete the theme “${custom.name || 'Untitled'}”?`)) return;
    set('reader', { customThemes: list.filter((t) => t.id !== custom.id), theme: custom.dark ? 'dark' : 'light' });
  };
  const colors = custom && customColors(custom);

  return (
    <>
      <Row label="Theme" keywords="colours colors appearance light dark sepia contrast dusk black oled custom palette my themes">
        <Select value={r.theme} onChange={(e) => (e.target.value === NEW ? create() : set('reader', { theme: e.target.value }))}>
          <optgroup label="Premade">
            {THEMES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </optgroup>
          {list.length > 0 && (
            <optgroup label="Your themes">
              {list.map((t) => <option key={t.id} value={t.id}>{t.name || 'Untitled'}</option>)}
            </optgroup>
          )}
          <option value={NEW}>New theme from this one…</option>
        </Select>
      </Row>
      {!custom || !colors ? (
        <Find text="customize theme colours colors custom new my themes">
          <div className="row-btns"><button className="btn" onClick={create}>Customize these colours…</button></div>
        </Find>
      ) : (
        <>
          <Row label="Name" keywords="custom theme rename">
            <input type="text" value={custom.name} placeholder="Untitled" maxLength={60} onChange={(e) => update({ name: e.target.value })} />
          </Row>
          <Row label="Dark base" note="Shadows, scrollbars and form controls for a dark background, and where unset colours come from." keywords="custom theme">
            <input type="checkbox" checked={custom.dark} onChange={(e) => update({ dark: e.target.checked })} />
          </Row>
          <Find text={`custom theme colours colors reset ${THEME_COLORS.map(([, n]) => n).join(' ')}`}>
            <div className="theme-colors">
              {THEME_COLORS.map(([k, name]) => (
                <div key={k} className="theme-color">
                  <label>
                    <input type="color" value={colors[k]} onChange={(e) => setColors({ ...custom.colors, [k]: e.target.value })} />
                    {name}
                  </label>
                  <button className="icon-btn small" disabled={!undoStacks[`${custom.id}:${k}`]?.length}
                    title={`Undo ${name.toLowerCase()} change`} aria-label={`Undo ${name.toLowerCase()} change`} onClick={() => undo(k)}>
                    <Icon name="reset" />
                  </button>
                </div>
              ))}
            </div>
            <div className="row-btns">
              <Select value="" aria-label="Reset every colour to a premade theme’s"
                onChange={(e) => setColors(palettes[e.target.value], { dark: !!THEMES.find((t) => t.id === e.target.value)?.dark })}>
                <option value="" disabled hidden>Reset all colours to…</option>
                {PALETTES.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
              <button className="btn" onClick={create}>Duplicate</button>
              <button className="btn" onClick={remove}>Delete theme</button>
            </div>
          </Find>
        </>
      )}
    </>
  );
}

/** The theme menu's entry that makes a new theme. */
const NEW = '\u0000new';

const SECTIONS = [
  ['appearance', 'Appearance'], ['reading', 'Reading'], ['voice', 'Read aloud'], ['workspace', 'Workspace'], ['advanced', 'Advanced'],
] as const;

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return <section data-section={id}><h3>{title}</h3>{children}</section>;
}

/** A pointer to settings that live with what they change: found by searching for any of them. */
function MovedTo({ label, note, keywords, action, go }: { label: string; note: string; keywords: string; action: string; go: () => void }) {
  const details = useDetails();
  return (
    <Find text={`${label} ${note} ${keywords}`}>
      <div className="row col stack moved-to">
        <span>{label}{details && <small>{note}</small>}</span>
        <div className="row-btns"><button className="btn" onClick={go}>{action}</button></div>
      </div>
    </Find>
  );
}

function SettingsBody({ onClose }: { onClose: () => void }) {
  const presets = useWorkspace((s) => s.presets);
  const active = useWorkspace((s) => s.activePreset);

  const focal = () => { onClose(); showPanel('focal'); openOptions('focal'); };
  const pacing = () => {
    onClose();
    if (!isPanelOpen('controls')) setControlsBar(true);
    openOptions('pacing');
  };
  const voice = () => { onClose(); scrollToVoiceSettings(); };

  return (
    <>
      <Section id="appearance" title="Appearance">
        <ThemeRows />
        <DetailsRow />
      </Section>

      <Section id="reading" title="Reading">
        <MovedTo label="Focal Reader options" action="Open Focal Reader options" go={focal}
          note="View, word style, words at a time, size and typeface. On the Focal Reader, under ⚙."
          keywords="view guided scroll rsvp word style focus letter pivot bold plain chunks words at a time commas phrase size typeface font serif sans mono dyslexic" />
        <MovedTo label="Pacing options" action="Open pacing options" go={pacing}
          note="Smart pauses, slow start, speed training and keeping the screen awake. Under ⚙ next to the pace."
          keywords="smart pauses punctuation long words rare words rarity slow start ease ramp speed training wpm keep screen awake wake lock" />
      </Section>

      <Section id="voice" title="Read aloud">
        <MovedTo label="Voice settings" action="Open voice settings" go={voice}
          note="Voice, speed, pauses, sync and performance. In the Voice view."
          keywords="read aloud natural voice kokoro engine speed-up split pauses sentences sync bluetooth auto-match pace memory unload idle cpu threads recording pace gentle balanced full busy load gpu reset troubleshooting log" />
      </Section>

      <Section id="workspace" title="Workspace">
        <SpanRow />
        <Find text="workspace layout presets save reset delete">
        <div className="preset-list">
          {presets.map((p) => (
            <div key={p.name} className={'preset' + (p.name === active ? ' active' : '')}>
              <button className="btn" title={p.description} onClick={() => choosePreset(p.name)}>{p.name}</button>
              {!p.builtIn && <button className="icon-btn small" title="Delete preset" aria-label={`Delete preset ${p.name}`} onClick={() => deletePreset(p.name)}><Icon name="trash" /></button>}
            </div>
          ))}
        </div>
        <div className="row-btns">
          <button className="btn" onClick={() => {
            const name = prompt('Name this layout preset:', active && !presets.find((p) => p.name === active)?.builtIn ? active : 'My layout');
            if (name) { saveCurrentAsPreset(name); toast(`Saved preset “${name}”`, 1400); }
          }}>Save current layout as preset…</button>
          <button className="btn" onClick={resetLayout}>Reset layout</button>
        </div>
        </Find>
      </Section>

      <Section id="advanced" title="Advanced">
        <AdvancedRow />
      </Section>
    </>
  );
}

/** The settings overlay: search at the top, sections on the left (jump to one), settings on the right. */
export function SettingsModal({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [current, setCurrent] = useState<string>(SECTIONS[0][0]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [shown, setShown] = useState<string[]>(SECTIONS.map((x) => x[0]));
  const spacerRef = useRef<HTMLDivElement>(null);

  // room below the last section, so jumping to any section can bring it to the top
  useEffect(() => {
    const body = bodyRef.current, spacer = spacerRef.current;
    if (!body || !spacer) return;
    const fit = () => {
      const visible = [...body.querySelectorAll<HTMLElement>('section[data-section]')].filter((el) => el.offsetHeight > 0);
      const last = visible[visible.length - 1];
      spacer.style.height = last ? Math.max(0, body.clientHeight - last.offsetHeight - 16) + 'px' : '0px';
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(body);
    for (const el of body.querySelectorAll('section[data-section]')) ro.observe(el);
    return () => ro.disconnect();
  }, [query]);

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !inPopover(e)) {
        e.preventDefault(); e.stopPropagation();
        if (query && document.activeElement === inputRef.current) setQuery(''); else onClose();
      }
    };
    window.addEventListener('keydown', fn, true);
    return () => window.removeEventListener('keydown', fn, true);
  }, [onClose, query]);

  // which sections have anything left after the search (the list hides the empty ones); before
  // paint, so the list never lags the results
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const ids = [...body.querySelectorAll<HTMLElement>('section[data-section]')].filter((el) => el.querySelector('.row, .preset-list')).map((el) => el.dataset.section!);
    setShown(ids);
    setCurrent(ids[0] ?? SECTIONS[0][0]);
    body.scrollTop = 0;
  }, [query]);

  const onScroll = () => {
    const body = bodyRef.current!;
    let at: string = shown[0] ?? SECTIONS[0][0];
    // sections are measured from the top of the scrolling body (it's positioned); hidden ones are skipped
    for (const el of body.querySelectorAll<HTMLElement>('section[data-section]')) if (el.offsetHeight > 0 && el.offsetTop <= body.scrollTop + 24) at = el.dataset.section!;
    setCurrent(at);
  };
  const jump = (id: string) => {
    const body = bodyRef.current!;
    const el = body.querySelector<HTMLElement>(`section[data-section="${id}"]`);
    if (el) body.scrollTo({ top: el.offsetTop - 8 });
    setCurrent(id);
  };

  return (
    <div className="modal settings-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="settings-modal" role="dialog" aria-modal="true" aria-label="Settings">
        <div className="settings-top">
          <Icon name="settings" />
          <input ref={inputRef} type="search" placeholder="Search settings" aria-label="Search settings" value={query} spellCheck={false}
            onChange={(e) => setQuery(e.target.value)} />
          <button className="icon-btn" onClick={onClose} aria-label="Close settings" title="Close (Esc)"><Icon name="close" /></button>
        </div>
        <div className="settings-main">
          <nav className="settings-nav" aria-label="Settings sections">
            {SECTIONS.filter(([id]) => shown.includes(id)).map(([id, title]) => (
              <button key={id} className={current === id ? 'on' : ''} onClick={() => jump(id)}>{title}</button>
            ))}
          </nav>
          <div className="settings settings-body" ref={bodyRef} onScroll={onScroll}>
            <Query.Provider value={query}><SettingsBody onClose={onClose} /></Query.Provider>
            {!shown.length && <p className="panel-empty">No settings match “{query}”.</p>}
            <div ref={spacerRef} aria-hidden="true" />
          </div>
        </div>
      </div>
    </div>
  );
}

/* Settings: the app-wide preferences, in an overlay like VS Code's (⌘/Ctrl+,), with a search box
 * and a list of sections. Settings that belong to one thing live with it instead, and Settings
 * points to them (searching for any of them finds the pointer):
 *  - how words are shown: the Focal Reader's ⚙; how the pace flexes: ⚙ by the pace in the controls;
 *  - read aloud: the Voice view; a new recording's voice, speed and quality: Recording;
 *  - applying a clean-up and the AI status: Clean-up; the page's colour and text size: Original. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  applyPreset, deletePreset, isPanelOpen, resetLayout, saveCurrentAsPreset, setControlsBar, setFullSpan, showPanel, useWorkspace, type FullSpan,
} from './workspace';
import { Find, openOptions, Query, Row } from './settingsUi';
import { currentColors, isDark, THEME_COLORS, THEMES, type ThemeId } from './themes';
import { toast } from '../state/reader';
import { useSettings } from '../state/settings';
import { scrollToVoiceSettings } from '../panels/VoicePanel';
import { Icon } from '../panels/icons';

/** Which bar spans the window. */
function SpanRow() {
  const span = useWorkspace((s) => s.fullSpan);
  return (
    <Row label="Full-height side bar or full-width controls" col keywords="layout side bar controls bar bottom height width span"
      note={span === 'side' ? 'The side bar runs the full height of the window; the controls bar sits under the layout only.' : 'The controls bar runs the full width of the window, under the side bar too.'}>
      <select value={span} aria-label="Which bar spans the window" onChange={(e) => setFullSpan(e.target.value as FullSpan)}>
        <option value="side">Side bar takes the full height</option>
        <option value="controls">Controls bar takes the full width</option>
      </select>
    </Row>
  );
}

/** Theme picker, and the colour editor for the custom theme. */
function ThemeRows() {
  const r = useSettings((s) => s.settings.reader);
  const set = useSettings((s) => s.set);
  const custom = r.customTheme;
  const shown = r.theme === 'custom' ? currentColors() : {}; // colours not set yet show the base's
  const pick = (theme: ThemeId) => {
    // a first custom theme starts from the colours on screen
    if (theme === 'custom' && !Object.keys(custom.colors).length) set('reader', { customTheme: { dark: isDark(r), colors: currentColors() } });
    set('reader', { theme });
  };
  const copyToCustom = () => {
    if (Object.keys(custom.colors).length && !confirm('Replace your custom colours with this theme’s?')) return;
    set('reader', { theme: 'custom', customTheme: { dark: isDark(r), colors: currentColors() } });
  };
  return (
    <>
      <Row label="Theme" col keywords="colours colors appearance light dark sepia contrast dusk black oled custom palette">
        <select value={r.theme} onChange={(e) => pick(e.target.value as ThemeId)}>
          {THEMES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </Row>
      {r.theme !== 'custom' ? (
        <Find text="customize theme colours colors custom">
          <div className="row-btns"><button className="btn" onClick={copyToCustom}>Customize these colours…</button></div>
        </Find>
      ) : (
        <>
          <Row label="Dark base" note="Shadows, scrollbars and form controls for a dark background." keywords="custom theme">
            <input type="checkbox" checked={custom.dark} onChange={(e) => set('reader', { customTheme: { ...custom, dark: e.target.checked } })} />
          </Row>
          <Find text={`custom theme colours colors ${THEME_COLORS.map(([, n]) => n).join(' ')}`}>
            <div className="theme-colors">
              {THEME_COLORS.map(([k, name]) => (
                <label key={k}>
                  <input type="color" value={custom.colors[k] ?? shown[k] ?? '#000000'}
                    onChange={(e) => set('reader', { customTheme: { ...custom, colors: { ...custom.colors, [k]: e.target.value } } })} />
                  {name}
                </label>
              ))}
            </div>
          </Find>
        </>
      )}
    </>
  );
}

const SECTIONS = [
  ['appearance', 'Appearance'], ['reading', 'Reading'], ['voice', 'Read aloud'], ['workspace', 'Workspace'],
] as const;

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return <section data-section={id}><h3>{title}</h3>{children}</section>;
}

/** A pointer to settings that live with what they change: found by searching for any of them. */
function MovedTo({ label, note, keywords, action, go }: { label: string; note: string; keywords: string; action: string; go: () => void }) {
  return (
    <Find text={`${label} ${note} ${keywords}`}>
      <div className="row col stack moved-to">
        <span>{label}<small>{note}</small></span>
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
      </Section>

      <Section id="reading" title="Reading">
        <MovedTo label="Focal Reader options" action="Open Focal Reader options" go={focal}
          note="How words are shown: view, word style, words at a time, word size and typeface. On the Focal Reader, under ⚙."
          keywords="view guided scroll rsvp word style focus letter pivot bold plain chunks words at a time commas phrase size typeface font serif sans mono dyslexic" />
        <MovedTo label="Pacing options" action="Open pacing options" go={pacing}
          note="How the pace flexes from word to word, slow start, speed training and keeping the screen awake. In the controls, under ⚙ next to the pace."
          keywords="smart pauses punctuation long words rare words rarity slow start ease ramp speed training wpm keep screen awake wake lock" />
      </Section>

      <Section id="voice" title="Read aloud">
        <MovedTo label="Voice settings" action="Open voice settings" go={voice}
          note="The voice engine, voice, speed-up, pauses, sync and auto-match, and what the voice may use (memory, CPU threads, recording pace). In the Voice view, with its status and speed."
          keywords="read aloud natural voice kokoro engine speed-up split pauses sentences sync bluetooth auto-match pace memory unload idle cpu threads recording pace gentle balanced full busy load gpu reset troubleshooting log" />
      </Section>

      <Section id="workspace" title="Workspace">
        <SpanRow />
        <Find text="workspace layout presets save reset delete">
        <div className="preset-list">
          {presets.map((p) => (
            <div key={p.name} className={'preset' + (p.name === active ? ' active' : '')}>
              <button className="btn" title={p.description} onClick={() => applyPreset(p.name)}>{p.name}</button>
              {!p.builtIn && <button className="icon-btn small" title="Delete preset" aria-label={`Delete preset ${p.name}`} onClick={() => deletePreset(p.name)}><Icon name="close" /></button>}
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
      if (e.key === 'Escape') {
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

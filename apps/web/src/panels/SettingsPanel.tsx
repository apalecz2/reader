/* Settings: reading, voice and page options, plus workspace presets. */
import { useEffect, useState } from 'react';
import type { VoiceOption } from '@reader/voice';
import { applyPreset, deletePreset, saveCurrentAsPreset, useWorkspace } from '../app/workspace';
import * as player from '../player/player';
import { toast } from '../state/reader';
import { useSettings } from '../state/settings';

function Row({ label, note, children, col }: { label: string; note?: string; children: React.ReactNode; col?: boolean }) {
  return (
    <label className={'row' + (col ? ' col' : '')}>
      <span>{label}{note && <small>{note}</small>}</span>
      {children}
    </label>
  );
}

export function SettingsPanel() {
  const { settings, set } = useSettings();
  const r = settings.reader, v = settings.voice;
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const presets = useWorkspace((s) => s.presets);
  const active = useWorkspace((s) => s.activePreset);

  useEffect(() => {
    const engine = player.currentEngine();
    const load = () => setVoices(engine.voices());
    load();
    return engine.onVoicesChanged(load);
  }, [v.engine]);

  const setVoice = (patch: Partial<typeof v>) => { set('voice', patch); player.voiceSettingsChanged(); };

  const copyLog = async () => {
    const text = player.currentEngine().report();
    try { await navigator.clipboard.writeText(text); toast('Speech log copied to the clipboard', 1800); } catch { console.log(text); toast('Could not copy — see the browser console', 2500); }
  };

  return (
    <div className="settings">
      <section>
        <h3>Reading</h3>
        <Row label="Smart pauses" note="Linger on punctuation, paragraphs & long words">
          <input type="checkbox" checked={r.smart} onChange={(e) => set('reader', { smart: e.target.checked })} />
        </Row>
        <Row label="Slow start" note="Ease in over the first few words after play">
          <input type="checkbox" checked={r.ramp} onChange={(e) => set('reader', { ramp: e.target.checked })} />
        </Row>
        <Row label="Highlight focus letter">
          <input type="checkbox" checked={r.pivot} onChange={(e) => set('reader', { pivot: e.target.checked })} />
        </Row>
        <Row label="Keep screen awake" note={player.wakeLockSupported() ? 'Stops the display sleeping while playing' : 'Not supported in this browser'}>
          <input type="checkbox" checked={r.keepAwake} disabled={!player.wakeLockSupported()} onChange={(e) => set('reader', { keepAwake: e.target.checked })} />
        </Row>
        <Row label={`Word size ${r.size}px`} col>
          <input type="range" min={28} max={120} step={2} value={r.size} onChange={(e) => set('reader', { size: +e.target.value })} />
        </Row>
        <Row label="Typeface" col>
          <select value={r.font} onChange={(e) => set('reader', { font: e.target.value as typeof r.font })}>
            <option value="serif">Serif</option>
            <option value="sans">Sans-serif</option>
            <option value="mono">Monospace</option>
            <option value="dyslexic">Dyslexia-friendly (if installed)</option>
          </select>
        </Row>
        <Row label="Theme" col>
          <select value={r.theme} onChange={(e) => set('reader', { theme: e.target.value as typeof r.theme })}>
            <option value="system">Match system</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </Row>
      </section>

      <section>
        <h3>Read aloud</h3>
        <Row label="Read aloud" note="Speech sets the pace; words follow the voice">
          <input type="checkbox" checked={v.enabled} onChange={(e) => player.setVoiceEnabled(e.target.checked)} />
        </Row>
        <Row label="Voice engine" col note="Natural (Kokoro) voices arrive after the browser voice spike">
          <select value={v.engine} onChange={(e) => setVoice({ engine: e.target.value })}>
            <option value="auto">Automatic</option>
            {player.voiceEngines().map((e) => <option key={e.id} value={e.id} disabled={!e.capabilities().available}>{e.label}</option>)}
          </select>
        </Row>
        <Row label="Voice" col>
          <select value={voices.some((o) => o.id === v.voice) ? v.voice : ''} onChange={(e) => setVoice({ voice: e.target.value })}>
            <option value="">Automatic</option>
            {voices.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </Row>
        <Row label="Auto-match pace" note="Learns each voice’s real speed and sets it so the book averages your pace.">
          <input type="checkbox" checked={v.autoPace} onChange={(e) => setVoice({ autoPace: e.target.checked })} />
        </Row>
        <div className="row col stack">
          <span>Voice troubleshooting<small>If read aloud gets stuck or very slow, reset the voice. Copy the log to see what the speech engine did.</small></span>
          <div className="row-btns"><button className="btn" onClick={player.resetVoice}>Reset voice</button><button className="btn" onClick={copyLog}>Copy speech log</button></div>
        </div>
      </section>

      <section>
        <h3>Workspace</h3>
        <div className="preset-list">
          {presets.map((p) => (
            <div key={p.name} className={'preset' + (p.name === active ? ' active' : '')}>
              <button className="btn" onClick={() => applyPreset(p.name)}>{p.name}</button>
              {!p.builtIn && <button className="icon-btn small" title="Delete preset" onClick={() => deletePreset(p.name)}>×</button>}
            </div>
          ))}
        </div>
        <div className="row-btns">
          <button className="btn" onClick={() => {
            const name = prompt('Name this layout preset:', active && !presets.find((p) => p.name === active)?.builtIn ? active : 'My layout');
            if (name) { saveCurrentAsPreset(name); toast(`Saved preset “${name}”`, 1400); }
          }}>Save current layout as preset…</button>
        </div>
      </section>
    </div>
  );
}

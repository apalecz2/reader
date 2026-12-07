/* Settings: reading, voice and page options, plus workspace presets. */
import { useEffect, useReducer, useState } from 'react';
import { KokoroVoice, rankVoices, SPLITS, type VoiceEngine, type VoiceOption } from '@reader/voice';
import { applyPreset, deletePreset, resetLayout, saveCurrentAsPreset, showPanel, useWorkspace } from '../app/workspace';
import * as player from '../player/player';
import { getSecrets, refreshServerProfiles, setSecrets, useClean } from '../state/clean';
import { toast } from '../state/reader';
import { useSettings } from '../state/settings';
import { autoReason, deviceProfile } from '../voice/engines';
import { describe, LoadBar } from '../voice/voiceStatus';
import { savedSupported, useSavedSpeech } from '../voice/savedSpeech';

function Row({ label, note, children, col }: { label: string; note?: string; children: React.ReactNode; col?: boolean }) {
  return (
    <label className={'row' + (col ? ' col' : '')}>
      <span>{label}{note && <small>{note}</small>}</span>
      {children}
    </label>
  );
}

/** State of a Kokoro engine: each loading step with progress, where it runs, how fast;
 * load or free the model by hand. */
function KokoroStatus({ engine }: { engine: KokoroVoice }) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => engine.onVoicesChanged(refresh), [engine]);
  const unloadAfterMin = useSettings((s) => s.settings.voice.unloadAfterMin);
  const st = describe(engine, unloadAfterMin);
  const info = engine.sources()[0].info;
  let text = st.line;
  if (st.phase === 'ready' && info.exactPhonemes === false) text += ' Pronunciation uses a stand-in espeak build for now, so a few words can sound slightly different from the server voice.';
  const backup = engine.sources().slice(1).find((b) => b.info.status === 'ready');
  if (backup && st.phase !== 'ready') text += ' Until then, the voice server reads aloud.';
  else if (backup) text += ' The voice server is the backup.';
  const device = st.where === 'device';
  return (
    <div className="row col stack voice-status">
      <span>Natural voice<small>{text}</small></span>
      {st.phase === 'loading' && <LoadBar value={st.progress} />}
      {device && st.phase === 'idle' && (
        <div className="row-btns"><button className="btn" onClick={() => void engine.prepare()}>{info.cached ? 'Load now' : 'Download now (325 MB)'}</button></div>
      )}
      {device && st.phase === 'ready' && (
        <div className="row-btns">
          <button className="btn" title="Frees about 2 GB of memory; the voice loads again (a few seconds) when you next read aloud"
            onClick={() => { player.pause(); engine.unload(); toast('Voice unloaded · memory freed', 1600); }}>Unload now</button>
        </div>
      )}
    </div>
  );
}

/** A secret field: shows whether it's set, never the value. */
function SecretRow({ label, note, value, onSave }: { label: string; note: string; value: string; onSave(v: string): void }) {
  const [draft, setDraft] = useState('');
  return (
    <Row label={label} col note={note}>
      <div className="secret">
        <input className="text" type="password" autoComplete="off" spellCheck={false} placeholder={value ? '•••••••• (saved)' : 'not set'}
          value={draft} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && draft.trim()) { onSave(draft.trim()); setDraft(''); } }} />
        <button className="btn" disabled={!draft.trim()} onClick={() => { onSave(draft.trim()); setDraft(''); }}>Save</button>
        {value && <button className="btn" onClick={() => onSave('')}>Remove</button>}
      </div>
    </Row>
  );
}

function AISection() {
  const { settings, set } = useSettings();
  const c = settings.clean;
  const serverStatus = useClean((s) => s.serverStatus);
  useClean((s) => s.secretsRev);
  const secrets = getSecrets();
  const key = (ref: string, v: string) => {
    const keys = { ...secrets.keys };
    if (v) keys[ref] = v; else delete keys[ref];
    setSecrets({ keys });
    toast(v ? 'Key saved in this browser' : 'Key removed', 1400);
  };
  return (
    <section>
      <h3>Clean-up &amp; AI</h3>
      <Row label="Skip accepted marks while reading" note="Off reads everything as printed">
        <input type="checkbox" checked={c.apply} onChange={(e) => set('clean', { apply: e.target.checked })} />
      </Row>
      <Row label="Run the free rules on new books" note="Page numbers, URLs and note markers, found without AI">
        <input type="checkbox" checked={c.autoRules} onChange={(e) => set('clean', { autoRules: e.target.checked })} />
      </Row>
      <SecretRow label="Anthropic API key" value={secrets.keys.anthropic ?? ''} onSave={(v) => key('anthropic', v)}
        note="For the Claude profiles that run in this browser. Stored only on this device and sent only to Anthropic." />
      <SecretRow label="Gemini API key" value={secrets.keys.gemini ?? ''} onSave={(v) => key('gemini', v)}
        note="For the Gemini profiles. Stored only on this device and sent only to Google." />
      <Row label="Reader server" col note={serverStatus || 'Runs AI jobs on your own server, including claude -p (npm run server).'}>
        <input className="text" defaultValue={c.serverUrl} spellCheck={false}
          onBlur={(e) => { const u = e.target.value.trim(); if (u !== c.serverUrl) set('clean', { serverUrl: u }); }} />
      </Row>
      <SecretRow label="Server owner token" value={secrets.serverToken} onSave={(v) => { setSecrets({ serverToken: v }); toast(v ? 'Token saved' : 'Token removed', 1200); }}
        note="READER_OWNER_TOKEN from the server's environment. Not needed when the server runs on this computer without one." />
      <div className="row-btns"><button className="btn" onClick={() => void refreshServerProfiles()}>Check server</button></div>
    </section>
  );
}

export function SettingsPanel() {
  const { settings, set } = useSettings();
  const r = settings.reader, v = settings.voice;
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const presets = useWorkspace((s) => s.presets);
  const active = useWorkspace((s) => s.activePreset);

  // The engine the settings select (Automatic resolved); re-render when its state changes.
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useSavedSpeech((s) => s.progress); // saved speech for the open book can change the engine
  const chosen: VoiceEngine = player.pickEngine();
  const savedEngine = chosen === player.engineSet().saved;
  const kokoro = chosen instanceof KokoroVoice ? chosen : null;
  useEffect(() => {
    const load = () => { setVoices(chosen.voices()); refresh(); };
    load();
    const offs = player.voiceEngines().map((e) => e.onVoicesChanged(load));
    return () => offs.forEach((off) => off());
  }, [chosen]);

  const setVoice = (patch: Partial<typeof v>) => { set('voice', patch); player.voiceSettingsChanged(); };
  const voiceKey = kokoro ? 'kokoroVoice' : 'voice';
  // the clearest voices at the set pace (clarity tests)
  const clear = new Set(kokoro ? rankVoices(Math.max(450, r.wpm), voices.map((o) => o.id)).slice(0, 4).map((x) => x.id) : []);
  const voiceValue = kokoro ? v.kokoroVoice : v.voice;
  const webgpu = deviceProfile().webgpu;
  const engineNote = (e: VoiceEngine) => {
    if (e.id === 'kokoro-web' && webgpu === false) return ' — no WebGPU here';
    if (e instanceof KokoroVoice) {
      const st = e.status();
      if (st.status === 'offline') return ' — not reachable';
      if (st.status === 'error' || st.status === 'unavailable') return ' — unavailable';
    }
    return '';
  };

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
        <Row label="View" col note={r.view === 'scroll' ? 'The text scrolls past a reading line, with the current words highlighted.' : 'One word (or chunk) at a time on the focus line.'}>
          <select value={r.view} onChange={(e) => set('reader', { view: e.target.value as typeof r.view })}>
            <option value="rsvp">Focal (one at a time)</option>
            <option value="scroll">Guided scroll</option>
          </select>
        </Row>
        <Row label="Word style" col>
          <select value={r.fixation} onChange={(e) => set('reader', { fixation: e.target.value as typeof r.fixation })}>
            <option value="pivot">Focus letter in colour</option>
            <option value="bold">Bold word starts</option>
            <option value="plain">Plain</option>
          </select>
        </Row>
        <Row label={r.chunkSize === 1 ? 'Words at a time: 1' : `Words at a time: up to ${r.chunkSize}`} col
          note="More words per flash means fewer flashes at the same pace. Chunks never cross a sentence end.">
          <input type="range" min={1} max={4} step={1} value={r.chunkSize} onChange={(e) => set('reader', { chunkSize: +e.target.value })} />
        </Row>
        {r.chunkSize > 1 && (
          <Row label="Break chunks at commas" note="Chunks follow the sentence's phrasing">
            <input type="checkbox" checked={r.chunkPhrase} onChange={(e) => set('reader', { chunkPhrase: e.target.checked })} />
          </Row>
        )}
        <Row label={`Rare words: ${r.rarityWeight === 0 ? 'off' : `×${r.rarityWeight.toFixed(1)}`}`} col
          note="More time for unfamiliar words, less for common ones. Your average pace stays the same.">
          <input type="range" min={0} max={2} step={0.1} value={r.rarityWeight} onChange={(e) => set('reader', { rarityWeight: +e.target.value })} />
        </Row>
        {r.smart && (
          <Row label={`Long words: ${r.lengthWeight === 0 ? 'off' : `×${r.lengthWeight.toFixed(1)}`}`} col note="Extra time for words over 8 letters">
            <input type="range" min={0} max={2} step={0.1} value={r.lengthWeight} onChange={(e) => set('reader', { lengthWeight: +e.target.value })} />
          </Row>
        )}
        <Row label="Speed training" note={r.speedRamp.on ? `Rising from ${r.speedRamp.from} to ${r.speedRamp.to} wpm over ${r.speedRamp.minutes} minutes of reading (${Math.min(r.speedRamp.minutes, Math.round(player.rampMinutes()))} done)` : 'Raise your pace gradually as you read'}>
          <input type="checkbox" checked={r.speedRamp.on} onChange={(e) => set('reader', { speedRamp: { ...r.speedRamp, on: e.target.checked } })} />
        </Row>
        {r.speedRamp.on && (
          <div className="row ramp-row">
            <label>From <input type="number" min={50} max={2000} step={25} value={r.speedRamp.from} onChange={(e) => set('reader', { speedRamp: { ...r.speedRamp, from: +e.target.value || r.speedRamp.from } })} /></label>
            <label>to <input type="number" min={50} max={2000} step={25} value={r.speedRamp.to} onChange={(e) => set('reader', { speedRamp: { ...r.speedRamp, to: +e.target.value || r.speedRamp.to } })} /></label>
            <label>over <input type="number" min={1} max={600} step={5} value={r.speedRamp.minutes} onChange={(e) => set('reader', { speedRamp: { ...r.speedRamp, minutes: +e.target.value || r.speedRamp.minutes } })} /> min</label>
          </div>
        )}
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
        <Row label="Voice engine" col note={savedEngine ? 'This book’s speech is saved on this device, so it plays from there (Saved speech).' : v.engine === 'auto' ? `Using ${chosen.label}: ${autoReason(player.engineSet(), chosen)}` : undefined}>
          <select value={v.engine} onChange={(e) => setVoice({ engine: e.target.value })}>
            <option value="auto">Automatic (best for this device)</option>
            {player.voiceEngines().map((e) => <option key={e.id} value={e.id}>{e.label}{engineNote(e)}</option>)}
          </select>
        </Row>
        {kokoro && <KokoroStatus engine={kokoro} />}
        {kokoro && kokoro.id !== 'kokoro-server' && (
          <Row label="Free voice memory when idle" col
            note="The natural voice holds about 2 GB of memory while loaded. Unloading frees it; it loads again from this device in a few seconds when you next read aloud.">
            <select value={v.unloadAfterMin} onChange={(e) => set('voice', { unloadAfterMin: +e.target.value })}>
              {[[2, 'After 2 minutes'], [5, 'After 5 minutes'], [15, 'After 15 minutes'], [30, 'After 30 minutes'], [60, 'After an hour'], [0, 'Never (keep it loaded)']]
                .concat([2, 5, 15, 30, 60, 0].includes(v.unloadAfterMin) ? [] : [[v.unloadAfterMin, `After ${v.unloadAfterMin} minutes`]])
                .map(([m, l]) => <option key={m} value={m}>{l}</option>)}
            </select>
          </Row>
        )}
        <Row label="Voice" col>
          <select value={voices.some((o) => o.id === voiceValue) ? voiceValue : ''} onChange={(e) => setVoice({ [voiceKey]: e.target.value })}>
            <option value="">{kokoro ? 'Default' : 'Automatic'}</option>
            {voices.map((o) => <option key={o.id} value={o.id}>{o.label}{kokoro && clear.has(o.id) ? ' · clear at speed' : ''}</option>)}
          </select>
        </Row>
        {(v.engine === 'auto' || v.engine === 'kokoro-server' || v.engine === 'kokoro-web') && (
          <Row label="Voice server" col note="The self-hosted voice server (workers/voice). Used when this device can't run the natural voice, and as a backup for it.">
            <input className="text" defaultValue={v.serverUrl} spellCheck={false}
              onBlur={(e) => { const u = e.target.value.trim() || '/voice-api'; if (u !== v.serverUrl) setVoice({ serverUrl: u }); }} />
          </Row>
        )}
        {kokoro && (
          <Row label="Speed-up" col note={SPLITS.find((x) => x.split.kokoroCap === v.kokoroCap)?.note ?? 'Custom split (Voice Lab)'}>
            <select value={SPLITS.find((x) => x.split.kokoroCap === v.kokoroCap && x.split.stretchMax === v.stretchMax)?.id ?? ''}
              onChange={(e) => { const sp = SPLITS.find((x) => x.id === e.target.value); if (sp) setVoice(sp.split); }}>
              {!SPLITS.some((x) => x.split.kokoroCap === v.kokoroCap && x.split.stretchMax === v.stretchMax) && <option value="">Custom (Kokoro ≤{v.kokoroCap}×, stretch ≤{v.stretchMax}×)</option>}
              {SPLITS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
          </Row>
        )}
        {kokoro && (
          <Row label={`Pauses between sentences ×${v.pauseScale.toFixed(1)}`} col>
            <input type="range" min={0} max={2} step={0.1} value={v.pauseScale} onChange={(e) => setVoice({ pauseScale: +e.target.value })} />
          </Row>
        )}
        {kokoro && (
          <Row label={`Voice sync ${v.syncMs > 0 ? '+' : ''}${v.syncMs} ms`} col note="Move words earlier (+) if they trail the voice, e.g. on Bluetooth headphones.">
            <input type="range" min={-300} max={300} step={10} value={v.syncMs} onChange={(e) => set('voice', { syncMs: +e.target.value })} />
          </Row>
        )}
        {savedSupported() && (
          <div className="row col stack">
            <span>Saved speech<small>Save a book’s natural voice on this device to listen without loading the voice model, at any pace.</small></span>
            <div className="row-btns">
              <label className="inline-check"><input type="checkbox" checked={v.useSaved} onChange={(e) => setVoice({ useSaved: e.target.checked })} /> Play saved speech</label>
              <button className="btn" onClick={() => showPanel('speech')}>Saved speech…</button>
            </div>
          </div>
        )}
        <Row label="Auto-match pace" note="Learns each voice’s real speed and sets it so the book averages your pace.">
          <input type="checkbox" checked={v.autoPace} onChange={(e) => setVoice({ autoPace: e.target.checked })} />
        </Row>
        <div className="row col stack">
          <span>Voice troubleshooting<small>If read aloud gets stuck or very slow, reset the voice. Copy the log to see what the speech engine did.</small></span>
          <div className="row-btns"><button className="btn" onClick={player.resetVoice}>Reset voice</button><button className="btn" onClick={copyLog}>Copy speech log</button></div>
        </div>
      </section>

      <AISection />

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
          <button className="btn" onClick={resetLayout}>Reset layout</button>
        </div>
      </section>
    </div>
  );
}

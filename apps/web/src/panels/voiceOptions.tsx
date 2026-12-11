/* Read-aloud settings, in the Voice view:
 *  - VoiceOptions: on or off, the engine, the voice, how speed is split, pauses, sync, auto-match;
 *  - VoicePerformance: what the voice may take from the device (memory, CPU threads, how hard
 *    recording works). */
import { useEffect, useReducer, useState } from 'react';
import { KokoroVoice, rankVoices, SPLITS, type VoiceEngine, type VoiceOption } from '@reader/voice';
import * as player from '../player/player';
import { useSettings } from '../state/settings';
import { Row } from '../app/settingsUi';
import { autoReason, autoThreads, deviceProfile } from '../voice/engines';
import { useSavedSpeech } from '../voice/savedSpeech';
import { RENDER_LOAD_OPTIONS } from '../voice/systemLoad';

export function VoiceOptions() {
  const v = useSettings((s) => s.settings.voice);
  const wpm = useSettings((s) => s.settings.reader.wpm);
  const set = useSettings((s) => s.set);
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  // The engine the settings select (Automatic resolved); re-render when its state changes.
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useSavedSpeech((s) => s.progress); // a loaded recording changes the engine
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
  const clear = new Set(kokoro ? rankVoices(Math.max(450, wpm), voices.map((o) => o.id)).slice(0, 4).map((x) => x.id) : []);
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

  return (
    <>
      <Row label="Read aloud" note="Speech sets the pace; words follow the voice">
        <input type="checkbox" checked={v.enabled} onChange={(e) => player.setVoiceEnabled(e.target.checked)} />
      </Row>
      <Row label="Voice engine" col note={savedEngine ? 'A recording of this book is loaded, so it plays from there (Recording).' : v.engine === 'auto' ? `Using ${chosen.label}: ${autoReason(player.engineSet(), chosen)}` : undefined}>
        <select value={v.engine} onChange={(e) => setVoice({ engine: e.target.value })}>
          <option value="auto">Automatic (best for this device)</option>
          {player.voiceEngines().map((e) => <option key={e.id} value={e.id}>{e.label}{engineNote(e)}</option>)}
        </select>
      </Row>
      <Row label="Voice" col>
        <select value={voices.some((o) => o.id === voiceValue) ? voiceValue : ''} onChange={(e) => setVoice({ [voiceKey]: e.target.value })}>
          <option value="">{kokoro ? 'Default' : 'Automatic'}</option>
          {voices.map((o) => <option key={o.id} value={o.id}>{o.label}{kokoro && clear.has(o.id) ? ' · clear at speed' : ''}</option>)}
        </select>
      </Row>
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
      <Row label="Auto-match pace" note="Learns each voice’s real speed and sets it so the book averages your pace.">
        <input type="checkbox" checked={v.autoPace} onChange={(e) => setVoice({ autoPace: e.target.checked })} />
      </Row>
    </>
  );
}

export function VoicePerformance() {
  const v = useSettings((s) => s.settings.voice);
  const set = useSettings((s) => s.set);
  return (
    <>
      <Row label="Free voice memory when idle" col
        note="The natural voice on this device holds about 2 GB of memory while loaded. Unloading frees it; it loads again in a few seconds when you next read aloud.">
        <select value={v.unloadAfterMin} onChange={(e) => set('voice', { unloadAfterMin: +e.target.value })}>
          {[[2, 'After 2 minutes'], [5, 'After 5 minutes'], [15, 'After 15 minutes'], [30, 'After 30 minutes'], [60, 'After an hour'], [0, 'Never (keep it loaded)']]
            .concat([2, 5, 15, 30, 60, 0].includes(v.unloadAfterMin) ? [] : [[v.unloadAfterMin, `After ${v.unloadAfterMin} minutes`]])
            .map(([m, l]) => <option key={m} value={m}>{l}</option>)}
        </select>
      </Row>
      <Row label="Recording pace" col
        note={`${RENDER_LOAD_OPTIONS.find((o) => o.id === v.renderLoad)?.note ?? ''} The voice can’t be limited to part of the graphics card, so recording rests between passages instead.`}>
        <select value={v.renderLoad} onChange={(e) => set('voice', { renderLoad: e.target.value as typeof v.renderLoad })}>
          {RENDER_LOAD_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
      </Row>
      <Row label="Slow down when the computer is busy"
        note="Recording rests longer when the system reports heavy CPU load, or when the voice runs slower than usual because something else is using the graphics card.">
        <input type="checkbox" checked={v.adaptiveLoad} onChange={(e) => set('voice', { adaptiveLoad: e.target.checked })} />
      </Row>
      <Row label="CPU threads for the voice" col
        note={`Automatic leaves two cores to the rest of the computer (${autoThreads()} on this device). More threads speed up the CPU voice but leave less for everything else. A loaded voice reloads to apply a change.`}>
        <select value={v.cpuThreads} onChange={(e) => set('voice', { cpuThreads: +e.target.value })}>
          <option value={0}>Automatic ({autoThreads()})</option>
          {Array.from({ length: Math.min(16, navigator.hardwareConcurrency || 4) }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </Row>
    </>
  );
}

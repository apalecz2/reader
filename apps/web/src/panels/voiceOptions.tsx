/* Read-aloud settings, in the Voice view:
 *  - VoiceOptions: on or off, the quality preset, the voice; with "all settings" on, also the engine,
 *    how speed is split, pauses, sync, auto-match;
 *  - VoicePerformance (all settings only): what the voice may take from the device (memory, CPU
 *    threads, how hard recording works, pass length). */
import { useEffect, useReducer, useState } from 'react';
import { KokoroVoice, rankVoices, SPLITS, type VoiceEngine, type VoiceOption } from '@reader/voice';
import * as player from '../player/player';
import { useSettings } from '../state/settings';
import { Row } from '../app/settingsUi';
import { autoReason, autoThreads, deviceProfile } from '../voice/engines';
import { useSavedSpeech } from '../voice/savedSpeech';
import { RENDER_LOAD_OPTIONS } from '../voice/systemLoad';
import { Select } from '../app/Select';

/** Quality presets: what the voice may take from the device, set in one choice. Balanced is the defaults. */
type VoiceSettings = ReturnType<typeof useSettings.getState>['settings']['voice'];
const PRESET_KEYS = ['longSegments', 'adaptiveLoad', 'renderLoad', 'unloadAfterMin', 'cpuThreads'] as const;
export const VOICE_PRESETS: { id: string; label: string; note: string; set: Pick<VoiceSettings, typeof PRESET_KEYS[number]> }[] = [
  { id: 'performance', label: 'Performance', note: 'Lightest on this device: frees the voice’s memory soon, records gently.',
    set: { longSegments: false, adaptiveLoad: true, renderLoad: 'gentle', unloadAfterMin: 2, cpuThreads: 0 } },
  { id: 'balanced', label: 'Balanced', note: 'Good sound that starts quickly, on most devices.',
    set: { longSegments: false, adaptiveLoad: true, renderLoad: 'gentle', unloadAfterMin: 5, cpuThreads: 0 } },
  { id: 'quality', label: 'Quality', note: 'Smoothest speech: longer passages with fewer seams, the voice kept loaded. For fast computers.',
    set: { longSegments: true, adaptiveLoad: false, renderLoad: 'full', unloadAfterMin: 30, cpuThreads: 0 } },
];
const presetOf = (v: VoiceSettings) => VOICE_PRESETS.find((p) => PRESET_KEYS.every((k) => p.set[k] === v[k]));

export function VoiceOptions() {
  const advanced = useSettings((s) => s.settings.reader.advanced);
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
  const preset = presetOf(v);
  const webgpu = deviceProfile().webgpu;
  const engineNote = (e: VoiceEngine) => {
    if (e.id === 'kokoro-web' && webgpu === false) return ' — not supported here';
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
      <Row label="Quality" col note={preset?.note ?? 'Your own mix of the settings below.'}>
        <Select value={preset?.id ?? ''} aria-label="Voice quality" onChange={(e) => { const p = VOICE_PRESETS.find((x) => x.id === e.target.value); if (p) setVoice(p.set); }}>
          {!preset && <option value="">Custom</option>}
          {VOICE_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </Select>
      </Row>
      {advanced && <Row label="Voice engine" col status={savedEngine ? 'Playing from this book’s recording.' : undefined}
        note={!savedEngine && v.engine === 'auto' ? `Using ${chosen.label}: ${autoReason(player.engineSet(), chosen)}.` : undefined}>
        <Select value={v.engine} onChange={(e) => setVoice({ engine: e.target.value })}>
          <option value="auto">Automatic (best for this device)</option>
          {player.voiceEngines().map((e) => <option key={e.id} value={e.id}>{e.label}{engineNote(e)}</option>)}
        </Select>
      </Row>}
      <Row label="Voice" col>
        <Select value={voices.some((o) => o.id === voiceValue) ? voiceValue : ''} onChange={(e) => setVoice({ [voiceKey]: e.target.value })}>
          <option value="">{kokoro ? 'Default' : 'Automatic'}</option>
          {voices.map((o) => <option key={o.id} value={o.id}>{o.label}{kokoro && clear.has(o.id) ? ' · clear at speed' : ''}</option>)}
        </Select>
      </Row>
      {advanced && kokoro && (
        <Row label="Speed-up" col note={SPLITS.find((x) => x.split.kokoroCap === v.kokoroCap)?.note ?? 'Set in Voice Lab'}>
          <Select value={SPLITS.find((x) => x.split.kokoroCap === v.kokoroCap && x.split.stretchMax === v.stretchMax)?.id ?? ''}
            onChange={(e) => { const sp = SPLITS.find((x) => x.id === e.target.value); if (sp) setVoice(sp.split); }}>
            {!SPLITS.some((x) => x.split.kokoroCap === v.kokoroCap && x.split.stretchMax === v.stretchMax) && <option value="">Custom</option>}
            {SPLITS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </Select>
        </Row>
      )}
      {advanced && kokoro && (
        <Row label={`Pauses between sentences ×${v.pauseScale.toFixed(1)}`} col>
          <input type="range" min={0} max={2} step={0.1} value={v.pauseScale} onChange={(e) => setVoice({ pauseScale: +e.target.value })} />
        </Row>
      )}
      {advanced && kokoro && (
        <Row label={`Voice sync ${v.syncMs > 0 ? '+' : ''}${v.syncMs} ms`} col note="Move words earlier (+) if they lag behind the voice, e.g. on Bluetooth headphones.">
          <input type="range" min={-300} max={300} step={10} value={v.syncMs} onChange={(e) => set('voice', { syncMs: +e.target.value })} />
        </Row>
      )}
      {advanced && <Row label="Auto-match pace" note="Keeps the voice at your set pace on average.">
        <input type="checkbox" checked={v.autoPace} onChange={(e) => setVoice({ autoPace: e.target.checked })} />
      </Row>}
      <Row label="Show all voice settings" note="The engine, speed-up, pauses, sync, and what the voice may use from this device.">
        <input type="checkbox" checked={advanced} onChange={(e) => set('reader', { advanced: e.target.checked })} />
      </Row>
    </>
  );
}

export function VoicePerformance() {
  const v = useSettings((s) => s.settings.voice);
  const set = useSettings((s) => s.set);
  return (
    <>
      <Row label="Longer passages" note="Make several sentences at a time instead of about one: fewer seams in the speech, but the first words take longer and it needs a faster computer. Recordings keep their own passages.">
        <input type="checkbox" checked={v.longSegments} onChange={(e) => set('voice', { longSegments: e.target.checked })} />
      </Row>
      <Row label="Free voice memory when idle" col
        note="The natural voice uses about 2 GB of memory while loaded. It reloads in a few seconds when needed.">
        <Select value={v.unloadAfterMin} onChange={(e) => set('voice', { unloadAfterMin: +e.target.value })}>
          {[[2, 'After 2 minutes'], [5, 'After 5 minutes'], [15, 'After 15 minutes'], [30, 'After 30 minutes'], [60, 'After an hour'], [0, 'Never (keep it loaded)']]
            .concat([2, 5, 15, 30, 60, 0].includes(v.unloadAfterMin) ? [] : [[v.unloadAfterMin, `After ${v.unloadAfterMin} minutes`]])
            .map(([m, l]) => <option key={m} value={m}>{l}</option>)}
        </Select>
      </Row>
      <Row label="Recording pace" col
        note={RENDER_LOAD_OPTIONS.find((o) => o.id === v.renderLoad)?.note}>
        <Select value={v.renderLoad} onChange={(e) => set('voice', { renderLoad: e.target.value as typeof v.renderLoad })}>
          {RENDER_LOAD_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </Select>
      </Row>
      <Row label="Slow down when the computer is busy"
        note="Recording eases off while other apps need the computer.">
        <input type="checkbox" checked={v.adaptiveLoad} onChange={(e) => set('voice', { adaptiveLoad: e.target.checked })} />
      </Row>
      <Row label="Processor cores for the voice" col
        note="More cores make the voice faster but leave less for other apps. Automatic leaves two free.">
        <Select value={v.cpuThreads} onChange={(e) => set('voice', { cpuThreads: +e.target.value })}>
          <option value={0}>Automatic ({autoThreads()})</option>
          {Array.from({ length: Math.min(16, navigator.hardwareConcurrency || 4) }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
        </Select>
      </Row>
    </>
  );
}

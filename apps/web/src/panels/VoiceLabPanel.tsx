/* Voice Lab: find out how fast you can follow, and with which voice setup.
 *
 * - Calibrate: short passages at rising paces (aloud, silently, or both). After each
 *   one, a recall question and/or typing back the last sentence. It stops after two
 *   misses in a row; the ceiling is the fastest pace you still followed.
 * - Compare: blind A/B of two setups (voice, speed split, pauses) at one pace.
 * - Profile: your ceilings, the setup to use at each pace (yours, or the clarity
 *   tests' until you have results), and a training ramp toward your ceiling. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ceilingWpm, comfortableWpm } from '@reader/core';
import type { ABTrial, LabConfig, LabModality, LabPoint } from '@reader/shared';
import { DEFAULT_SPLIT, kokoroVoiceLabel, SPLITS } from '@reader/voice';
import { addRun, addTrials, bandPicks, clearProfile, configLabel, deleteRun, recommendations, tally, useLab } from '../lab/profile';
import { labEngine, labVoices, playPassage, releaseLab, stopLab, type Playback } from '../lab/labPlayer';
import { passageOrder, PASSAGES, shuffled, type Passage } from '../lab/passages';
import { selfCheck, type CheckScore } from '../lab/scoring';
import * as player from '../player/player';
import { renderFocal } from '../reader/fixation';
import { toast, toastError } from '../state/reader';
import { getSettings, useSettings } from '../state/settings';
import { voiceEngines } from '../player/player';
import { confirmAction } from '../app/Dialog';
import { Icon } from './icons';
import { Details } from '../app/settingsUi';
import { Select } from '../app/Select';

type Tab = 'calibrate' | 'compare' | 'profile';

/* ------------------------------------------------------------ shared bits */
function currentConfig(): LabConfig {
  const v = getSettings().voice;
  const browser = v.engine === 'browser';
  return { engine: v.engine || 'auto', voice: browser ? v.voice : v.kokoroVoice, kokoroCap: v.kokoroCap, stretchMax: v.stretchMax, pauseScale: v.pauseScale };
}

/** Use a setup for reading aloud. */
export function applyConfig(c: LabConfig, wpm?: number) {
  const set = useSettings.getState().set;
  if (c.engine) {
    if (c.engine === 'browser') set('voice', { engine: 'browser', voice: c.voice });
    else set('voice', { engine: c.engine, kokoroVoice: c.voice, kokoroCap: c.kokoroCap, stretchMax: c.stretchMax, pauseScale: c.pauseScale });
    player.voiceSettingsChanged();
  }
  if (wpm) player.setWpm(wpm);
  toast(`Using ${configLabel(c)}${wpm ? ` at ${wpm} wpm` : ''}`, 2200);
}

function ConfigEditor({ value, onChange, label }: { value: LabConfig; onChange(c: LabConfig): void; label?: string }) {
  const [voices, setVoices] = useState(() => labVoices(value.engine));
  useEffect(() => {
    const e = labEngine(value.engine);
    setVoices(e.voices());
    return e.onVoicesChanged(() => setVoices(e.voices()));
  }, [value.engine]);
  const kokoro = labEngine(value.engine).id !== 'browser';
  const split = SPLITS.find((s) => s.split.kokoroCap === value.kokoroCap && s.split.stretchMax === value.stretchMax);
  return (
    <div className="lab-config">
      {label && <div className="lab-config-label">{label}</div>}
      <label className="field inline"><span>Type</span>
        <Select value={value.engine} aria-label="Voice type" onChange={(e) => onChange({ ...value, engine: e.target.value, voice: '' })}>
          <option value="auto">Automatic</option>
          {voiceEngines().map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
        </Select>
      </label>
      <label className="field inline"><span>Voice</span>
        <Select value={value.voice} aria-label="Voice" onChange={(e) => onChange({ ...value, voice: e.target.value })}>
          <option value="">{kokoro ? `Default (${kokoroVoiceLabel('am_eric')})` : 'Automatic'}</option>
          {value.voice && !voices.some((o) => o.id === value.voice) && <option value={value.voice}>{kokoro ? kokoroVoiceLabel(value.voice) : value.voice}</option>}
          {voices.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </Select>
      </label>
      {kokoro && (
        <label className="field inline"><span>Speed-up</span>
          <Select value={split?.id ?? ''} aria-label="Speed-up" onChange={(e) => onChange({ ...value, ...(SPLITS.find((s) => s.id === e.target.value)?.split ?? DEFAULT_SPLIT) })}>
            {!split && <option value="">Custom</option>}
            {SPLITS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </Select>
        </label>
      )}
      {kokoro && (
        <label className="lab-inline">Pauses ×{value.pauseScale.toFixed(1)}
          <input type="range" min={0} max={2} step={0.1} value={value.pauseScale} onChange={(e) => onChange({ ...value, pauseScale: +e.target.value })} />
        </label>
      )}
    </div>
  );
}

/** What plays: the word for reading modes, a listening meter for audio only. */
function Stage({ words, index, showText, playing }: { words: string[]; index: number; showText: boolean; playing: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!showText || !ref.current) return;
    const [l, p, r] = Array.from(ref.current.children) as HTMLElement[];
    renderFocal(l, p, r, index >= 0 && words[index] ? [words[index]] : [], getSettings().reader.fixation);
  }, [words, index, showText]);
  const pct = words.length ? Math.max(0, ((index + 1) / words.length) * 100) : 0;
  return (
    <div className="lab-stage">
      {showText
        ? <div className="word lab-word" ref={ref}><span className="l" /><span className="p" /><span className="r" /></div>
        : <div className={'lab-listen' + (playing ? ' on' : '')}>{playing ? 'Listening…' : 'Ready'}</div>}
      <div className="bar"><i style={{ width: pct + '%' }} /></div>
    </div>
  );
}

/* ------------------------------------------------------------ calibrate */
interface CalState {
  order: Passage[];
  k: number;
  wpm: number;
  points: LabPoint[];
  fails: number;
  phase: 'ready' | 'playing' | 'check' | 'feedback' | 'done';
  word: number;
  actualWpm: number | null;
  last: CheckScore | null;
}

function Calibrate() {
  const [modality, setModality] = useState<LabModality>('listen');
  const [check, setCheck] = useState<'recall' | 'dictation' | 'both'>('both');
  const [config, setConfig] = useState<LabConfig>(currentConfig);
  const [startWpm, setStartWpm] = useState(250);
  const [stepWpm, setStepWpm] = useState(75);
  const [threshold, setThreshold] = useState(0.7);
  const [st, setSt] = useState<CalState | null>(null);
  const [pick, setPick] = useState<number | null>(null);
  const [typed, setTyped] = useState('');
  const pb = useRef<Playback | null>(null);
  useEffect(() => () => pb.current?.stop(), []);

  const cfg: LabConfig = modality === 'read' ? { ...config, engine: '' } : config;
  const maxSteps = PASSAGES.length;

  const start = () => { setSt({ order: passageOrder(), k: 0, wpm: startWpm, points: [], fails: 0, phase: 'ready', word: -1, actualWpm: null, last: null }); };

  const play = async () => {
    if (!st) return;
    const p = st.order[st.k];
    setPick(null); setTyped('');
    setSt({ ...st, phase: 'playing', word: -1 });
    pb.current = playPassage(p.text, st.wpm, cfg, (i) => setSt((s) => (s ? { ...s, word: i } : s)));
    try {
      const r = await pb.current.promise;
      setSt((s) => (s ? { ...s, phase: 'check', actualWpm: cfg.engine ? r.actualWpm : null } : s));
    } catch (e) {
      if ((e as Error).message !== 'stopped') toastError((e as Error).message, 4000);
      setSt((s) => (s ? { ...s, phase: 'ready' } : s));
    }
  };

  const submit = async () => {
    if (!st) return;
    const p = st.order[st.k];
    const sh = shuffled(p);
    const res = await selfCheck.score(p, {
      recall: check === 'dictation' ? null : pick, recallAnswer: sh.answer,
      dictation: check === 'recall' ? null : typed,
    });
    const points = [...st.points, { wpm: st.wpm, actualWpm: st.actualWpm, score: res.score, recall: res.recall, dictation: res.dictation, passage: p.id }];
    const fails = res.score < threshold ? st.fails + 1 : 0;
    const done = fails >= 2 || st.k + 1 >= Math.min(maxSteps, st.order.length);
    setSt({ ...st, points, fails, last: res, phase: 'feedback' });
    if (done) finish(points);
  };

  const finish = (points: LabPoint[]) => {
    addRun({ id: 'run_' + Date.now().toString(36), at: Date.now(), modality, check, config: cfg, threshold, points, ceiling: null });
  };

  const next = () => {
    if (!st) return;
    const doneNow = st.fails >= 2 || st.k + 1 >= Math.min(maxSteps, st.order.length);
    if (doneNow) { setSt({ ...st, phase: 'done' }); return; }
    setSt({ ...st, k: st.k + 1, wpm: st.wpm + stepWpm, phase: 'ready', word: -1, last: null });
  };

  if (!st) {
    return (
      <div className="lab-body">
        <p className="lab-intro">Find the fastest pace you can follow.</p>
        <Details><p className="lab-intro">You’ll hear short passages at rising speeds and answer a question or type back the last sentence after each. It stops after two misses in a row; the fastest pace you still followed is your top speed.</p></Details>
        <div className="lab-row">
          <label className="field inline"><span>Mode</span>
            <Select value={modality} onChange={(e) => setModality(e.target.value as LabModality)}>
              <option value="listen">Listen (no text)</option>
              <option value="both">Listen and read</option>
              <option value="read">Read silently</option>
            </Select>
          </label>
          <label className="field inline"><span>Check</span>
            <Select value={check} onChange={(e) => setCheck(e.target.value as typeof check)}>
              <option value="both">Question + type it back</option>
              <option value="recall">Question only</option>
              <option value="dictation">Type it back only</option>
            </Select>
          </label>
        </div>
        {modality !== 'read' && <ConfigEditor value={config} onChange={setConfig} />}
        <div className="lab-row">
          <label className="field"><span>Start at</span><span className="field-ctl"><input type="number" min={100} max={1500} step={25} value={startWpm} onChange={(e) => setStartWpm(+e.target.value || 250)} /> wpm</span></label>
          <label className="field"><span>Speed up by</span><span className="field-ctl"><input type="number" min={25} max={200} step={25} value={stepWpm} onChange={(e) => setStepWpm(+e.target.value || 75)} /> wpm</span></label>
          <label className="field"><span>Passing score</span><span className="field-ctl"><input type="number" min={40} max={100} step={5} value={Math.round(threshold * 100)} onChange={(e) => setThreshold((+e.target.value || 70) / 100)} /> %</span></label>
        </div>
        <button className="btn primary" onClick={start}>Start the test</button>
      </div>
    );
  }

  const p = st.order[st.k];
  const sh = shuffled(p);
  const words = p.text.split(/\s+/);
  if (st.phase === 'done') {
    const ceiling = ceilingWpm(st.points, threshold);
    return (
      <div className="lab-body">
        <h4>{ceiling ? `Your top speed: ${ceiling} wpm` : 'Below the starting pace'}</h4>
        <p className="lab-intro">{ceiling ? `A comfortable everyday pace is about ${comfortableWpm(ceiling)} wpm. ` : `Try again from a slower start. `}Saved to your profile.</p>
        <PointsTable points={st.points} threshold={threshold} />
        <div className="lab-row">
          {ceiling && <button className="btn primary" onClick={() => applyConfig(cfg, comfortableWpm(ceiling))}>Use {comfortableWpm(ceiling)} wpm{cfg.engine ? ' with this voice' : ''}</button>}
          <button className="btn" onClick={() => setSt(null)}>Test again</button>
        </div>
      </div>
    );
  }
  return (
    <div className="lab-body">
      <div className="lab-step">Passage {st.k + 1} · <b>{st.wpm} wpm</b>{st.actualWpm && st.phase !== 'playing' ? ` (played at ${st.actualWpm})` : ''}</div>
      <Stage words={words} index={st.word} showText={modality !== 'listen'} playing={st.phase === 'playing'} />
      {st.phase === 'ready' && <div className="lab-row"><button className="btn primary" onClick={play}>Play passage</button><button className="btn" onClick={() => setSt(null)}>Stop</button></div>}
      {st.phase === 'playing' && <div className="lab-row"><button className="btn" onClick={() => { stopLab(); }}>Stop</button></div>}
      {st.phase === 'check' && (
        <form className="lab-check" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          {check !== 'dictation' && (
            <fieldset>
              <legend>{p.question}</legend>
              {sh.options.map((o, k) => (
                <label key={k}><input type="radio" name="recall" checked={pick === k} onChange={() => setPick(k)} />{o}</label>
              ))}
            </fieldset>
          )}
          {check !== 'recall' && (
            <label className="lab-dictation">Type the last sentence
              <input type="text" value={typed} autoFocus={check === 'dictation'} spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
            </label>
          )}
          <button className="btn primary" type="submit" disabled={check !== 'dictation' && pick == null}>Check</button>
        </form>
      )}
      {st.phase === 'feedback' && st.last && (
        <div className="lab-feedback">
          <div className={st.last.score >= threshold ? 'ok' : 'miss'}>{Math.round(st.last.score * 100)}% {st.last.score >= threshold ? '— followed' : '— missed'}</div>
          {st.last.recall != null && <div>Question: {st.last.recall ? 'right' : `wrong — ${p.options[p.answer]}`}</div>}
          {st.last.dictation != null && <div>Typed back: {Math.round(st.last.dictation * 100)}% of words · “{p.dictation}”</div>}
          <button className="btn primary" autoFocus onClick={next}>{st.fails >= 2 || st.k + 1 >= st.order.length ? 'See result' : `Next: ${st.wpm + stepWpm} wpm`}</button>
        </div>
      )}
      {st.points.length > 0 && <PointsTable points={st.points} threshold={threshold} />}
    </div>
  );
}

function PointsTable({ points, threshold }: { points: LabPoint[]; threshold: number }) {
  return (
    <div className="lab-points">
      {points.map((x, k) => (
        <div key={k} className={x.score >= threshold ? 'ok' : 'miss'} title={x.actualWpm ? `played at ${x.actualWpm} wpm` : ''}>
          <span>{x.wpm}</span><i style={{ height: Math.max(4, x.score * 100) + '%' }} /><b>{Math.round(x.score * 100)}%</b>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ compare */
function Compare() {
  const settingsWpm = useSettings((s) => s.settings.reader.wpm);
  const [wpm, setWpm] = useState(Math.max(300, settingsWpm));
  const [a, setA] = useState<LabConfig>(currentConfig);
  const [b, setB] = useState<LabConfig>(() => { const c = currentConfig(); return { ...c, voice: (c.voice || 'am_eric') === 'am_eric' ? 'af_heart' : 'am_eric' }; });
  const [n, setN] = useState(6);
  const [trials, setTrials] = useState<ABTrial[] | null>(null);
  const [round, setRound] = useState<{ k: number; firstIsA: boolean; phase: 'ready' | 'first' | 'second' | 'pick'; word: number; text: string } | null>(null);
  const pb = useRef<Playback | null>(null);
  useEffect(() => () => pb.current?.stop(), []);

  const sentences = PASSAGES.map((p) => p.text.split(/(?<=[.!?])\s+/)[0]);
  const newRound = (k: number) => setRound({ k, firstIsA: Math.random() < 0.5, phase: 'ready', word: -1, text: sentences[(k * 5 + 3) % sentences.length] });

  const play = async () => {
    if (!round) return;
    const order = round.firstIsA ? [a, b] : [b, a];
    try {
      for (const [k, cfg] of order.entries()) {
        setRound((r) => (r ? { ...r, phase: k ? 'second' : 'first', word: -1 } : r));
        pb.current = playPassage(round.text, wpm, cfg, (i) => setRound((r) => (r ? { ...r, word: i } : r)));
        await pb.current.promise;
        if (!k) await new Promise((res) => setTimeout(res, 600));
      }
      setRound((r) => (r ? { ...r, phase: 'pick' } : r));
    } catch (e) {
      if ((e as Error).message !== 'stopped') toastError((e as Error).message, 4000);
      setRound((r) => (r ? { ...r, phase: 'ready' } : r));
    }
  };

  const choose = (which: 'first' | 'second' | 'same') => {
    if (!round || !trials) return;
    const pick: ABTrial['pick'] = which === 'same' ? 'same' : (which === 'first') === round.firstIsA ? 'a' : 'b';
    const all = [...trials, { at: Date.now(), wpm, a, b, pick }];
    setTrials(all);
    if (all.length >= n) { addTrials(all); setRound(null); } else newRound(round.k + 1);
  };

  if (!trials) {
    return (
      <div className="lab-body">
        <p className="lab-intro">Hear a sentence two ways and pick the clearer one.</p>
        <Details><p className="lab-intro">The order is random, and you don’t see which is which until the end.</p></Details>
        <ConfigEditor label="A" value={a} onChange={setA} />
        <ConfigEditor label="B" value={b} onChange={setB} />
        <div className="lab-row">
          <label className="field"><span>Pace</span><span className="field-ctl"><input type="number" min={100} max={1500} step={25} value={wpm} onChange={(e) => setWpm(+e.target.value || 300)} /> wpm</span></label>
          <label className="field"><span>Rounds</span><span className="field-ctl"><input type="number" min={2} max={12} value={n} onChange={(e) => setN(+e.target.value || 6)} /></span></label>
        </div>
        <button className="btn primary" onClick={() => { setTrials([]); newRound(0); }}>Start comparing</button>
      </div>
    );
  }
  if (!round) {
    const t = tally(trials);
    const winner = t.a > t.b ? a : t.b > t.a ? b : null;
    return (
      <div className="lab-body">
        <h4>{winner ? `${t.a > t.b ? 'A' : 'B'} was clearer: ${Math.max(t.a, t.b)} of ${trials.length}` : 'No clear winner'}</h4>
        <div className="lab-tally"><div><b>A</b> {configLabel(a)}: {t.a}</div><div><b>B</b> {configLabel(b)}: {t.b}</div>{t.same > 0 && <div>Same: {t.same}</div>}</div>
        <div className="lab-row">
          {winner && <button className="btn primary" onClick={() => applyConfig(winner)}>Use {t.a > t.b ? 'A' : 'B'} for reading aloud</button>}
          <button className="btn" onClick={() => setTrials(null)}>New comparison</button>
        </div>
      </div>
    );
  }
  const words = round.text.split(/\s+/);
  return (
    <div className="lab-body">
      <div className="lab-step">Round {round.k + 1} of {n} · <b>{wpm} wpm</b></div>
      <Stage words={words} index={round.word} showText={false} playing={round.phase === 'first' || round.phase === 'second'} />
      {round.phase === 'ready' && <div className="lab-row"><button className="btn primary" onClick={play}>Play both</button><button className="btn" onClick={() => setTrials(null)}>Stop</button></div>}
      {(round.phase === 'first' || round.phase === 'second') && <div className="lab-step">Playing the {round.phase} version…</div>}
      {round.phase === 'pick' && (
        <div className="lab-row lab-picks">
          <button className="btn" onClick={() => choose('first')}>First was clearer</button>
          <button className="btn" onClick={() => choose('second')}>Second was clearer</button>
          <button className="btn" onClick={() => choose('same')}>Same</button>
          <button className="btn link" onClick={play}>Replay</button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ profile */
const MODALITY: Record<LabModality, string> = { listen: 'Listening', both: 'Listening and reading', read: 'Silent reading' };

function Profile() {
  const profile = useLab((s) => s.profile);
  const ramp = useSettings((s) => s.settings.reader.speedRamp);
  const set = useSettings((s) => s.set);
  const [voices, setVoices] = useState<string[]>([]);
  useEffect(() => { setVoices(labVoices('auto').map((v) => v.id)); }, []);
  const recs = recommendations(profile);
  const bands = bandPicks(profile, voices);
  return (
    <div className="lab-body">
      {recs.length === 0 && <p className="lab-intro">No results yet. Until you take the speed test, these suggestions come from our built-in voice tests.</p>}
      {recs.map((r) => (
        <div key={r.modality} className="lab-rec">
          <div><b>{MODALITY[r.modality]}</b>: top speed <b>{r.ceiling} wpm</b>, comfortable {r.comfortable} wpm</div>
          <small>{configLabel(r.config)} · best of {r.runs} run{r.runs === 1 ? '' : 's'}</small>
          <div className="lab-row">
            <button className="btn" onClick={() => applyConfig(r.config, r.comfortable)}>Use {r.comfortable} wpm{r.config.engine ? ' and this voice' : ''}</button>
            <button className="btn" onClick={() => { set('reader', { speedRamp: { on: true, from: r.comfortable, to: Math.round(r.ceiling * 1.1 / 25) * 25, minutes: Math.max(ramp.minutes, 30) } }); toast('Speed training on', 1600); }}>Train toward {Math.round(r.ceiling * 1.1 / 25) * 25} wpm</button>
          </div>
        </div>
      ))}
      <h4>Voice for each pace</h4>
      <div className="lab-bands">
        {bands.map((x) => (
          <div key={x.wpm}>
            <span>{x.wpm} wpm</span><b>{x.label}</b><small>{x.detail} · {x.source === 'yours' ? 'your results' : 'built-in tests'}</small>
            {x.config && <button className="btn link" onClick={() => applyConfig({ ...x.config!, engine: x.config!.engine || currentConfig().engine }, x.wpm)}>Use</button>}
          </div>
        ))}
      </div>
      {profile.runs.length > 0 && <>
        <h4>Past tests</h4>
        <div className="lab-runs">
          {[...profile.runs].reverse().map((r) => (
            <div key={r.id}>
              <span>{new Date(r.at).toLocaleDateString()}</span>
              <span>{MODALITY[r.modality]} · {configLabel(r.config)}</span>
              <b>{r.ceiling ? `${r.ceiling} wpm` : '—'}</b>
              <button className="icon-btn small" title="Delete this result" aria-label="Delete this result" onClick={() => deleteRun(r.id)}><Icon name="trash" /></button>
            </div>
          ))}
        </div>
      </>}
      {profile.ab.length > 0 && <p className="lab-intro">{profile.ab.length} comparison pick{profile.ab.length === 1 ? '' : 's'} saved.</p>}
      {(profile.runs.length > 0 || profile.ab.length > 0) && (
        <button className="btn link" onClick={() => void confirmAction({ title: 'Delete all Voice Lab results on this device?', action: 'Delete results' }).then((ok) => { if (ok) clearProfile(); })}>Clear all results</button>
      )}
    </div>
  );
}

export function VoiceLabPanel() {
  const [tab, setTab] = useState<Tab>('calibrate');
  useEffect(() => () => releaseLab(), []);
  return (
    <div className="lab">
      <div className="panel-head">
        <div className="panel-nav lab-tabs" role="tablist">
          {(['calibrate', 'compare', 'profile'] as Tab[]).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={'chip' + (tab === t ? ' on' : '')} onClick={() => { stopLab(); setTab(t); }}>
              {t === 'calibrate' ? 'Speed test' : t === 'compare' ? 'Compare voices' : 'Results'}
            </button>
          ))}
        </div>
      </div>
      {tab === 'calibrate' && <Calibrate />}
      {tab === 'compare' && <Compare />}
      {tab === 'profile' && <Profile />}
    </div>
  );
}

/* The listener's speed profile: Voice Lab runs and A/B picks, kept on this device, and
 * what they recommend. Until there are results, recommendations come from the clarity
 * tests (packages/voice clarity.ts). */
import { ceilingWpm, comfortableWpm, scoreAt } from '@reader/core';
import { SpeedProfile, type ABTrial, type LabConfig, type LabModality, type LabRun } from '@reader/shared';
import { DEFAULT_KOKORO_VOICE, DEFAULT_SPLIT, kokoroVoiceLabel, rankVoices, SPLITS } from '@reader/voice';
import { create } from 'zustand';

const KEY = 'reader:speed-profile';

function load(): SpeedProfile {
  try { return SpeedProfile.parse(JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { return SpeedProfile.parse({}); }
}

export const useLab = create<{ profile: SpeedProfile }>(() => ({ profile: load() }));

function save(profile: SpeedProfile) {
  try { localStorage.setItem(KEY, JSON.stringify(profile)); } catch { /* storage unavailable */ }
  useLab.setState({ profile });
}

export function addRun(run: LabRun) {
  const p = useLab.getState().profile;
  save({ ...p, runs: [...p.runs, { ...run, ceiling: ceilingWpm(run.points, run.threshold) }] });
}
export function deleteRun(id: string) {
  const p = useLab.getState().profile;
  save({ ...p, runs: p.runs.filter((r) => r.id !== id) });
}
export function addTrials(trials: ABTrial[]) {
  const p = useLab.getState().profile;
  save({ ...p, ab: [...p.ab, ...trials] });
}
export function clearProfile() { save(SpeedProfile.parse({})); }

export const sameConfig = (a: LabConfig, b: LabConfig) =>
  a.engine === b.engine && a.voice === b.voice && a.kokoroCap === b.kokoroCap && a.stretchMax === b.stretchMax && a.pauseScale === b.pauseScale;

export function configLabel(c: LabConfig): string {
  if (!c.engine) return 'Silent reading';
  if (c.engine === 'browser') return `Browser voice${c.voice ? ` (${c.voice})` : ''}`;
  const split = SPLITS.find((s) => s.split.kokoroCap === c.kokoroCap && s.split.stretchMax === c.stretchMax);
  const bits = [kokoroVoiceLabel(c.voice || DEFAULT_KOKORO_VOICE)];
  if (!split || split.id !== 'natural') bits.push(split ? split.label.toLowerCase() : 'custom speed');
  if (c.pauseScale !== 1) bits.push(`pauses ×${c.pauseScale}`);
  return bits.join(', ');
}

export interface Recommendation {
  modality: LabModality;
  /** Best ceiling measured, and the setup that reached it. */
  ceiling: number;
  comfortable: number;
  config: LabConfig;
  runs: number;
}

/** Best result per modality (latest run wins a tie). */
export function recommendations(p: SpeedProfile): Recommendation[] {
  const out: Recommendation[] = [];
  for (const modality of ['listen', 'both', 'read'] as const) {
    const runs = p.runs.filter((r) => r.modality === modality && r.ceiling != null);
    if (!runs.length) continue;
    const best = runs.reduce((a, b) => (b.ceiling! >= a.ceiling! ? b : a));
    out.push({ modality, ceiling: best.ceiling!, comfortable: comfortableWpm(best.ceiling!), config: best.config, runs: runs.length });
  }
  return out;
}

export interface BandPick { wpm: number; label: string; source: 'yours' | 'clarity tests'; detail: string; config?: LabConfig }

/** Which voice setup to use at each pace: your own runs where they cover it, else the clarity tests. */
export function bandPicks(p: SpeedProfile, voices: readonly string[], bands = [300, 450, 600, 750]): BandPick[] {
  const heard = p.runs.filter((r) => r.modality !== 'read' && r.points.length);
  return bands.map((wpm) => {
    let best: { run: LabRun; score: number } | null = null;
    for (const run of heard) {
      const top = Math.max(...run.points.map((x) => x.wpm)), low = Math.min(...run.points.map((x) => x.wpm));
      if (wpm > top + 50 || wpm < low - 50) continue;
      const score = scoreAt(run.points, wpm)!;
      if (!best || score > best.score) best = { run, score };
    }
    if (best) return { wpm, label: configLabel(best.run.config), source: 'yours', detail: `${Math.round(best.score * 100)}% understood`, config: best.run.config };
    // below the measured range every voice was clear (5–12% at 450 wpm): keep the default
    if (wpm < 450) {
      return { wpm, label: kokoroVoiceLabel(DEFAULT_KOKORO_VOICE), source: 'clarity tests', detail: 'every voice is clear at this pace',
        config: { engine: '', voice: DEFAULT_KOKORO_VOICE, ...DEFAULT_SPLIT, pauseScale: 1 } };
    }
    const ranked = rankVoices(wpm, voices.length ? voices : undefined);
    // differences under ~5 points were noise in the tests: keep the default unless clearly beaten
    const def = ranked.find((x) => x.id === DEFAULT_KOKORO_VOICE);
    const top = def && ranked[0] && def.wer - ranked[0].wer < 5 ? def : ranked[0];
    const id = top?.id ?? DEFAULT_KOKORO_VOICE;
    return {
      wpm, label: kokoroVoiceLabel(id), source: 'clarity tests', detail: top ? `${top.wer.toFixed(0)}% of words misheard in tests` : '',
      config: { engine: '', voice: id, ...DEFAULT_SPLIT, pauseScale: 1 },
    };
  });
}

/** A/B tally: wins per config. */
export function tally(trials: ABTrial[]) {
  let a = 0, b = 0, same = 0;
  for (const t of trials) if (t.pick === 'a') a++; else if (t.pick === 'b') b++; else same++;
  return { a, b, same };
}

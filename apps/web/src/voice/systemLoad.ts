/* How busy the device says it is: the Compute Pressure API (Chromium 125+; CPU only, there is
 * no GPU source yet). Where the browser lacks it, the pressure is unknown (null) and recording
 * judges strain from its own slowdown alone (pacing.ts).
 *
 * Observing is reference-counted: it runs only while something wants it (a recording in
 * progress, the recording panel open). */
import { useEffect, useSyncExternalStore } from 'react';
import type { Strain } from '@reader/voice';

export type PressureState = 'nominal' | 'fair' | 'serious' | 'critical';

interface PressureRecord { state: PressureState }
interface PressureObserverLike {
  observe(source: 'cpu', opts?: { sampleInterval?: number }): Promise<void>;
  disconnect(): void;
}
type PressureObserverCtor = new (cb: (records: PressureRecord[]) => void) => PressureObserverLike;

let state: PressureState | null = null;
let observer: PressureObserverLike | null = null;
let users = 0;
const listeners = new Set<() => void>();
const notify = () => { for (const fn of listeners) fn(); };

function begin() {
  const Ctor = (globalThis as { PressureObserver?: PressureObserverCtor }).PressureObserver;
  if (!Ctor || observer) return;
  try {
    const o = new Ctor((records) => {
      const last = records[records.length - 1];
      if (last && last.state !== state) { state = last.state; notify(); }
    });
    observer = o;
    // rejected where a permissions policy blocks it, or the platform has no data
    o.observe('cpu', { sampleInterval: 2000 }).catch(() => { if (observer === o) { o.disconnect(); observer = null; } });
  } catch { observer = null; }
}

function end() {
  observer?.disconnect();
  observer = null;
  if (state !== null) { state = null; notify(); }
}

/** Start watching the device's CPU pressure; call the returned function to stop. */
export function watchPressure(): () => void {
  if (users++ === 0) begin();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (--users === 0) end();
  };
}

/** The latest CPU pressure (null = unknown, or not watched). */
export const cpuPressure = (): PressureState | null => state;

/** CPU pressure as recording strain: serious = busy, critical = struggling. */
export const cpuStrain = (): Strain => (state === 'critical' ? 2 : state === 'serious' ? 1 : 0);

/** The CPU pressure while the calling component is mounted. */
export function useCpuPressure(): PressureState | null {
  useEffect(() => watchPressure(), []);
  return useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn); }, cpuPressure);
}

/** The recording pace choices (Settings → Read aloud, and the Recording panel). */
export const RENDER_LOAD_OPTIONS = [
  { id: 'gentle', label: 'Gentle (recommended)', short: 'Gentle', note: 'Works about a third of the time, so the computer stays responsive. Slowest.' },
  { id: 'balanced', label: 'Balanced', short: 'Balanced', note: 'Works about two thirds of the time: faster, with occasional stutters on slower computers.' },
  { id: 'full', label: 'Full speed', short: 'Full speed', note: 'Works without a break: fastest, but the computer may feel slow or freeze while it records.' },
] as const;

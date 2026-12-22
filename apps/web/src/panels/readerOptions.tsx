/* Options that belong to one part of the reader, shown in that part's ⚙ popover and in Settings:
 *  - FocalOptions, on the Focal Reader: how words are shown (view, style, chunks, size, typeface);
 *  - PacingOptions, by the pace in the controls: how the pace flexes word to word, easing in,
 *    speed training, and keeping the screen awake while playing. */
import * as player from '../player/player';
import { useSettings } from '../state/settings';
import { Find, Row } from '../app/settingsUi';
import { Select } from '../app/Select';

export function FocalOptions() {
  const r = useSettings((s) => s.settings.reader);
  const set = useSettings((s) => s.set);
  return (
    <>
      <Row label="View" keywords="guided scroll rsvp focal reader" note={r.view === 'scroll' ? 'The text scrolls past a reading line, with the current words highlighted.' : 'One word (or chunk) at a time on the focus line.'}>
        <Select value={r.view} onChange={(e) => set('reader', { view: e.target.value as typeof r.view })}>
          <option value="rsvp">Focal (one at a time)</option>
          <option value="scroll">Guided scroll</option>
        </Select>
      </Row>
      <Row label="Word style" keywords="focus letter pivot bold plain">
        <Select value={r.fixation} onChange={(e) => set('reader', { fixation: e.target.value as typeof r.fixation })}>
          <option value="pivot">Focus letter in colour</option>
          <option value="bold">Bold word starts</option>
          <option value="plain">Plain</option>
        </Select>
      </Row>
      <Row label={r.chunkSize === 1 ? 'Words at a time: 1' : `Words at a time: up to ${r.chunkSize}`} col keywords="chunks phrase"
        note="More words per flash means fewer flashes at the same pace. Chunks never cross a sentence end.">
        <input type="range" min={1} max={4} step={1} value={r.chunkSize} onChange={(e) => set('reader', { chunkSize: +e.target.value })} />
      </Row>
      {r.chunkSize > 1 && (
        <Row label="Break chunks at commas" note="Chunks follow the sentence's phrasing">
          <input type="checkbox" checked={r.chunkPhrase} onChange={(e) => set('reader', { chunkPhrase: e.target.checked })} />
        </Row>
      )}
      <Row label={`Word size ${r.size}px`} col keywords="text font bigger smaller">
        <input type="range" min={28} max={120} step={2} value={r.size} onChange={(e) => set('reader', { size: +e.target.value })} />
      </Row>
      <Row label="Typeface" keywords="font serif sans mono dyslexic" note="For the reading text: the focal word, guided scroll and clean-up marks.">
        <Select value={r.font} onChange={(e) => set('reader', { font: e.target.value as typeof r.font })}>
          <option value="serif">Serif</option>
          <option value="sans">Sans-serif</option>
          <option value="mono">Monospace</option>
          <option value="dyslexic">Dyslexia-friendly (if installed)</option>
        </Select>
      </Row>
    </>
  );
}

export function PacingOptions() {
  const r = useSettings((s) => s.settings.reader);
  const set = useSettings((s) => s.set);
  const ramp = r.speedRamp;
  const setRamp = (patch: Partial<typeof ramp>) => set('reader', { speedRamp: { ...ramp, ...patch } });
  return (
    <>
      <Row label="Smart pauses" keywords="pacing punctuation" note="Linger on punctuation, paragraphs & long words">
        <input type="checkbox" checked={r.smart} onChange={(e) => set('reader', { smart: e.target.checked })} />
      </Row>
      {r.smart && (
        <Row label={`Long words: ${r.lengthWeight === 0 ? 'off' : `×${r.lengthWeight.toFixed(1)}`}`} col note="Extra time for words over 8 letters">
          <input type="range" min={0} max={2} step={0.1} value={r.lengthWeight} onChange={(e) => set('reader', { lengthWeight: +e.target.value })} />
        </Row>
      )}
      <Row label={`Rare words: ${r.rarityWeight === 0 ? 'off' : `×${r.rarityWeight.toFixed(1)}`}`} col keywords="pacing rarity"
        note="More time for unfamiliar words, less for common ones. Your average pace stays the same.">
        <input type="range" min={0} max={2} step={0.1} value={r.rarityWeight} onChange={(e) => set('reader', { rarityWeight: +e.target.value })} />
      </Row>
      <Row label="Slow start" keywords="pacing ease ramp" note="Ease in over the first few words after play">
        <input type="checkbox" checked={r.ramp} onChange={(e) => set('reader', { ramp: e.target.checked })} />
      </Row>
      <Row label="Speed training" keywords="pacing ramp wpm" note="Raise your pace gradually as you read"
        status={ramp.on ? `${ramp.from} → ${ramp.to} wpm over ${ramp.minutes} min (${Math.min(ramp.minutes, Math.round(player.rampMinutes()))} min done)` : undefined}>
        <input type="checkbox" checked={ramp.on} onChange={(e) => setRamp({ on: e.target.checked })} />
      </Row>
      {ramp.on && (
        <Find text="speed training pacing ramp wpm from to minutes"><div className="row ramp-row">
          <label>From <input type="number" min={50} max={2000} step={25} value={ramp.from} onChange={(e) => setRamp({ from: +e.target.value || ramp.from })} /></label>
          <label>to <input type="number" min={50} max={2000} step={25} value={ramp.to} onChange={(e) => setRamp({ to: +e.target.value || ramp.to })} /></label>
          <label>over <input type="number" min={1} max={600} step={5} value={ramp.minutes} onChange={(e) => setRamp({ minutes: +e.target.value || ramp.minutes })} /> min</label>
        </div></Find>
      )}
      <Row label="Keep screen awake" keywords="wake lock sleep" note="Stops the display sleeping while playing" status={player.wakeLockSupported() ? undefined : 'Not supported in this browser'}>
        <input type="checkbox" checked={r.keepAwake} disabled={!player.wakeLockSupported()} onChange={(e) => set('reader', { keepAwake: e.target.checked })} />
      </Row>
    </>
  );
}

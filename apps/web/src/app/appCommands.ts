/* The app's built-in commands. Keys come from commands.ts's keymap. */
import { registerCommands, type Command } from '../commands/commands';
import { pickFile } from '../library/pick';
import * as player from '../player/player';
import { decide, runClean, undoClean, useClean } from '../state/clean';
import { useReader } from '../state/reader';
import { getSettings, useSettings } from '../state/settings';
import { applyPreset, showPanel, useWorkspace } from './workspace';
import { toast } from '../state/reader';

const hasBook = () => !!useReader.getState().book;

export const ui = {
  openPalette: () => {},
  openShortcuts: () => {},
};

function setSize(delta: number) {
  const size = Math.max(28, Math.min(120, getSettings().reader.size + delta));
  useSettings.getState().set('reader', { size });
  toast(size + 'px', 900);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}

export function registerAppCommands() {
  const wpm = () => getSettings().reader.wpm;
  const list: Command[] = [
    { id: 'player.toggle', title: 'Play / pause', category: 'Playback', run: player.toggle, when: hasBook },
    { id: 'player.faster', title: 'Faster (+25 wpm)', category: 'Playback', run: () => player.setWpm(wpm() + 25, true) },
    { id: 'player.slower', title: 'Slower (−25 wpm)', category: 'Playback', run: () => player.setWpm(wpm() - 25, true) },
    { id: 'player.faster100', title: 'Faster (+100 wpm)', category: 'Playback', run: () => player.setWpm(wpm() + 100, true) },
    { id: 'player.slower100', title: 'Slower (−100 wpm)', category: 'Playback', run: () => player.setWpm(wpm() - 100, true) },
    ...Array.from({ length: 9 }, (_, i): Command => ({
      id: `player.wpm${(i + 1) * 100}`, title: `Speed ${(i + 1) * 100} wpm`, category: 'Playback', run: () => player.setWpm((i + 1) * 100, true),
    })),
    { id: 'nav.prevWord', title: 'Previous word', category: 'Navigate', run: player.prevWord, when: hasBook },
    { id: 'nav.nextWord', title: 'Next word', category: 'Navigate', run: player.nextWord, when: hasBook },
    { id: 'nav.prevSentence', title: 'Previous sentence', category: 'Navigate', run: player.prevSentence, when: hasBook },
    { id: 'nav.nextSentence', title: 'Next sentence', category: 'Navigate', run: player.nextSentence, when: hasBook },
    { id: 'nav.prevParagraph', title: 'Previous paragraph', category: 'Navigate', run: player.prevParagraph, when: hasBook },
    { id: 'nav.nextParagraph', title: 'Next paragraph', category: 'Navigate', run: player.nextParagraph, when: hasBook },
    { id: 'nav.prevChapter', title: 'Previous chapter', category: 'Navigate', run: player.prevChapter, when: hasBook },
    { id: 'nav.nextChapter', title: 'Next chapter', category: 'Navigate', run: player.nextChapter, when: hasBook },
    { id: 'nav.chapterStart', title: 'Start of chapter', category: 'Navigate', run: player.chapterStart, when: hasBook },
    { id: 'nav.bookEnd', title: 'End of book', category: 'Navigate', run: player.bookEnd, when: hasBook },
    { id: 'nav.rewind', title: 'Rewind 10 words', category: 'Navigate', run: player.rewind, when: hasBook },
    { id: 'voice.toggle', title: 'Toggle read aloud', category: 'Voice', run: () => player.setVoiceEnabled(!getSettings().voice.enabled) },
    { id: 'voice.reset', title: 'Reset voice calibration', category: 'Voice', run: player.resetVoice },
    { id: 'view.smallerWord', title: 'Smaller word', category: 'View', run: () => setSize(-4) },
    { id: 'view.largerWord', title: 'Larger word', category: 'View', run: () => setSize(4) },
    { id: 'view.fullscreen', title: 'Toggle fullscreen', category: 'View', run: toggleFullscreen },
    {
      id: 'view.theme', title: 'Toggle light / dark', category: 'View', run: () => {
        const t = getSettings().reader.theme;
        const dark = t === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches : t === 'dark';
        useSettings.getState().set('reader', { theme: dark ? 'light' : 'dark' });
      },
    },
    { id: 'library.open', title: 'Open a book…', category: 'Library', run: () => { void pickFile(); } },
    { id: 'panel.library', title: 'Show Library', category: 'Panels', run: () => showPanel('library', true) },
    { id: 'panel.chapters', title: 'Show Chapters', category: 'Panels', run: () => showPanel('chapters', true) },
    { id: 'panel.original', title: 'Show Original page', category: 'Panels', run: () => showPanel('original', true) },
    { id: 'panel.focal', title: 'Show Focal Reader', category: 'Panels', run: () => showPanel('focal') },
    { id: 'panel.review', title: 'Show Clean-up review', category: 'Panels', run: () => showPanel('review', true) },
    { id: 'clean.rules', title: 'Clean-up: run the rules', category: 'Clean-up', run: () => { void runClean({ rulesOnly: true }); }, when: hasBook },
    { id: 'clean.ai', title: 'Clean-up: AI clean with the chosen profile', category: 'Clean-up', run: () => { showPanel('review'); void runClean(); }, when: hasBook },
    {
      id: 'clean.acceptAll', title: 'Clean-up: accept all pending marks', category: 'Clean-up', when: hasBook,
      run: () => { const m = useClean.getState().map; const n = m ? decide(m.list().filter((x) => x.status === 'pending').map((x) => x.id), 'accepted') : 0; toast(`Accepted ${n} mark${n === 1 ? '' : 's'}`, 1500); },
    },
    { id: 'clean.undo', title: 'Clean-up: undo', category: 'Clean-up', run: undoClean, when: hasBook },
    {
      id: 'clean.apply', title: 'Clean-up: toggle skipping while reading', category: 'Clean-up',
      run: () => { const on = !getSettings().clean.apply; useSettings.getState().set('clean', { apply: on }); toast(on ? 'Reading skips accepted marks' : 'Reading everything as printed', 1500); },
    },
    { id: 'panel.settings', title: 'Show Settings', category: 'Panels', run: () => showPanel('settings', true) },
    { id: 'palette.open', title: 'Command palette', category: 'App', run: () => ui.openPalette() },
    { id: 'help.shortcuts', title: 'Keyboard shortcuts', category: 'App', run: () => ui.openShortcuts() },
  ];
  const presetCommands = () => useWorkspace.getState().presets.map((p): Command => ({
    id: `preset.${p.name}`, title: `Layout: ${p.name}`, category: 'Workspace', run: () => applyPreset(p.name),
  }));
  let unregPresets = registerCommands(presetCommands());
  useWorkspace.subscribe((s, prev) => {
    if (s.presets !== prev.presets) { unregPresets(); unregPresets = registerCommands(presetCommands()); }
  });
  return registerCommands(list);
}

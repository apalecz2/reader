/* The app's built-in commands. Keys come from commands.ts's keymap. */
import { registerCommands, type Command } from '../commands/commands';
import { navigate } from './route';
import * as player from '../player/player';
import { decide, runClean, undoClean, useClean } from '../state/clean';
import { useReader } from '../state/reader';
import { hud } from '../state/notify';
import { getSettings, useSettings } from '../state/settings';
import {
  applyPreset, isPanelOpen, openControlsPanel, resetLayout, setControlsBar, showPanel, toggleControlsBar, toggleFullSpan, toggleSidebar, useWorkspace,
} from './workspace';
import { openOptions, toggleDetails } from './settingsUi';
import { isDark } from './themes';
import { scrollToVoiceSettings } from '../panels/VoicePanel';
import { isSaving, newRecording, pauseSaving, startSaving } from '../voice/savedSpeech';
import { useSession } from '../state/session';
import { toast } from '../state/reader';
import { attach, newNote, summarize } from '../state/companions';

const hasBook = () => !!useReader.getState().book;

export const ui = {
  openPalette: () => {},
  openShortcuts: () => {},
  openChatClean: () => {},
  openSettings: () => {},
};

function setSize(delta: number) {
  const size = Math.max(28, Math.min(120, getSettings().reader.size + delta));
  useSettings.getState().set('reader', { size });
  hud(size + 'px');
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
    {
      id: 'voice.save', title: 'Record this book / pause recording', category: 'Voice', when: hasBook,
      run: async () => {
        if (isSaving()) { pauseSaving(); toast('Recording paused', 1400); return; }
        const why = useSession.getState().recordingId ? startSaving() : await newRecording();
        toast(why ?? 'Recording this book · see Recording', why ? 4000 : 2200);
      },
    },
    { id: 'panel.speech', title: 'Show Recording', category: 'Panels', run: () => showPanel('speech', true) },
    { id: 'panel.voice', title: 'Show Voice (status, speed and memory)', category: 'Panels', run: () => showPanel('voice', true) },
    { id: 'view.smallerWord', title: 'Smaller word', category: 'View', run: () => setSize(-4) },
    { id: 'view.largerWord', title: 'Larger word', category: 'View', run: () => setSize(4) },
    { id: 'view.fullscreen', title: 'Toggle fullscreen', category: 'View', run: toggleFullscreen },
    { id: 'view.details', title: 'Show / hide explanations', category: 'View', run: toggleDetails },
    {
      id: 'view.theme', title: 'Toggle light / dark', category: 'View', run: () => {
        useSettings.getState().set('reader', { theme: isDark(getSettings().reader) ? 'light' : 'dark' });
      },
    },
    { id: 'panel.library', title: 'Go to the Library', category: 'Library', run: () => navigate({ page: 'library' }) },
    { id: 'panel.chapters', title: 'Show Chapters', category: 'Panels', run: () => showPanel('chapters', true) },
    { id: 'panel.original', title: 'Show Original page', category: 'Panels', run: () => showPanel('original', true) },
    { id: 'panel.focal', title: 'Show Focal Reader', category: 'Panels', run: () => showPanel('focal') },
    { id: 'view.controlsBar', title: 'Toggle controls bar', category: 'View', run: toggleControlsBar },
    { id: 'view.sidebar', title: 'Toggle side bar', category: 'View', run: toggleSidebar },
    { id: 'view.fullSpan', title: 'Swap full-height side bar / full-width controls bar', category: 'View', run: toggleFullSpan },
    { id: 'panel.controls', title: 'Open Controls as a panel (under the current page)', category: 'Panels', run: openControlsPanel },
    { id: 'panel.lab', title: 'Show Voice Lab', category: 'Panels', run: () => showPanel('lab', true) },
    { id: 'companion.note', title: 'New note on this book', category: 'Companions', run: () => void newNote(), when: hasBook },
    { id: 'companion.summaryChapter', title: 'Summarise this chapter (AI)', category: 'Companions', run: () => void summarize('chapter'), when: hasBook },
    { id: 'companion.summaryBook', title: 'Summarise the book (AI)', category: 'Companions', run: () => void summarize('book'), when: hasBook },
    { id: 'companion.attach', title: 'Attach a file to this book', category: 'Companions', run: () => attach(), when: hasBook },
    {
      id: 'view.scroll', title: 'Toggle guided scroll', category: 'View', run: () => {
        const v = getSettings().reader.view === 'scroll' ? 'rsvp' : 'scroll';
        useSettings.getState().set('reader', { view: v });
        hud(v === 'scroll' ? 'Guided scroll' : 'One at a time', 1000);
      },
    },
    {
      id: 'view.chunks', title: 'Words at a time: 1 → 2 → 3', category: 'View', run: () => {
        const n = getSettings().reader.chunkSize % 3 + 1;
        useSettings.getState().set('reader', { chunkSize: n });
        hud(n === 1 ? 'One word at a time' : `Up to ${n} words at a time`, 1000);
      },
    },
    {
      id: 'view.fixation', title: 'Word style: focus letter / bold starts / plain', category: 'View', run: () => {
        const order = ['pivot', 'bold', 'plain'] as const;
        const f = order[(order.indexOf(getSettings().reader.fixation) + 1) % 3];
        useSettings.getState().set('reader', { fixation: f });
        hud({ pivot: 'Focus letter', bold: 'Bold word starts', plain: 'Plain words' }[f], 1000);
      },
    },
    {
      id: 'reader.training', title: 'Toggle speed training', category: 'Playback', run: () => {
        const r = getSettings().reader.speedRamp;
        useSettings.getState().set('reader', { speedRamp: { ...r, on: !r.on } });
        toast(r.on ? 'Speed training off' : `Speed training: ${r.from} → ${r.to} wpm over ${r.minutes} min`, 1800);
      },
    },
    { id: 'panel.review', title: 'Show Clean-up review', category: 'Panels', run: () => showPanel('review', true) },
    { id: 'clean.rules', title: 'Clean-up: run the rules', category: 'Clean-up', run: () => { void runClean({ rulesOnly: true }); }, when: hasBook },
    { id: 'clean.ai', title: 'Clean-up: AI clean with the chosen profile', category: 'Clean-up', run: () => { showPanel('review'); void runClean(); }, when: hasBook },
    {
      id: 'clean.acceptAll', title: 'Clean-up: accept all pending marks', category: 'Clean-up', when: hasBook,
      run: () => { const m = useClean.getState().map; const n = m ? decide(m.list().filter((x) => x.status === 'pending').map((x) => x.id), 'accepted') : 0; toast(`Accepted ${n} mark${n === 1 ? '' : 's'}`, 1500); },
    },
    { id: 'clean.chat', title: 'Clean-up: use your own AI chat (copy a prompt, import the reply)…', category: 'Clean-up', run: () => ui.openChatClean(), when: hasBook },
    { id: 'clean.undo', title: 'Clean-up: undo', category: 'Clean-up', run: undoClean, when: hasBook },
    {
      id: 'clean.apply', title: 'Clean-up: toggle skipping while reading', category: 'Clean-up',
      run: () => { const on = !getSettings().clean.apply; useSettings.getState().set('clean', { apply: on }); toast(on ? 'Reading skips accepted marks' : 'Reading everything as printed', 1500); },
    },
    { id: 'settings.open', title: 'Open Settings', category: 'Settings', run: () => ui.openSettings() },
    { id: 'settings.focal', title: 'Focal Reader options (view, word style, chunks, size, typeface)', category: 'Settings', run: () => { showPanel('focal'); openOptions('focal'); } },
    {
      id: 'settings.pacing', title: 'Pacing options (smart pauses, slow start, speed training)', category: 'Settings',
      run: () => { if (!isPanelOpen('controls')) setControlsBar(true); openOptions('pacing'); },
    },
    { id: 'settings.voice', title: 'Voice settings (engine, voice, speed-up, memory)', category: 'Settings', run: scrollToVoiceSettings },
    { id: 'layout.reset', title: 'Reset layout to its preset', category: 'Workspace', run: resetLayout },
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

/* Panel registry: id → component + defaults. Panels work on the one open document; the
 * library is its own page (LibraryPage). New panels register here and become available to
 * presets and commands. */
import type { IDockviewPanelProps } from 'dockview-react';
import type { FunctionComponent } from 'react';
import { ChaptersPanel } from '../panels/ChaptersPanel';
import { CompanionPanel } from '../panels/CompanionPanel';
import { ControlsPanel } from '../panels/ControlsPanel';
import { FocalPanel } from '../panels/FocalPanel';
import { OriginalPanel } from '../panels/OriginalPanel';
import { ReviewPanel } from '../panels/ReviewPanel';
import { VoiceLabPanel } from '../panels/VoiceLabPanel';
import { SpeechPanel } from '../panels/SpeechPanel';
import { VoicePanel } from '../panels/VoicePanel';
import { COMPANION_COMPONENT, type PanelDef, type SideViewId, type StaticPanelId } from './workspace';

export const PANEL_DEFS: PanelDef[] = [
  // min sizes: the smallest each stays usable at (the focal word fits; the controls' rows and pace readout fit)
  { id: 'focal', title: 'Focal Reader', defaultPosition: 'center', minWidth: 300, minHeight: 200 },
  { id: 'controls', title: 'Controls', defaultPosition: 'below', size: 110, minWidth: 300, minHeight: 72 },
  { id: 'original', title: 'Original', defaultPosition: 'right', size: 520, minWidth: 260, minHeight: 200 },
  { id: 'chapters', title: 'Chapters', defaultPosition: 'left', size: 260, minWidth: 170, minHeight: 140 },
  { id: 'review', title: 'Clean-up', defaultPosition: 'left', size: 380, minWidth: 280, minHeight: 200 },
  { id: 'lab', title: 'Voice Lab', defaultPosition: 'left', size: 440, minWidth: 300, minHeight: 240 },
  { id: 'speech', title: 'Recording', defaultPosition: 'right', size: 380, minWidth: 280, minHeight: 200 },
  { id: 'voice', title: 'Voice', defaultPosition: 'right', size: 380, minWidth: 280, minHeight: 200 },
];

const wrap = (C: FunctionComponent<IDockviewPanelProps>): FunctionComponent<IDockviewPanelProps> => (props) => <div className="panel-root"><C {...props} /></div>;

/** The side views as they show in the side bar (no dockview props). */
export const SIDE_COMPONENTS: Record<SideViewId, FunctionComponent> = {
  chapters: ChaptersPanel, review: ReviewPanel, speech: SpeechPanel, voice: VoicePanel, lab: VoiceLabPanel,
};
export const SIDE_ICONS: Record<SideViewId, string> = { chapters: 'toc', review: 'clean', speech: 'record', voice: 'gauge', lab: 'lab' };

/** Dockview components: each registered panel, and the one that draws every companion's tab. */
export const PANEL_COMPONENTS: Record<StaticPanelId | typeof COMPANION_COMPONENT, FunctionComponent<IDockviewPanelProps>> = {
  focal: wrap(FocalPanel),
  controls: wrap(ControlsPanel),
  original: wrap(OriginalPanel),
  chapters: wrap(ChaptersPanel),
  review: wrap(ReviewPanel),
  lab: wrap(VoiceLabPanel),
  speech: wrap(SpeechPanel),
  voice: wrap(VoicePanel),
  [COMPANION_COMPONENT]: wrap(CompanionPanel),
};

/* Panel registry: id → component + defaults. New panels (Summary, Clean-up Review,
 * Voice Lab…) register here and become available to presets and commands. */
import type { IDockviewPanelProps } from 'dockview-react';
import type { FunctionComponent } from 'react';
import { ChaptersPanel } from '../panels/ChaptersPanel';
import { FocalPanel } from '../panels/FocalPanel';
import { LibraryPanel } from '../panels/LibraryPanel';
import { OriginalPanel } from '../panels/OriginalPanel';
import { ReviewPanel } from '../panels/ReviewPanel';
import { VoiceLabPanel } from '../panels/VoiceLabPanel';
import { SettingsPanel } from '../panels/SettingsPanel';
import { SpeechPanel } from '../panels/SpeechPanel';
import type { PanelDef, PanelId } from './workspace';

export const PANEL_DEFS: PanelDef[] = [
  // min sizes: the smallest each stays usable at (the focal word, controls and pace readout fit)
  { id: 'focal', title: 'Focal Reader', defaultPosition: 'center', minWidth: 300, minHeight: 300 },
  { id: 'original', title: 'Original', defaultPosition: 'right', size: 520, minWidth: 260, minHeight: 200 },
  { id: 'library', title: 'Library', defaultPosition: 'center', minWidth: 260, minHeight: 200 },
  { id: 'chapters', title: 'Chapters', defaultPosition: 'left', size: 260, minWidth: 170, minHeight: 140 },
  { id: 'settings', title: 'Settings', defaultPosition: 'right', size: 360, minWidth: 280, minHeight: 200 },
  { id: 'review', title: 'Clean-up', defaultPosition: 'left', size: 380, minWidth: 280, minHeight: 200 },
  { id: 'lab', title: 'Voice Lab', defaultPosition: 'left', size: 440, minWidth: 300, minHeight: 240 },
  { id: 'speech', title: 'Saved speech', defaultPosition: 'right', size: 380, minWidth: 280, minHeight: 200 },
];

const wrap = (C: FunctionComponent): FunctionComponent<IDockviewPanelProps> => () => <div className="panel-root"><C /></div>;

export const PANEL_COMPONENTS: Record<PanelId, FunctionComponent<IDockviewPanelProps>> = {
  focal: wrap(FocalPanel),
  original: wrap(OriginalPanel),
  library: wrap(LibraryPanel),
  chapters: wrap(ChaptersPanel),
  settings: wrap(SettingsPanel),
  review: wrap(ReviewPanel),
  lab: wrap(VoiceLabPanel),
  speech: wrap(SpeechPanel),
};

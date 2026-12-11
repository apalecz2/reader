/* Line icons (from the prototype's inline SVGs). */
const PATHS: Record<string, string> = {
  play: 'M8 5l11 7-11 7z',
  pause: 'M8 5v14M16 5v14',
  prevCh: 'M6 5v14M19 5l-9 7 9 7z',
  nextCh: 'M18 5v14M5 5l9 7-9 7z',
  prevSent: 'M12 6l-7 6 7 6zM20 6l-7 6 7 6z',
  nextSent: 'M4 6l7 6-7 6zM12 6l7 6-7 6z',
  prevWord: 'M15 6l-6 6 6 6',
  nextWord: 'M9 6l6 6-6 6',
  voice: 'M4 9v6h4l5 4V5L8 9z M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12',
  minus: 'M6 12h12',
  plus: 'M6 12h12M12 6v12',
  open: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  page: 'M6 3h9l4 4v14H6z M14 3v5h5 M9 13h7 M9 17h5',
  library: 'M4 5v15M8 5v15M12 5l4 15M17 4l3 15',
  exit: 'M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4 M10 8l-4 4 4 4 M6 12h10',
  toc: 'M4 6h16M4 12h10M4 18h13',
  settings: 'M4 7h10M18 7h2M4 17h4M12 17h8 M18 7a2 2 0 1 1-4 0a2 2 0 1 1 4 0 M12 17a2 2 0 1 1-4 0a2 2 0 1 1 4 0',
  theme: 'M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16 M12 4a8 8 0 0 1 0 16z',
  close: 'M6 6l12 12M18 6L6 18',
  target: 'M12 9a3 3 0 1 1 0 6a3 3 0 1 1 0-6 M12 2v4M12 18v4M2 12h4M18 12h4',
  look: 'M4 5.5C6.5 4.5 9.5 4.5 12 6c2.5-1.5 5.5-1.5 8-.5v13c-2.5-1-5.5-1-8 .5-2.5-1.5-5.5-1.5-8-.5z M12 6v13.5',
  command: 'M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z',
  layout: 'M3 5h18v14H3z M9 5v14 M15 5v14',
  panelBottom: 'M3 5h18v14H3z M3 14h18',
  splitDown: 'M3 5h18v14H3z M3 12h18 M12 14.5v3 M10.5 16l1.5 1.5 1.5-1.5',
  chevronDown: 'M6 9l6 6 6-6',
  sidebar: 'M3 5h18v14H3z M9 5v14',
  clean: 'M4 20l8-8 M14 4l1.2 2.8L18 8l-2.8 1.2L14 12l-1.2-2.8L10 8l2.8-1.2z M18 14l.7 1.3L20 16l-1.3.7L18 18l-.7-1.3L16 16l1.3-.7z',
  record: 'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z M5.5 11a6.5 6.5 0 0 0 13 0 M12 17.5V21',
  lab: 'M9 3h6 M10 3v6l-5.5 9.5A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.5-2.5L14 9V3 M7.5 15h9',
  toTab: 'M3 5h18v14H3z M3 9h18 M8 5v4',
  toSide: 'M3 5h18v14H3z M9 5v14 M15 12h-3 M13.5 10.5L12 12l1.5 1.5',
};

export function Icon({ name }: { name: keyof typeof PATHS | string }) {
  return <svg className="ic" viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name] || ''} /></svg>;
}

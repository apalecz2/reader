/* Guided scroll: the text flows past a fixed reading line instead of one word at a
 * time. The current word (or chunk) is highlighted and its line kept on the reading
 * line; the lines around it fade. Same player and timing as RSVP. A window of words
 * around the current one is in the DOM (books can be long); highlighting is direct
 * DOM work, not a React render per word. */
import { useLayoutEffect, useRef } from 'react';
import { chunkAt, FLAG_PARA_END, FLAG_SKIP } from '@reader/core';
import * as player from '../player/player';
import { useClean } from '../state/clean';
import { useReader } from '../state/reader';
import { useSettings } from '../state/settings';

const BEFORE = 400, AFTER = 1200, MARGIN = 150;
const LINE_AT = 0.38; // the reading line, as a fraction of the view's height

export function ScrollView() {
  const hostRef = useRef<HTMLDivElement>(null);
  const size = useSettings((s) => s.settings.reader.size);

  useLayoutEffect(() => {
    const host = hostRef.current!;
    const text = host.querySelector('.sv-text') as HTMLDivElement;
    let lo = 0, hi = 0, spans = new Map<number, HTMLSpanElement>(), cur: HTMLSpanElement[] = [], lineTop = -1;

    const build = () => {
      const st = player.stream();
      text.replaceChildren();
      spans = new Map(); cur = []; lineTop = -1;
      if (!st) return;
      const i = useReader.getState().index;
      lo = Math.max(0, i - BEFORE);
      hi = Math.min(st.words.length, i + AFTER);
      // start at a paragraph start when one is near, so the first paragraph isn't cut
      for (let j = lo; j > Math.max(0, lo - 200); j--) if (st.flags[j - 1] & FLAG_PARA_END) { lo = j; break; }
      let p = document.createElement('p');
      for (let j = lo; j < hi; j++) {
        if (!(st.flags[j] & FLAG_SKIP)) {
          const sp = document.createElement('span');
          sp.textContent = st.words[j];
          sp.dataset.i = String(j);
          p.append(sp, ' ');
          spans.set(j, sp);
        }
        if (st.flags[j] & FLAG_PARA_END || j === hi - 1) { if (p.childNodes.length) text.append(p); p = document.createElement('p'); }
      }
    };

    const show = (smooth: boolean) => {
      const st = player.stream();
      if (!st) return;
      const i = useReader.getState().index;
      if (i < lo + MARGIN && lo > 0 || i > hi - MARGIN && hi < st.words.length || !spans.size) build();
      for (const sp of cur) sp.classList.remove('cur');
      const [a, b] = chunkAt(st, i, player.chunkOptions());
      cur = [];
      for (let j = a; j < b; j++) { const sp = spans.get(j); if (sp) { sp.classList.add('cur'); cur.push(sp); } }
      const first = cur[0] ?? spans.get(i);
      if (!first) return;
      if (first.offsetTop !== lineTop) {
        lineTop = first.offsetTop;
        host.scrollTo({ top: lineTop - host.clientHeight * LINE_AT + first.offsetHeight / 2, behavior: smooth ? 'smooth' : 'auto' });
      }
    };

    build();
    show(false);
    const offReader = useReader.subscribe((s, p) => {
      if (s.book !== p.book) { build(); show(false); } else if (s.index !== p.index) show(s.playing && s.jumpSeq === p.jumpSeq);
    });
    const offClean = useClean.subscribe((s, p) => { if (s.plan !== p.plan) { build(); show(false); } });
    const onClick = (e: MouseEvent) => {
      const i = (e.target as HTMLElement).dataset?.i;
      if (i != null) player.go(+i);
    };
    text.addEventListener('click', onClick);
    const ro = new ResizeObserver(() => { lineTop = -1; show(false); });
    ro.observe(host);
    return () => { offReader(); offClean(); ro.disconnect(); text.removeEventListener('click', onClick); };
  }, []);

  return (
    <div className="scrollview" ref={hostRef} style={{ ['--sv-size' as any]: Math.max(17, Math.round(size * 0.36)) + 'px', ['--sv-line' as any]: LINE_AT * 100 + '%' }}>
      <div className="sv-text" />
    </div>
  );
}

/* Command palette (Ctrl/Cmd+K) and the keyboard shortcuts sheet. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { allCommands, displayKey, keysFor, runCommand } from '../commands/commands';
import { Icon } from '../panels/icons';
import { inPopover } from './settingsUi';

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);

  const items = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return allCommands()
      .filter((c) => c.id !== 'palette.open')
      .filter((c) => { const t = `${c.category} ${c.title}`.toLowerCase(); return words.every((w) => t.includes(w)); })
      .sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
  }, [q]);

  const run = (id: string) => { onClose(); setTimeout(() => runCommand(id), 0); };

  return (
    <div className="modal" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <input ref={inputRef} type="search" placeholder="Type a command…" value={q}
          onChange={(e) => { setQ(e.target.value); setSel(0); }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.preventDefault(); onClose(); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(items.length - 1, s + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
            else if (e.key === 'Enter' && items[sel]) { e.preventDefault(); run(items[sel].id); }
          }} />
        <div className="palette-list">
          {items.map((c, i) => (
            <button key={c.id} className={'palette-item' + (i === sel ? ' sel' : '')} onMouseEnter={() => setSel(i)} onClick={() => run(c.id)}>
              <span className="cat">{c.category}</span><span className="title">{c.title}</span>
              <span className="palette-keys">{keysFor(c.id).slice(0, 1).map((k) => <kbd key={k}>{displayKey(k)}</kbd>)}</span>
            </button>
          ))}
          {!items.length && <div className="panel-empty">No matching commands</div>}
        </div>
      </div>
    </div>
  );
}

export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  const groups = new Map<string, { title: string; keys: string[] }[]>();
  for (const c of allCommands()) {
    const keys = keysFor(c.id);
    if (!keys.length || c.id.startsWith('player.wpm')) continue;
    if (!groups.has(c.category)) groups.set(c.category, []);
    groups.get(c.category)!.push({ title: c.title, keys });
  }
  useEffect(() => {
    const fn = (e: KeyboardEvent) => { if ((e.key === 'Escape' && !inPopover(e)) || e.key === '?') { e.preventDefault(); e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', fn, true);
    return () => window.removeEventListener('keydown', fn, true);
  }, [onClose]);
  return (
    <div className="modal" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card" role="dialog" aria-label="Keyboard shortcuts">
        <div className="modal-head"><h2>Keyboard shortcuts</h2><button className="icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)"><Icon name="close" /></button></div>
        <div className="keys">
          {[...groups].map(([cat, list]) => list.map((x) => (
            <div key={cat + x.title}><span>{x.keys.map((k) => <kbd key={k}>{displayKey(k)}</kbd>)}</span><span>{x.title}</span></div>
          )))}
          <div><span><kbd>1</kbd>–<kbd>9</kbd></span><span>Speed presets (100–900 wpm)</span></div>
        </div>
      </div>
    </div>
  );
}

/* Command palette (Ctrl/Cmd+K) and the keyboard shortcuts sheet. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { allCommands, displayKey, keysFor, runCommand } from '../commands/commands';
import { Icon } from '../panels/icons';
import { Dialog } from './Dialog';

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
    <Dialog label="Command palette" onClose={onClose}>
      <div className="palette">
        <input ref={inputRef} type="search" placeholder="Type a command…" value={q}
          onChange={(e) => { setQ(e.target.value); setSel(0); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(items.length - 1, s + 1)); }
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
    </Dialog>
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
  return (
    <Dialog label="Keyboard shortcuts" onClose={onClose}>
      <div className="modal-card">
        <div className="modal-head"><h2>Keyboard shortcuts</h2><button className="icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)"><Icon name="close" /></button></div>
        {[...groups].map(([cat, list]) => (
          <section key={cat} className="keys-group">
            <h3>{cat}</h3>
            <div className="keys">
              {list.map((x) => (
                <div key={x.title}><span>{x.keys.map((k) => <kbd key={k}>{displayKey(k)}</kbd>)}</span><span>{x.title}</span></div>
              ))}
              {cat === 'Playback' && <div><span><kbd>1</kbd>–<kbd>9</kbd></span><span>Speed presets (100–900 wpm)</span></div>}
            </div>
          </section>
        ))}
      </div>
    </Dialog>
  );
}

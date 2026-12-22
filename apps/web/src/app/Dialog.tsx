/* The app's dialogs: the browser's own modal <dialog>, so focus stays inside, the page behind can't be
 * reached, and closing gives focus back. The element is the full-window backdrop; its children are the card. */
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { create } from 'zustand';
import { NoticeIsland } from './Notifications';

export function Dialog({ label, className = '', onClose, onEscape = onClose, children }: {
  label: string; className?: string; onClose: () => void; onEscape?: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close(); // while still in the page: this is what restores focus
  }, []);
  return (
    <dialog ref={ref} className={`modal ${className}`} aria-label={label}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); onEscape(); } }}
      // Escape with nothing focused, or a phone's back gesture (a file input's own "cancel" bubbles here too)
      onCancel={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); onClose(); } }}>
      {children}
      {/* the page's messages would be behind the backdrop */}
      <NoticeIsland />
    </dialog>
  );
}

interface Ask { title: string; body?: string; action: string }
const useAsk = create<{ ask: (Ask & { answer: (ok: boolean) => void }) | null }>(() => ({ ask: null }));

/** Ask before something that can't be undone. `action` names the button that does it. */
export function confirmAction(ask: Ask): Promise<boolean> {
  useAsk.getState().ask?.answer(false);
  return new Promise((resolve) => {
    useAsk.setState({ ask: { ...ask, answer: (ok) => { useAsk.setState({ ask: null }); resolve(ok); } } });
  });
}

/** Draws confirmAction's question: mounted once. */
export function ConfirmHost() {
  const ask = useAsk((s) => s.ask);
  if (!ask) return null;
  return (
    <Dialog label={ask.title} className="confirm" onClose={() => ask.answer(false)}>
      <div className="modal-card">
        <h2>{ask.title}</h2>
        {ask.body && <p>{ask.body}</p>}
        <div className="confirm-btns">
          <button className="btn" onClick={() => ask.answer(false)}>Cancel</button>
          <button className="btn destructive" onClick={() => ask.answer(true)}>{ask.action}</button>
        </div>
      </div>
    </Dialog>
  );
}

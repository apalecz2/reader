/* Clean up with your own AI chat: build a prompt (what to skip, what to say differently),
 * copy it into any AI with the original file attached, then paste the reply back here.
 * The reply's marks land in a clean-up as pending marks, reviewed like any other run. */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CHAT_OPTIONS, CHAT_PRESETS, chatLabel, chatPrompt, type ChatAction, type ChatImport, type ChatPreset, type ChatPrefs,
} from '@reader/ai';
import { api } from '../library/api';
import { showPanel } from '../app/workspace';
import { importChatMarks, previewChatReply, useClean } from '../state/clean';
import { toast, toastError, useReader } from '../state/reader';
import { isSample, useSession } from '../state/session';
import { useSettings } from '../state/settings';
import { Icon } from './icons';
import { Select } from '../app/Select';
import { inPopover } from '../app/settingsUi';

const ACTION_LABEL: Record<ChatAction, string> = { skip: 'Skip', say: 'Speak as', keep: 'Keep' };
const PRESETS = Object.keys(CHAT_PRESETS) as Exclude<ChatPreset, 'custom'>[];

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function ChatCleanDialog({ onClose }: { onClose: () => void }) {
  const book = useReader((s) => s.book);
  const doc = useSession((s) => s.doc);
  const docId = useSession((s) => s.docId);
  const cleanup = useClean((s) => s.cleanup);
  const chat = useSettings((s) => s.settings.clean.chat);
  const set = useSettings((s) => s.set);
  const [tab, setTab] = useState<'prompt' | 'import'>('prompt');
  const [part, setPart] = useState('');
  const [copied, setCopied] = useState(false);
  const [reply, setReply] = useState('');
  const [preview, setPreview] = useState<ChatImport | null>(null);
  const [into, setInto] = useState<'new' | 'current'>('new');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const fn = (e: KeyboardEvent) => { if (e.key === 'Escape' && !inPopover(e)) { e.preventDefault(); e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', fn, true);
    return () => window.removeEventListener('keydown', fn, true);
  }, [onClose]);

  const actions = chat.preset === 'custom' ? chat.actions : CHAT_PRESETS[chat.preset].actions;
  const prefs: ChatPrefs = { preset: chat.preset, actions, instructions: chat.instructions, part };
  const fileName = doc?.name ?? '';
  const prompt = useMemo(() => chatPrompt(prefs, { title: book?.title, file: fileName }), // eslint-disable-line react-hooks/exhaustive-deps
    [chat, part, book?.title, fileName]);

  const setChat = (patch: Partial<typeof chat>) => set('clean', { chat: { ...chat, ...patch } });
  const setAction = (id: string, a: ChatAction) => setChat({ preset: 'custom', actions: { ...actions, [id]: a } });

  // the reply, placed in the book as you paste
  useEffect(() => {
    if (!reply.trim()) { setPreview(null); return; }
    let live = true;
    const t = setTimeout(() => { void previewChatReply(reply).then((p) => { if (live) setPreview(p); }); }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [reply, book]);

  const copy = async () => {
    const ok = await copyText(prompt);
    setCopied(ok);
    if (ok) setTimeout(() => setCopied(false), 2000);
    else toast('Couldn’t copy: select the prompt and copy it yourself', 3000);
  };

  const getFile = async () => {
    if (!docId) return;
    try { download(await api.file(docId), fileName || 'book'); } catch (e) { toastError(`Couldn’t download the file: ${(e as Error).message}`, 4000); }
  };

  const doImport = async () => {
    setBusy(true);
    try {
      const r = await importChatMarks(reply, { into: cleanup ? into : 'new', name });
      if (r && r.proposals.length) { showPanel('review'); onClose(); }
    } finally { setBusy(false); }
  };

  const noBook = !book || !docId || isSample();
  const placed = preview?.proposals.length ?? 0;

  return (
    <div className="modal" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card chat-card" role="dialog" aria-label="Clean up with your own AI">
        <div className="modal-head">
          <h2>Clean up with your own AI</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)"><Icon name="close" /></button>
        </div>
        <p className="chat-intro">
          Use any AI chat you like (Claude, ChatGPT, Gemini, Copilot…) to decide what to skip and how things should be read aloud.
          You give it a prompt and the book’s file, then paste its reply back here. Every mark comes in as a suggestion for you to review.
        </p>
        <div className="chat-tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'prompt'} className={'chip' + (tab === 'prompt' ? ' on' : '')} onClick={() => setTab('prompt')}>1 · Make the prompt</button>
          <button role="tab" aria-selected={tab === 'import'} className={'chip' + (tab === 'import' ? ' on' : '')} onClick={() => setTab('import')}>2 · Import the reply</button>
        </div>

        {tab === 'prompt' && (
          <div className="chat-grid">
            <div className="chat-opts">
              <h3>What should be cleaned?</h3>
              <div className="chat-presets">
                {PRESETS.map((p) => (
                  <button key={p} className={'chat-preset' + (chat.preset === p ? ' on' : '')} onClick={() => setChat({ preset: p, actions: {} })}>
                    <b>{CHAT_PRESETS[p].label}</b><span>{CHAT_PRESETS[p].note}</span>
                  </button>
                ))}
                {chat.preset === 'custom' && <div className="review-note">Custom: your own choices below.</div>}
              </div>
              <div className="chat-cats">
                {CHAT_OPTIONS.map((o) => {
                  const cur = actions[o.id] ?? 'keep';
                  return (
                    <div key={o.id} className="chat-cat">
                      <span>{chatLabel(o.id)}</span>
                      <span className="seg" role="radiogroup" aria-label={chatLabel(o.id)}>
                        {o.actions.map((a) => (
                          <button key={a} role="radio" aria-checked={cur === a} className={cur === a ? 'on ' + a : ''} onClick={() => setAction(o.id, a)}>{ACTION_LABEL[a]}</button>
                        ))}
                      </span>
                    </div>
                  );
                })}
              </div>
              <label className="chat-field">Your own instructions (optional)
                <textarea rows={2} placeholder="e.g. “skip the Greek quotations”, “say ‘Mr.’ as ‘Mister’”" defaultValue={chat.instructions}
                  onBlur={(e) => { if (e.target.value !== chat.instructions) setChat({ instructions: e.target.value }); }} />
              </label>
              <label className="chat-field">Only this part (optional, for long books)
                <input type="text" placeholder="e.g. chapters 1–5, or pages 1–80" value={part} onChange={(e) => setPart(e.target.value)} />
              </label>
            </div>

            <div className="chat-side">
              <ol className="chat-steps">
                <li>Choose what to clean. The prompt updates as you go.</li>
                <li><button className="btn primary small" onClick={() => void copy()}>{copied ? 'Copied ✓' : 'Copy the prompt'}</button></li>
                <li>Open a <b>new chat</b> with your AI. Paste the prompt and <b>attach the original file</b>
                  {fileName ? <> (<i>{fileName}</i>{docId && !isSample() ? <>, <button className="btn link" onClick={() => void getFile()}>download it</button></> : null})</> : null}. Send it.
                  If your AI has a place for custom or system instructions (a project or a custom GPT), you can paste the prompt there instead.</li>
                <li>If a reply ends with <code>CONTINUE</code>, answer “continue” until it says <code>"done": true</code>. For a long book,
                  fill in “Only this part” and do one part per chat.</li>
                <li>Copy every JSON block it gave you and go to <button className="btn link" onClick={() => setTab('import')}>2 · Import the reply</button>.</li>
              </ol>
              <div className="chat-prompt-head">
                <span>The prompt · {prompt.length.toLocaleString()} characters</span>
                <button className="btn small" onClick={() => void copy()}>{copied ? 'Copied ✓' : 'Copy'}</button>
              </div>
              <pre className="chat-prompt" tabIndex={0}>{prompt}</pre>
            </div>
          </div>
        )}

        {tab === 'import' && (
          <div className="chat-import">
            {noBook && <div className="review-note warn">Open a book from your library first: imported marks are kept with its clean-ups.</div>}
            <ol className="chat-steps">
              <li>Paste your AI’s reply below: the whole reply is fine, or every JSON block if it took several. You can also open a saved file.</li>
              <li>Check what was found. Marks that couldn’t be found in this book are listed, with the reason.</li>
              <li>Import, then review the marks in Clean-up review: accept what you want read that way.</li>
            </ol>
            <textarea className="chat-reply" rows={10} spellCheck={false} placeholder={'```json\n{"format": "reader-cleanup", "marks": [ … ]}\n```'}
              value={reply} onChange={(e) => setReply(e.target.value)} aria-label="Your AI's reply" />
            <div className="review-line">
              <button className="btn" onClick={() => fileRef.current?.click()}>Open a file…</button>
              {reply && <button className="btn" onClick={() => setReply('')}>Clear</button>}
              <input ref={fileRef} type="file" accept=".json,.txt,.md,application/json,text/plain" hidden
                onChange={(e) => { const f = e.target.files?.[0]; if (f) void f.text().then(setReply); e.target.value = ''; }} />
            </div>
            {reply.trim() && preview && (
              <div className="chat-preview">
                {!preview.blocks
                  ? <div className="review-note warn">No marks found. Paste the JSON block(s) from the reply, the part in <code>{'{"marks": […]}'}</code>.</div>
                  : <div className="review-note">
                      Found <b>{preview.total}</b> mark{preview.total === 1 ? '' : 's'} in {preview.blocks} block{preview.blocks === 1 ? '' : 's'}:
                      {' '}<b>{placed}</b> placed in the book{preview.unplaced.length ? <>, <b>{preview.unplaced.length}</b> couldn’t be placed</> : null}.
                    </div>}
                {preview.incomplete && <div className="review-note warn">The last block says it isn’t done. Ask your AI to “continue” and paste the rest here too.</div>}
                {!!preview.unplaced.length && (
                  <details className="chat-unplaced">
                    <summary>Couldn’t place {preview.unplaced.length}</summary>
                    <ul>{preview.unplaced.slice(0, 50).map((u, i) => <li key={i}>{u.why}</li>)}</ul>
                    {preview.unplaced.length > 50 && <div className="review-note">…and {preview.unplaced.length - 50} more</div>}
                  </details>
                )}
              </div>
            )}
            <div className="review-line">
              {cleanup
                ? <Select value={into} aria-label="Where the marks go" onChange={(e) => setInto(e.target.value as 'new' | 'current')}>
                    <option value="new">into a new clean-up</option>
                    <option value="current">into “{cleanup.name}”</option>
                  </Select>
                : <span className="review-note">Into a new clean-up</span>}
              {(!cleanup || into === 'new') && (
                <input type="text" className="chat-name" placeholder="AI chat" aria-label="Clean-up name" value={name} onChange={(e) => setName(e.target.value)} />
              )}
              <button className="btn primary" disabled={noBook || busy || !placed} onClick={() => void doImport()}>
                {busy ? 'Importing…' : `Import ${placed || ''} mark${placed === 1 ? '' : 's'}`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

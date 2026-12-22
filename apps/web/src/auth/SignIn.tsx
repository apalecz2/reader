/* Signing in (the cloud build only): an email link, or an OAuth provider. And the account menu on
 * the library page: storage, export, sign out, delete the account. */
import { useState } from 'react';
import { api, why } from '../library/api';
import { useLibrary } from '../library/library';
import { confirmAction } from '../app/Dialog';
import { toast, toastError } from '../state/reader';
import { OAUTH, signInWithEmail, signInWithProvider, signOut, useAuth } from './auth';

const LABEL: Record<string, string> = { github: 'GitHub', google: 'Google', gitlab: 'GitLab', azure: 'Microsoft', apple: 'Apple', discord: 'Discord' };

export function SignInPage() {
  const loading = useAuth((s) => s.status === 'loading');
  const [email, setEmail] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [error, setError] = useState('');

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    setState('sending'); setError('');
    try { await signInWithEmail(email.trim()); setState('sent'); } catch (err) { console.error(err); setError('Couldn’t send the sign-in link. Check the address, then try again.'); setState('idle'); }
  };

  return (
    <div className="library library-page signin-page">
      <div className="empty-card signin-card">
        <div className="empty-word"><span>Re</span><b>a</b><span>d</span></div>
        {loading ? <p>Signing in…</p> : state === 'sent' ? (
          <>
            <h2>Check your email</h2>
            <p>We sent a sign-in link to <strong>{email}</strong>. Open it on this device.</p>
            <button className="btn small ghost" onClick={() => setState('idle')}>Use another address</button>
          </>
        ) : (
          <>
            <h2>Sign in to your library</h2>
            <form className="signin-form" onSubmit={send}>
              <label htmlFor="signin-email">Email</label>
              <input id="signin-email" className="lib-search" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
              <button className="btn primary" disabled={state === 'sending'}>{state === 'sending' ? 'Sending…' : 'Email me a sign-in link'}</button>
            </form>
            {OAUTH.length > 0 && (
              <div className="signin-oauth">
                {OAUTH.map((p) => (
                  <button key={p} className="btn" onClick={() => void signInWithProvider(p).catch((err) => { console.error(err); setError('Couldn’t sign in with that account. Try again.'); })}>
                    Continue with {LABEL[p] ?? p}
                  </button>
                ))}
              </div>
            )}
            {error && <p className="signin-error" role="alert">{error}</p>}
          </>
        )}
      </div>
    </div>
  );
}

const fmtMB = (b: number) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB');

/** The signed-in account, on the library page. */
export function AccountMenu() {
  const email = useAuth((s) => s.email);
  const me = useLibrary((s) => s.me);
  const [open, setOpen] = useState(false);

  const exportAll = async () => {
    try {
      const b = await api.exportAll();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = 'reader-export.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    } catch (e) { toastError(`Couldn’t export your data: ${why(e)}`, 4000); }
  };
  const remove = async () => {
    if (!(await confirmAction({ title: 'Delete your account?', body: 'Your library, clean-ups, notes, recordings and settings are deleted from the server. This can’t be undone.', action: 'Delete account' }))) return;
    try { await api.removeAccount(); toast('Account deleted', 2500); await signOut(); } catch (e) { toastError(`Couldn’t delete the account: ${why(e)}`, 5000); }
  };

  return (
    <div className="account-menu">
      <button className="btn" aria-expanded={open} onClick={() => setOpen(!open)} title={email ?? ''}>{email ?? 'Account'}</button>
      {open && (
        <div className="account-pop" role="menu">
          {me && <p className="account-storage">
            {fmtMB(me.storage.used)}{me.storage.quota != null ? ` of ${fmtMB(me.storage.quota)}` : ''} stored
            <small>{me.storeFiles ? 'Book files are kept on the server.' : 'Book files stay on your devices.'}</small>
          </p>}
          <button className="btn small ghost" role="menuitem" onClick={() => void exportAll()}>Export my data</button>
          <button className="btn small ghost" role="menuitem" onClick={() => void signOut()}>Sign out</button>
          <button className="btn small ghost danger" role="menuitem" onClick={() => void remove()}>Delete account…</button>
        </div>
      )}
    </div>
  );
}

/* The app's one toast: over everything, whichever page or panels are showing. */
import { useEffect, useState } from 'react';
import { useReader } from '../state/reader';

export function Toast() {
  const toast = useReader((s) => s.toast);
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!toast) return;
    const left = toast.at + toast.ms - Date.now(); // a remount doesn't replay old messages
    if (left <= 0) return;
    setShow(true);
    const t = setTimeout(() => setShow(false), left);
    return () => clearTimeout(t);
  }, [toast]);
  return <div className={'toast' + (show ? ' show' : '')} role="status" aria-live="polite">{toast?.text}</div>;
}

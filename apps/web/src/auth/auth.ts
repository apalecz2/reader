/* Accounts, in the cloud build only (VITE_SUPABASE_URL set at build time). A self-hosted build has
 * no login: its server has one owner, and the network decides who reaches it.
 *
 * Supabase does the signing in (email link, or the OAuth providers in VITE_SUPABASE_OAUTH) and
 * keeps the session fresh; supabase-js is loaded only by the cloud build. The API gets the access
 * token on every request (library/api.ts). */
import type { SupabaseClient } from '@supabase/supabase-js';
import { create } from 'zustand';

const env = import.meta.env as Record<string, string | undefined>;
const URL_ = env.VITE_SUPABASE_URL || '';
const KEY = env.VITE_SUPABASE_ANON_KEY || '';

/** Is this the cloud build (accounts)? */
export const CLOUD = !!URL_;
/** OAuth providers offered on the sign-in page (e.g. "github,google"), as set up in Supabase. */
export const OAUTH = (env.VITE_SUPABASE_OAUTH || '').split(',').map((s) => s.trim()).filter(Boolean);

export interface AuthState {
  /** off: self-hosted (no accounts). */
  status: 'off' | 'loading' | 'signedOut' | 'signedIn';
  userId: string | null;
  email: string | null;
}

export const useAuth = create<AuthState>(() => ({ status: CLOUD ? 'loading' : 'off', userId: null, email: null }));

let client: SupabaseClient | null = null;
let token: string | null = null;
const userChanged = new Set<(id: string | null) => void>();

/** Run `fn` when the signed-in user changes (to switch per-user caches). */
export function onUserChange(fn: (id: string | null) => void): () => void {
  userChanged.add(fn);
  return () => userChanged.delete(fn);
}

function setUser(id: string | null, email: string | null) {
  const before = useAuth.getState().userId;
  useAuth.setState({ status: id ? 'signedIn' : 'signedOut', userId: id, email });
  if (before !== id) for (const fn of userChanged) fn(id);
}

/** Start: restore the session (and finish a sign-in that came back through a link). */
export async function initAuth(): Promise<void> {
  if (!CLOUD || client) return;
  const { createClient } = await import('@supabase/supabase-js');
  client = createClient(URL_, KEY, { auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  client.auth.onAuthStateChange((_event, session) => {
    token = session?.access_token ?? null;
    setUser(session?.user.id ?? null, session?.user.email ?? null);
  });
  const { data } = await client.auth.getSession();
  token = data.session?.access_token ?? null;
  setUser(data.session?.user.id ?? null, data.session?.user.email ?? null);
}

/** The access token now, without waiting (for requests sent as the page closes). */
export const currentToken = (): string | null => token;

/** A valid access token (refreshed if it expired); null when signed out or self-hosted. */
export async function accessToken(): Promise<string | null> {
  if (!client) return null;
  const { data } = await client.auth.getSession();
  token = data.session?.access_token ?? null;
  return token;
}

const back = () => location.origin + location.pathname + location.search;

/** Send a sign-in link to `email`. */
export async function signInWithEmail(email: string): Promise<void> {
  const { error } = await client!.auth.signInWithOtp({ email, options: { emailRedirectTo: back() } });
  if (error) throw error;
}

export async function signInWithProvider(provider: string): Promise<void> {
  const { error } = await client!.auth.signInWithOAuth({ provider: provider as any, options: { redirectTo: back() } });
  if (error) throw error;
}

/** The server refused the token (expired beyond refresh, or the account was deleted). */
export function sessionLost(): void {
  if (!CLOUD || useAuth.getState().status !== 'signedIn') return;
  void signOut();
}

export async function signOut(): Promise<void> {
  token = null;
  await client?.auth.signOut().catch(() => {});
  setUser(null, null);
}

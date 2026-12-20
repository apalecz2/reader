/* Accounts for the cloud journeys, without Supabase: sessions signed with the test secret that
 * cloud-server.ts trusts, put where supabase-js keeps its session, and its auth API stubbed. */
import { SignJWT } from 'jose';
import type { BrowserContext, Page } from '@playwright/test';

/** Never contacted: the cloud build is made with it, and the browser's requests to it are stubbed. */
export const SUPABASE_URL = 'http://supabase.test';
export const JWT_SECRET = 'e2e-secret-e2e-secret-e2e-secret-e2e';
/** supabase-js's default storage key: sb-<first label of the project's host>-auth-token. */
const STORAGE_KEY = 'sb-supabase-auth-token';

export interface Account { id: string; email: string }

export async function sessionFor(a: Account) {
  const now = Math.floor(Date.now() / 1000);
  const access_token = await new SignJWT({ role: 'authenticated', email: a.email })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(a.id).setIssuer(`${SUPABASE_URL}/auth/v1`).setAudience('authenticated')
    .setIssuedAt(now).setExpirationTime(now + 3600).sign(new TextEncoder().encode(JWT_SECRET));
  const user = { id: a.id, aud: 'authenticated', role: 'authenticated', email: a.email, app_metadata: { provider: 'email' }, user_metadata: {}, created_at: new Date().toISOString() };
  return { access_token, refresh_token: 'e2e-refresh', token_type: 'bearer', expires_in: 3600, expires_at: now + 3600, user };
}

/** Answer supabase-js's auth calls (sign out, who am I) so nothing leaves the machine. */
export async function stubSupabase(context: BrowserContext) {
  await context.route(`${SUPABASE_URL}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/logout')) return route.fulfill({ status: 204 });
    if (path.endsWith('/otp')) return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'not stubbed', path }) });
  });
}

/** Sign this page in as `a`: store the session as supabase-js would, and reload. */
export async function signIn(page: Page, a: Account) {
  const s = await sessionFor(a);
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [STORAGE_KEY, JSON.stringify(s)] as const);
  await page.reload();
  await page.locator('.library-page:not(.signin-page)').waitFor();
}

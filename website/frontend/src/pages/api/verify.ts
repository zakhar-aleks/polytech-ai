import type { APIRoute } from 'astro';
import { getApiFetcher } from '../../lib/backend';

const BACKEND_URL = (import.meta.env.BACKEND_URL || process.env.BACKEND_URL || 'http://localhost:3000').replace(/\/$/, '');

/** OTP step 2: verify the code emailed to the @lpnu.ua mailbox, then set the session cookie. */
export const POST: APIRoute = async (Astro) => {
  const fd = await Astro.request.formData();
  const email = String(fd.get('email') || '').trim();
  const code = String(fd.get('code') || '').trim();
  const fetcher = getApiFetcher(Astro);
  const res = await (fetcher
    ? fetcher.fetch('https://api.internal/auth/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, code }) })
    : fetch(`${BACKEND_URL}/auth/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, code }) }));
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.sessionToken) {
    return Response.json({ ok: false, error: data?.error || `Невірний код (HTTP ${res.status})` }, { status: 400 });
  }
  // Cookie must never outlive the KV session: KV expirationTtl is counted server-side
  // from the write and edge-enforced, so it can expire before the browser drops the
  // cookie. Shave 2 minutes off the cookie so the clean "cookie gone -> 401" path wins.
  const ttl = data.ttlSec || 3600;
  Astro.cookies.set('polytech_session', data.sessionToken, {
    httpOnly: true,
    secure: Astro.url.protocol === 'https:',
    sameSite: 'lax',
    path: '/',
    maxAge: Math.max(60, ttl - 120),
  });
  return Response.json({ ok: true, token: data.sessionToken, ttlSec: data.ttlSec });
};

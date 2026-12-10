/** Server-side client for the Polytech AI API worker.
 * Runs only in Astro server code. Prefers the Cloudflare service binding
 * (env.API) when present; falls back to the public BACKEND_URL. */

const BACKEND_URL = (import.meta.env.BACKEND_URL || process.env.BACKEND_URL || 'http://localhost:3000').replace(/\/$/, '');

export { BACKEND_URL };

/** Cloudflare service binding fetcher, if the runtime exposes it. */
export function getApiFetcher(Astro: any): { fetch: (url: string, init?: any) => Promise<Response> } | undefined {
  return Astro?.locals?.runtime?.env?.API;
}

function apiFetch(fetcher: any, path: string, init?: any): Promise<Response> {
  if (fetcher) return fetcher.fetch(`https://api.internal${path}`, init); // host is ignored by service bindings
  return fetch(`${BACKEND_URL}${path}`, init);
}

export async function backendLogin(email: string, fetcher?: any) {
  const res = await apiFetch(fetcher, '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export async function backendChat(
  token: string,
  message: string,
  history: Array<{ role: string; content: string }> = [],
  fetcher?: any,
  enc?: string,
  pqc?: string,
  encHistory?: string,
) {
  const body: any = enc ? { enc: JSON.parse(enc) } : { message, history: history.slice(-8) };
  if (enc && pqc) body.pqc = JSON.parse(pqc); // post-quantum v2 envelope (ML-KEM-768)
  if (enc && encHistory) body.encHistory = JSON.parse(encHistory); // encrypted chat history (same key)
  const res = await apiFetch(fetcher, '/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Cache-Control': 'no-store',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Raw (unparsed) /chat call — used for SSE streaming passthrough. */
export async function backendChatRaw(
  token: string,
  enc: string,
  pqc: string,
  encHistory: string | undefined,
  fetcher?: any,
): Promise<Response> {
  const body: any = { enc: JSON.parse(enc), stream: true };
  if (pqc) body.pqc = JSON.parse(pqc);
  if (encHistory) body.encHistory = JSON.parse(encHistory);
  return apiFetch(fetcher, '/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Cache-Control': 'no-store',
    },
    body: JSON.stringify(body),
  });
}

/** Server public PQC keys (ML-KEM-768 KEM + ML-DSA-65 signature) for the E2E v2 handshake. */
export async function backendPqcKeys(fetcher?: any) {
  const res = await apiFetch(fetcher, '/pqc/keys', { headers: { 'Cache-Control': 'no-store' } });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export async function backendHistory(token: string, fetcher?: any) {
  const res = await apiFetch(fetcher, '/chat/history', {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.json().catch(() => ({ enabled: false, conversations: [] }));
}

/** Session check: 200 { email } when the Bearer token is valid, else 401. */
export async function backendMe(token: string, fetcher?: any) {
  const res = await apiFetch(fetcher, '/auth/me', {
    headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-store' },
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Right to be forgotten: deletes the session server-side and tombstones the token. */
export async function backendDeleteAccount(token: string, fetcher?: any) {
  const res = await apiFetch(fetcher, '/auth/delete', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-store' },
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export async function backendLogout(token: string, fetcher?: any) {
  await apiFetch(fetcher, '/auth/logout', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => void 0);
}

export function getSessionToken(Astro: any): string | undefined {
  return Astro.cookies.get('polytech_session')?.value;
}

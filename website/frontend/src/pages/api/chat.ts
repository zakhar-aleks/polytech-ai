import type { APIRoute } from 'astro';
import { backendChat, backendChatRaw, getSessionToken, getApiFetcher } from '../../lib/backend';
import { renderAnswer, esc } from '../../lib/render';
import { renderMathInHtml } from '../../lib/math';

/**
 * HTMX endpoint. If the browser sent an E2E-encrypted prompt (`enc`), the
 * ciphertext is forwarded as-is and the encrypted answer is wrapped in HTML
 * shells carrying `data-enc` — decrypted client-side only. Plaintext fallback
 * is kept for API/tests when E2E_ENFORCE is off.
 */
export const POST: APIRoute = async (Astro) => {
  const token = getSessionToken(Astro);
  if (!token) {
    return new Response('<div class="msg ai">Сесію не знайдено — <a href="/login">увійдіть</a>.</div>', {
      status: 401,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  const fd = await Astro.request.formData();
  const message = String(fd.get('message') || '').trim();
  const encRaw = String(fd.get('enc') || '').trim();
  const pqcRaw = String(fd.get('pqc') || '').trim();
  const encHistRaw = String(fd.get('encHistory') || '').trim();
  if (!message && !encRaw) return new Response('', { status: 204 });

  // STREAMING: pass the worker's SSE through untouched — the browser decrypts
  // each sealed event itself; E2E holds (every event sealed+signed, never plaintext here)
  const streamRaw = String(fd.get('stream') || '').trim();
  if (streamRaw === '1' && encRaw && pqcRaw) {
    const raw = await backendChatRaw(token, encRaw, pqcRaw, encHistRaw || undefined, getApiFetcher(Astro));
    if (raw.status === 401) {
      return new Response('<div class="msg ai">Сесію закінчилася — <a href="/login">увійдіть знову</a>.</div>', {
        status: 401,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (raw.ok && (raw.headers.get('content-type') || '').includes('event-stream')) {
      return new Response(raw.body, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
        },
      });
    }
    // worker did not stream (mock mode, error, …) — fall through to the regular path below
  }

  const res = await backendChat(token, message, [], getApiFetcher(Astro), encRaw || undefined, pqcRaw || undefined, encHistRaw || undefined);
  const data: any = res.data;
  if (res.status === 401) {
    // session gone server-side (KV TTL) while the cookie may still exist — pass the
    // 401 through so the browser can clear local state and redirect to /login
    return new Response('<div class="msg ai">Сесія закінчилася — <a href="/login">увійдіть знову</a>.</div>', {
      status: 401,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  if (!res.ok) {
    return new Response(`<div class="msg ai">⚠️ ${esc(data?.error || `Помилка ${res.status}`)}</div>`, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }

  if (data.enc) {
    // E2E path: only the AI bubble ships (user bubble was rendered instantly client-side);
    // the answer stays ciphertext until the browser verifies the ML-DSA-65 signature
    // (v2) and decrypts it on beforeSwap
    const encB64 = btoa(JSON.stringify(data.enc));
    const sigAttr = data.v === 2 && data.sig ? ` data-v="2" data-sig="${esc(data.sig)}"` : '';
    const termAttr = data.terminated ? ' data-terminated="1" data-danger="1"' : '';
    const html = `<div class="msg ai${data.terminated ? ' danger' : ''}" data-enc="${esc(encB64)}"${sigAttr}${termAttr}>🔒 розшифровка…</div>`;
    return new Response(html, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  // plaintext fallback (E2E_ENFORCE=false): sources collapsed, no tool trace shown
  const srcs: string[] = data.sources || [];
  const sources = srcs.length
    ? `<details class="sources"><summary>Джерела (${srcs.length})</summary>${srcs.map((s) => `<a href="${esc(s)}" target="_blank" rel="noopener noreferrer nofollow">${esc(s)}</a>`).join('')}</details>`
    : '';
  const html = `
    <div class="msg ai${data.terminated ? ' danger' : ''}"${data.terminated ? ' data-terminated="1" data-danger="1"' : ''}>
      ${await renderMathInHtml(renderAnswer(data.answer || ''))}
      ${sources}
    </div>`;
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
};

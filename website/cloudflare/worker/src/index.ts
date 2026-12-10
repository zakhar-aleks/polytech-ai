import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { streamSSE } from 'hono/streaming';
import { createHash, randomBytes } from 'node:crypto';
import { search, buildContext, detectLang, Hit } from './rag';
import { deriveKey, encrypt, decrypt, decryptBytes, EncBlob } from './e2e';
import BUNDLED_PROMPT from './prompt.gen';

import { isDanger, isExamCheat, dangerReply, cheatReply } from './danger';
import { setWebtoolsKV, setWebtoolsEnv, webSearch, fetchPage, fetchGrafikSummary, ocrDataUrl } from './webtools';
import { runChat } from './llm';
import { titleFromUrl } from './grafik';
import { sanitizeAnswer } from './filter';
import {
  KEM_ALG, loadServerKeys, publicKeysJson, kemDecapsulate, deriveKeyV2,
  canonicalEncBlob, signCanonical, unb64,
} from './pqc';

/**
 * Polytech AI API Worker (Hono on Cloudflare Workers).
 * - @lpnu.ua-only auth (dev email login on loopback / preview; prod uses Cloudflare Access JWT)
 * - E2E-encrypted prompts (AES-256-GCM, HKDF(sessionToken)) — ciphertext in, ciphertext out
 * - RAG over the LPNU knowledge base (index in R2, or bundled JSON fallback)
 * - LLM via Workers AI binding (prompts stay in Cloudflare) or MOCK
 */

interface Env {
  AI?: any;
  KB?: R2Bucket;
  KV?: KVNamespace;
  ALLOWED_DOMAINS?: string;
  LLM_MODEL?: string;
  LLM_BACKEND?: string;
  LLM_BASE_URL?: string;
  LLM_API_KEY?: string;
  MISTRAL_API_KEY?: string;
  NVIDIA_MODEL?: string;
  NVIDIA_API_KEY?: string;
  NVIDIA_API?: string;
  LLM_TOOL_ITERATIONS?: string;
  LLM_MAX_TOKENS?: string;
  WORKERS_AI_MODEL?: string;
  VOXTRAL_MODEL?: string;
  VOXTRAL_LANG?: string;
  E2E_ENFORCE?: string;
  RAG_TOP_K?: string;
  PROMPT_PATH?: string;
  ASSETS?: Fetcher;
  MOCK?: string;
  /** Post-quantum E2E v2: ML-KEM-768 + ML-DSA-65 server keys (b64 secret keys) and enforcement flag. */
  PQC_KEM_SK?: string;
  PQC_SIG_SK?: string;
  E2E_PQC_ENFORCE?: string;
  /** OTP mail delivery: generic webhook (POST JSON {to,subject,text,code}) and/or Resend. */
  MAIL_WEBHOOK_URL?: string;
  MAIL_WEBHOOK_TOKEN?: string;
  RESEND_API?: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  /** "false" (prod) never returns the OTP in the response — the code only ever goes out by email. */
  EXPOSE_DEVCODE?: string;
}

const app = new Hono<{ Bindings: Env }>();
app.use('*', secureHeaders());

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})$/;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function allowedDomains(env: Env): string[] {
  return (env.ALLOWED_DOMAINS || 'lpnu.ua').split(',').map((d) => d.trim().toLowerCase().replace(/^@/, ''));
}

async function rateLimit(env: Env, key: string, limit: number, windowSec: number): Promise<boolean> {
  if (!env.KV) return true; // KV not bound in local dry-run
  const bucket = Math.floor(Date.now() / 1000 / windowSec);
  const k = `rl:${key}:${bucket}`;
  const cur = parseInt((await env.KV.get(k)) || '0', 10);
  if (cur >= limit) return false;
  await env.KV.put(k, String(cur + 1), { expirationTtl: windowSec });
  return true;
}

async function loadIndex(env: Env): Promise<any> {
  const g = globalThis as any;
  if (g.__KB_INDEX) return g.__KB_INDEX;
  if (env.KB) {
    const obj = await env.KB.get('polytech-index.json');
    if (obj) { g.__KB_INDEX = await obj.json(); return g.__KB_INDEX; }
  }
  // bundled fallback for wrangler dev / dry-run
  try {
    const mod = await import('./polytech-index.json');
    g.__KB_INDEX = (mod as any).default || mod;
    return g.__KB_INDEX;
  } catch {
    return null;
  }
}

async function loadPrompt(env: Env): Promise<string> {
  // prompt is bundled with the code (Text rule for .md) — no ASSETS.fetch, which
  // served stale content on warm isolates; falls back to the asset if import failed
  if (BUNDLED_PROMPT && BUNDLED_PROMPT.length > 100) return BUNDLED_PROMPT;
  try {
    const res = await env.ASSETS!.fetch(`http://assets/${env.PROMPT_PATH || 'prompts/system-prompt.md'}`);
    return await res.text();
  } catch {
    return 'You are Polytech AI, an assistant for LPNU students. Follow academic integrity, safety and privacy rules.';
  }
}

app.get('/health', async (c) => {
  setWebtoolsKV(c.env.KV as any);
  const index = await loadIndex(c.env);
  return c.json({ status: 'ok', name: 'Polytech AI worker', rag: { available: !!index, chunks: index?.chunks?.length ?? 0 }, time: new Date().toISOString() });
});

app.get('/privacy', (c) =>
  c.json({
    data_collected: ['@lpnu.ua email (access control only)'],
    conversations_stored: false,
    e2e_prompt_encryption:
      'hybrid PQC v2: ML-KEM-768 + HKDF-SHA256 + AES-256-GCM, responses signed with ML-DSA-65 (v1 AES-256-GCM fallback)',
    pqc: { kem: KEM_ALG, sig: 'ML-DSA-65' },
    retention_days: 0,
    allowed_domains: allowedDomains(c.env),
    llm: 'Mistral AI (subprocessor; prompts never stored or used for training)',
    legislation: ["Закон України «Про захист персональних даних» № 2297-VI"],
  }),
);

/** Lightweight session check — lets the static frontend shell render nav state. */
app.get('/auth/me', async (c) => {
  const token = await auth(c);
  if (!token) return c.json({ error: 'No session' }, 401);
  const email = await c.env.KV!.get(`sess:${sha256(token)}`);
  return c.json({ email, ttlSec: 3600 });
});

/** Public post-quantum keys (ML-KEM-768 KEM + ML-DSA-65 signature) for the E2E v2 handshake. */
app.get('/pqc/keys', async (c) => {
  const keys = await loadServerKeys(c.env.KV, { kem: c.env.PQC_KEM_SK, sig: c.env.PQC_SIG_SK });
  return c.json(publicKeysJson(keys));
});

app.post('/auth/login', async (c) => {
  if (!(await rateLimit(c.env, 'login', 10, 60))) return c.json({ error: 'Too many requests' }, 429);
  const body = await c.req.json().catch(() => ({}));
  const email = String(body.email || '').trim().toLowerCase();
  const m = EMAIL_RE.exec(email);
  if (!m || !allowedDomains(c.env).includes(m[1])) {
    return c.json({ error: `Access restricted: only accounts @${allowedDomains(c.env).join(' , @')} are allowed` }, 401);
  }
  const token = randomBytes(32).toString('base64url');
  if (c.env.KV) await c.env.KV.put(`sess:${sha256(token)}`, email, { expirationTtl: 3600 });
  return c.json({ sessionToken: token, email, ttlSec: 3600 });
});

/** Deliver the OTP by real email: generic webhook (MAIL_WEBHOOK_URL, optional Bearer
 *  MAIL_WEBHOOK_TOKEN) and/or Resend (RESEND_API_KEY + MAIL_FROM). Returns true on success. */
async function sendOtpMail(env: Env, to: string, code: string): Promise<boolean> {
  const subject = 'Polytech AI — код підтвердження входу';
  const text = `Ваш код підтвердження: ${code}\nЧинний 10 хвилин. Якщо ви не запитували код — проігноруйте лист.`;
  let sent = false;
  if (env.MAIL_WEBHOOK_URL) {
    const r = await fetch(env.MAIL_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.MAIL_WEBHOOK_TOKEN ? { Authorization: `Bearer ${env.MAIL_WEBHOOK_TOKEN}` } : {}),
      },
      body: JSON.stringify({ to, subject, text, code }),
    }).catch(() => null);
    sent = sent || !!r?.ok;
  }
  const resendKey = env.RESEND_API || env.RESEND_API_KEY;
  if (resendKey) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resendKey}`,
      },
      body: JSON.stringify({
        from: env.MAIL_FROM || 'Polytech AI <onboarding@resend.dev>',
        to,
        subject,
        text,
      }),
    }).catch(() => null);
    sent = sent || !!r?.ok;
  }
  return sent;
}

/** OTP step 1: issue a 6-digit code for the @lpnu.ua mailbox (stored hashed in KV, 10 min).
 *  The code is emailed via MAIL_WEBHOOK_URL / RESEND_API_KEY when configured; only in
 *  dev (no mailer configured) is it returned in the response as devCode. */
app.post('/auth/request-code', async (c) => {
  if (!(await rateLimit(c.env, 'code', 5, 60))) return c.json({ error: 'Too many requests' }, 429);
  const body = await c.req.json().catch(() => ({}));
  const email = String(body.email || '').trim().toLowerCase();
  const m = EMAIL_RE.exec(email);
  if (!m || !allowedDomains(c.env).includes(m[1])) {
    return c.json({ error: `Access restricted: only accounts @${allowedDomains(c.env).join(' , @')} are allowed` }, 401);
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  if (c.env.KV) {
    await c.env.KV.put(`otp:${email}`, sha256(code), { expirationTtl: 600 });
  } else {
    (globalThis as any).__OTP = { email, hash: sha256(code) };
  }
  const mailerConfigured = !!(c.env.MAIL_WEBHOOK_URL || c.env.RESEND_API || c.env.RESEND_API_KEY);
  // EXPOSE_DEVCODE=false (prod, official launch): the OTP must never appear in an API response.
  // true (dev/preview, and the current pre-launch prod): development mailing mode — if the
  // email could not be delivered (no mailer, or mailer down e.g. Resend suspended), the
  // code is returned as devCode so login can still be tested.
  const exposeDevCode = (c.env.EXPOSE_DEVCODE ?? 'true') !== 'false';
  const mailed = await sendOtpMail(c.env, email, code);
  if (!exposeDevCode) {
    if (mailerConfigured && !mailed) {
      return c.json({ error: 'Mail delivery failed — cannot send verification code. Try again later.' }, 502);
    }
    if (!mailerConfigured) {
      return c.json({ error: 'Mail delivery is not configured on this deployment.' }, 503);
    }
  }
  // dev mode only: reveal the code in the response solely when it was NOT emailed
  const devCode = exposeDevCode && !mailed ? code : undefined;
  return c.json({ ok: true, email, mailed, ...(devCode ? { devCode } : {}), expiresInSec: 600 });
});

/** OTP step 2: verify the code -> session (proves ownership of the @lpnu.ua mailbox). */
app.post('/auth/verify', async (c) => {
  if (!(await rateLimit(c.env, 'verify', 10, 60))) return c.json({ error: 'Too many requests' }, 429);
  const body = await c.req.json().catch(() => ({}));
  const email = String(body.email || '').trim().toLowerCase();
  const code = String(body.code || '').trim();
  const m = EMAIL_RE.exec(email);
  if (!m || !allowedDomains(c.env).includes(m[1])) {
    return c.json({ error: 'Access restricted' }, 401);
  }
  let stored: string | null = null;
  if (c.env.KV) stored = await c.env.KV.get(`otp:${email}`);
  else stored = (globalThis as any).__OTP?.email === email ? (globalThis as any).__OTP.hash : null;
  if (!stored || stored !== sha256(code)) {
    return c.json({ error: 'Невірний або прострочений код' }, 401);
  }
  if (c.env.KV) await c.env.KV.delete(`otp:${email}`);
  const token = randomBytes(32).toString('base64url');
  if (c.env.KV) await c.env.KV.put(`sess:${sha256(token)}`, email, { expirationTtl: 3600 });
  return c.json({ sessionToken: token, email, ttlSec: 3600 });
});

async function auth(c: any): Promise<string | null> {
  const h = c.req.header('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  // fail closed: without the KV binding we cannot verify the session or the
  // denylist, so no token is accepted (a missing binding must never disable auth)
  if (!c.env.KV) return null;
  // revoked sessions land on a denylist (KV deletes are eventually consistent,
  // so a tombstone key is the reliable signal) plus the session key is removed
  if (await c.env.KV.get(`blocked:sess:${sha256(token)}`)) return null;
  const email = await c.env.KV.get(`sess:${sha256(token)}`);
  if (!email) return null;
  return token;
}

/** Voice input: E2E-encrypted audio (v1 AES-GCM blob) -> Mistral Voxtral Mini STT -> encrypted transcript.
 *  Audio never leaves the browser unencrypted; the server only ever sees ciphertext. */
/** Read-aloud (TTS): E2E-encrypted text -> Mistral Voxtral TTS 3 (Ukrainian voice) -> encrypted mp3.
 *  Text never leaves the browser unencrypted; the server only sees ciphertext. */
/** Right to be forgotten (ст. 15 Закону № 2297-VI): delete the session and any OTP
 *  remnants for the account, and tombstone the token so it can never be reused. */
app.post('/auth/delete', async (c) => {
  const token = await auth(c);
  if (!token) return c.json({ error: 'Missing session. Sign in with your @lpnu.ua account.' }, 401);
  const email = await c.env.KV!.get(`sess:${sha256(token)}`);
  if (email) await c.env.KV!.delete(`otp:${email}`).catch(() => void 0);
  await c.env.KV!.put(`blocked:sess:${sha256(token)}`, '1', { expirationTtl: 3600 }).catch(() => void 0);
  await c.env.KV!.delete(`sess:${sha256(token)}`).catch(() => void 0);
  return c.json({ ok: true, deleted: email ?? null });
});

// OCR for chat file attachments (photos/scans of tasks, scanned PDFs).
// E2E: the file arrives sealed (same PQC v2 envelope as /chat), is OCRed once
// by the Mistral OCR subprocessor and is never stored or logged — only the
// extracted text goes back, sealed+signed with the same session key.
app.post('/ocr', async (c) => {
  setWebtoolsKV(c.env.KV as any);
  setWebtoolsEnv(c.env); // ocrDataUrl reads MISTRAL_KEY from this module state
  const token = await auth(c);
  if (!token) return c.json({ error: 'Missing session. Sign in with your @lpnu.ua account.' }, 401);
  if (!(await rateLimit(c.env, 'ocr', 20, 60, sha256(token)))) return c.json({ error: 'Too many requests' }, 429);

  const body = await c.req.json().catch(() => ({}));
  let key = deriveKey(token);
  let payloadStr = '';
  let isV2 = false;
  let serverKeys: Awaited<ReturnType<typeof loadServerKeys>> | null = null;

  if (body.enc && body.pqc?.alg === KEM_ALG && typeof body.pqc?.ct === 'string') {
    serverKeys = await loadServerKeys(c.env.KV, { kem: c.env.PQC_KEM_SK, sig: c.env.PQC_SIG_SK });
    try {
      const pqSecret = kemDecapsulate(serverKeys.kemSk, body.pqc.ct);
      key = deriveKeyV2(token, pqSecret, unb64(body.pqc.ct));
      payloadStr = decrypt(key, body.enc as EncBlob);
      isV2 = true;
    } catch {
      return c.json({ error: 'Cannot decrypt attachment (PQC v2)' }, 400);
    }
  } else if (body.enc) {
    if (c.env.E2E_PQC_ENFORCE === 'true') return c.json({ error: 'E2E_PQC_ENFORCE=true: send pqc with enc' }, 400);
    try { payloadStr = decrypt(key, body.enc as EncBlob); } catch { return c.json({ error: 'Cannot decrypt attachment' }, 400); }
  } else {
    if (c.env.E2E_ENFORCE === 'true' || c.env.E2E_PQC_ENFORCE === 'true')
      return c.json({ error: 'Encrypted attachment required (enc' + (c.env.E2E_PQC_ENFORCE === 'true' ? ' + pqc' : '') + ')' }, 400);
    payloadStr = JSON.stringify({ name: String(body.name || ''), mime: String(body.mime || ''), data: String(body.data || '') });
  }

  let payload: any = null;
  try { payload = JSON.parse(payloadStr); } catch { return c.json({ error: 'Bad payload' }, 400); }
  const mime = String(payload.mime || '').toLowerCase();
  const dataB64 = String(payload.data || '');
  // 8 MB decoded cap; only images and PDFs — nothing else reaches the subprocessor
  if (!/^(image\/(png|jpe?g|webp|gif|heic|heif))$|^application\/pdf$/.test(mime) || !dataB64)
    return c.json({ error: 'Unsupported attachment type' }, 415);
  if (dataB64.length > (8 * 1024 * 1024 * 4) / 3)
    return c.json({ error: 'Attachment too large (max 8 MB)' }, 413);

  const dataUrl = `data:${mime};base64,${dataB64}`;
  const text = await ocrDataUrl(dataUrl, mime);
  if (!text) return c.json({ error: 'Не вдалося розпізнати текст (OCR). Спробуй чіткіше фото або текстовий файл.' }, 502);
  const capped = text.slice(0, 20000);

  if (isV2 && serverKeys) {
    const enc = encrypt(key, JSON.stringify({ text: capped }));
    const sig = signCanonical(serverKeys.sigSk, canonicalEncBlob(enc.iv, enc.tag, enc.ct));
    return c.json({ v: 2, enc, sig, sigAlg: 'ML-DSA-65' });
  }
  return body.enc ? c.json({ enc: encrypt(key, JSON.stringify({ text: capped })) }) : c.json({ text: capped });
});

app.post('/tts', async (c) => {
  if (!(await rateLimit(c.env, 'tts', 20, 60))) return c.json({ error: 'Too many requests' }, 429);
  const token = await auth(c);
  if (!token) return c.json({ error: 'Missing session. Sign in with your @lpnu.ua account.' }, 401);
  const body = await c.req.json().catch(() => ({}));
  if (!body.enc) return c.json({ error: 'Encrypted text required (enc)' }, 400);
  let text: string;
  try {
    text = decrypt(deriveKey(token), body.enc as EncBlob);
  } catch {
    return c.json({ error: 'Cannot decrypt text' }, 400);
  }
  text = text.trim();
  if (!text) return c.json({ error: 'Empty text' }, 400);
  if (text.length > 4000) return c.json({ error: 'Text too long (max 4000 chars)' }, 413);
  const apiKey = c.env.MISTRAL_API_KEY || c.env.LLM_API_KEY;
  if (!apiKey) return c.json({ error: 'TTS not configured (MISTRAL_API_KEY)' }, 503);
  const r = await fetch('https://api.mistral.ai/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: c.env.TTS_MODEL || 'voxtral-mini-tts-3-0', // Voxtral TTS 3 — 35 languages incl. Ukrainian
      input: text,
      voice_id: c.env.TTS_VOICE || 'voice_3140', // preset "Taras" — Ukrainian male
      response_format: 'mp3',
    }),
  }).catch(() => null);
  if (!r) return c.json({ error: 'TTS network error' }, 502);
  if (!r.ok) return c.json({ error: `TTS HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}` }, 502);
  const buf = Buffer.from(await r.arrayBuffer());
  const ct = r.headers.get('content-type') || '';
  let audioB64: string | null = null;
  if (ct.includes('application/json')) {
    const d: any = JSON.parse(buf.toString('utf8'));
    audioB64 = d.audio_data || d.audio || (Array.isArray(d.data) ? d.data.join('') : null);
  } else {
    audioB64 = buf.toString('base64');
  }
  if (!audioB64) return c.json({ error: 'TTS returned no audio' }, 502);
  const audio = Buffer.from(audioB64, 'base64');
  if (audio.length > 5 * 1024 * 1024) return c.json({ error: 'Audio too large (max 5 MB)' }, 502);
  return c.json({ enc: encrypt(deriveKey(token), JSON.stringify({ audio: audioB64 })), mime: 'audio/mpeg' });
});

app.post('/voice', async (c) => {
  if (!(await rateLimit(c.env, 'voice', 10, 60))) return c.json({ error: 'Too many requests' }, 429);
  const token = await auth(c);
  if (!token) return c.json({ error: 'Missing session. Sign in with your @lpnu.ua account.' }, 401);
  const body = await c.req.json().catch(() => ({}));
  if (!body.enc) return c.json({ error: 'Encrypted audio required (enc)' }, 400);
  let audio: Uint8Array;
  try {
    audio = new Uint8Array(decryptBytes(deriveKey(token), body.enc as EncBlob));
  } catch {
    return c.json({ error: 'Cannot decrypt audio' }, 400);
  }
  if (audio.length > 10 * 1024 * 1024) return c.json({ error: 'Audio too large (max 10 MB)' }, 413);
  const apiKey = c.env.MISTRAL_API_KEY || c.env.LLM_API_KEY;
  if (!apiKey) return c.json({ error: 'STT not configured (MISTRAL_API_KEY)' }, 503);
  const fd = new FormData();
  fd.set('file', new Blob([audio as BlobPart], { type: 'audio/webm' }), 'audio.webm');
  fd.set('model', c.env.VOXTRAL_MODEL || 'voxtral-mini-transcribe-3-0');
  // Voxtral 3 supports Ukrainian natively (50 languages incl. uk) — always Ukrainian, auto-detect off
  fd.set('language', c.env.VOXTRAL_LANG || 'uk');
  const r = await fetch('https://api.mistral.ai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: fd,
  }).catch(() => null);
  if (!r) return c.json({ error: 'STT network error' }, 502);
  if (!r.ok) return c.json({ error: `STT HTTP ${r.status} (audio ${audio.length}B): ${(await r.text().catch(() => '')).slice(0, 200)}` }, 502);
  const d: any = await r.json();
  const text = String(d.text || '').trim();
  return c.json({ enc: encrypt(deriveKey(token), JSON.stringify({ text })) });
});

app.post('/chat', async (c) => {
  const token = await auth(c);
  if (!token) return c.json({ error: 'Missing session. Sign in with your @lpnu.ua account.' }, 401);
  if (!(await rateLimit(c.env, 'chat', 60, 60, sha256(token)))) return c.json({ error: 'Too many requests' }, 429);

  const body = await c.req.json().catch(() => ({}));
  let key = deriveKey(token);
  let message: string;
  let isV2 = false;
  let serverKeys: Awaited<ReturnType<typeof loadServerKeys>> | null = null;

  if (body.enc && body.pqc?.alg === KEM_ALG && typeof body.pqc?.ct === 'string') {
    // Post-quantum hybrid v2: ML-KEM-768 encapsulation + HKDF + AES-256-GCM
    serverKeys = await loadServerKeys(c.env.KV, { kem: c.env.PQC_KEM_SK, sig: c.env.PQC_SIG_SK });
    try {
      const pqSecret = kemDecapsulate(serverKeys.kemSk, body.pqc.ct);
      key = deriveKeyV2(token, pqSecret, unb64(body.pqc.ct));
      message = decrypt(key, body.enc as EncBlob);
      isV2 = true;
    } catch {
      return c.json({ error: 'Cannot decrypt prompt (PQC v2)' }, 400);
    }
  } else if (body.enc) {
    if (c.env.E2E_PQC_ENFORCE === 'true') {
      return c.json({ error: 'E2E_PQC_ENFORCE=true: send pqc:{alg:"ML-KEM-768", ct} with enc' }, 400);
    }
    try { message = decrypt(key, body.enc as EncBlob); } catch { return c.json({ error: 'Cannot decrypt prompt' }, 400); }
  } else {
    if (c.env.E2E_ENFORCE === 'true' || c.env.E2E_PQC_ENFORCE === 'true') {
      return c.json({ error: 'Encrypted prompt required (enc' + (c.env.E2E_PQC_ENFORCE === 'true' ? ' + pqc' : '') + ')' }, 400);
    }
    message = String(body.message || '');
  }
  if (!message.trim()) return c.json({ error: 'message is required' }, 400);
  // client asks for SSE streaming (each event sealed+signed with the session key)
  const wantStream = body.stream === true || body.stream === '1';

  // Conversation history (client-side, in-memory only — zero retention). Sent as a
  // second encrypted blob so plaintext history never crosses the wire either.
  let history: { role: string; content: string }[] = [];
  if (body.encHistory) {
    try {
      const h = JSON.parse(decrypt(key, body.encHistory as EncBlob));
      if (Array.isArray(h)) {
        history = h
          .filter((x) => x && (x.role === 'user' || x.role === 'assistant') && typeof x.content === 'string' && x.content.trim())
          // parse up to 12: only the LAST 3 go to the LLM verbatim (below), the
          // rest is a cheap вижимка digest + the deterministic live-lookup trigger
          .slice(-12)
          .map((x) => ({ role: x.role, content: x.content.slice(0, 4000) }));
      }
    } catch { history = []; }
  } else if (!body.enc && Array.isArray(body.history)) {
    history = body.history
      .filter((x: any) => x && (x.role === 'user' || x.role === 'assistant') && typeof x.content === 'string' && x.content.trim())
      .slice(-12)
      .map((x: any) => ({ role: x.role, content: String(x.content).slice(0, 4000) }));
  }

  /** Encrypt (and, for v2, ML-DSA-65-sign) the JSON payload back to the client. */
  const respond = (payloadObj: object) => {
    const payload = JSON.stringify(payloadObj);
    if (isV2 && serverKeys) {
      const enc = encrypt(key, payload);
      const sig = signCanonical(serverKeys.sigSk, canonicalEncBlob(enc.iv, enc.tag, enc.ct));
      return c.json({ v: 2, enc, sig, sigAlg: 'ML-DSA-65' });
    }
    return body.enc ? c.json({ enc: encrypt(key, payload) }) : c.json(JSON.parse(payload));
  };

  const lang = detectLang(message);

  // DANGER GUARD: harm/illegal requests -> red termination, session revoked, no LLM, no sources.
  if (isDanger(message)) {
    if (c.env.KV) {
      // tombstone (reliable despite KV eventual consistency) + best-effort delete
      await c.env.KV.put(`blocked:sess:${sha256(token)}`, '1', { expirationTtl: 3600 }).catch(() => void 0);
      await c.env.KV.delete(`sess:${sha256(token)}`).catch(() => void 0);
    }
    const d = dangerReply(lang);
    return respond({ ...d, sources: [], toolCalls: [], lang });
  }

  // EXAM/TEST CHEATING: refuse (no termination) — but offer prep help.
  if (isExamCheat(message)) {
    const cr = cheatReply(lang);
    return respond({ ...cr, sources: [], toolCalls: [], lang });
  }

  // Scope is enforced by the system prompt only — the deterministic off-topic
  // decline was removed (false positives on legit study questions like
  // "як підготуватись…"). Danger guard below stays: deterministic, no LLM call.

  setWebtoolsKV(c.env.KV as any);
  setWebtoolsEnv(c.env);
  const index = await loadIndex(c.env);
  const hits: Hit[] = index ? search(index, message, parseInt(c.env.RAG_TOP_K || '6', 10)) : [];
  const sources = [...new Set(hits.flatMap((h) => h.sources))];
  const prompt = await loadPrompt(c.env);

  const toolCalls = [{ name: 'kb_search', args: { query: message, k: parseInt(c.env.RAG_TOP_K || '6', 10) }, ok: true }];

  // DETERMINISTIC live lookup for current-info questions (session/exam dates, schedules,
  // deadlines…): don't rely on the small model to call tools — fetch official lpnu.ua
  // sources ourselves and inject them into the context.
  const LIVE_RE = /сесі|екзамен|залік|канікул|розклад|графік|дедлайн|строк|наказ|дата|семестр|атестац|практик|вступ|переведення|відрахуван|випуск|news|коли|до якого|коли дедлайн/i;
  let liveContext = '';
  // trigger on the TYPED text only (current message minus any attached file block —
  // a lab report full of «дата»/«строк» words must NOT launch a schedule lookup),
  // plus recent history, so follow-ups like "а для КН СВР конкретніше?" still get
  // a fresh live lookup
  const typedText = message.replace(/\[СТУДЕНТ ДОДАВ ФАЙЛ[\s\S]*?<\/файл>\s*/g, ' ').trim();
  const liveTest = typedText + ' ' + history.map((h) => h.content).join(' ');
  if (LIVE_RE.test(liveTest)) {
    const liveParts: string[] = [];
    try {
      // for follow-ups ("а для ПЗ?") the bare message is a bad query — prepend the
      // previous user turn so the search keeps the topic (e.g. "коли сесія … а для ПЗ")
      const prevUser = [...history].reverse().find((h) => h.role === 'user')?.content || '';
      const qText = (prevUser + ' ' + typedText).slice(0, 160);
      const q1 = await webSearch(qText, 6);
      toolCalls.push({ name: 'web_search', args: { query: qText, forced: true }, ok: true, resultPreview: q1.slice(0, 300) });
      liveParts.push(`web_search(${qText.slice(0, 60)}…): ${q1}`);
      const q2 = await webSearch('графік навчального процесу екзаменаційна сесія канікули поточний навчальний рік', 6);
      toolCalls.push({ name: 'web_search', args: { query: 'графік навчального процесу сесія канікули', forced: true }, ok: true, resultPreview: q2.slice(0, 300) });
      liveParts.push(`web_search(графік навчального процесу): ${q2}`);
      // always read the official schedules page directly — ONE fetch serves both
      // the context text and the link extraction (was two sequential fetches)
      const SCHED_URL = 'https://lpnu.ua/hrafiky-navchalnoho-protsesu';
      let schedHtml = '';
      try { schedHtml = await fetch(SCHED_URL, { headers: { 'User-Agent': 'polytech-ai/1.0' } }).then((r) => r.text()); } catch { /* empty */ }
      // links from the raw HTML first (titles carry level/form — «для магістратури»
      // reads grafikmag*.pdf, «заочна» reads *zao*.pdf)
      let links: { url: string; title: string }[] = [];
      for (const m of schedHtml.matchAll(/<a[^>]+href="(https?:\/\/[^"]+?\.pdf[^"]*)"[^>]*>([^<]+)<\/a>/gi)) {
        links.push({ url: m[1].replace(/&amp;/g, '&'), title: m[2].trim() });
      }
      // readable text for the context block: strip tags/scripts/styles from the same HTML
      let pageText = schedHtml
        .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
      if (!links.length && pageText) {
        links = [...new Set([...pageText.matchAll(/https?:\/\/[^\s"']+\.pdf[^\s"']*/gi)].map((m) => m[0].replace(/&amp;/g, '&')))]
          .filter((u) => u.includes('lpnu.ua'))
          .map((url) => ({ url, title: titleFromUrl(url) }));
      }
      const pageRaw = JSON.stringify({ ok: !!pageText, url: SCHED_URL, kind: 'html', text: pageText.slice(0, 16000) });
      toolCalls.push({ name: 'fetch_page', args: { url: SCHED_URL, forced: true }, ok: true, resultPreview: pageRaw.slice(0, 300) });
      liveParts.push(`fetch_page(hrafiky-navchalnoho-protsesu): ${pageRaw.slice(0, 12000)}`);
      const qLow = `${typedText} ${prevUser}`.toLowerCase();
      const pick = (re: RegExp) => links.filter((l) => re.test(`${l.url} ${l.title}`.toLowerCase()));
      let chosen: typeof links = [];
      if (/магіст|магistr/.test(qLow)) chosen = pick(/mag/);
      else if (/аспірант|докторант|phd/.test(qLow)) chosen = pick(/aspi/);
      else if (/заочн/.test(qLow)) chosen = pick(/zao|заочн/);
      if (!chosen.length) chosen = pick(/bac/);        // default: бакалаври
      if (!chosen.length) chosen = links.slice(0, 2);   // last resort
      const pdfUrls = [...new Set(chosen.map((l) => l.url))].slice(0, 2);
      for (const u of pdfUrls) {
        // schedule grids (grafik*.pdf): deterministic layout-aware parse, KV-cached
        // by URL+ETag — inject the tiny structured block instead of raw table text
        if (/grafik/i.test(u)) {
          const parsed = await fetchGrafikSummary(u).catch(() => null);
          toolCalls.push({ name: 'fetch_page', args: { url: u, forced: true }, ok: true, resultPreview: (parsed || '').slice(0, 300) });
          liveParts.push(
            parsed
              ? `РОЗПАРСЕНІ ДАТИ ГРАФІКА (детерміновано з PDF, ${new Date().toISOString().slice(0, 10)}):\n${parsed}`
              : `fetch_page(${u}) — графік не вдалося розпарсити; див. сторінку hrafiky-navchalnoho-protsesu`,
          );
          continue;
        }
        const pdfRaw = await fetchPage(u, 8000).catch(() => '{}');
        toolCalls.push({ name: 'fetch_page', args: { url: u, forced: true }, ok: true, resultPreview: pdfRaw.slice(0, 300) });
        liveParts.push(`fetch_page(${u}): ${pdfRaw.slice(0, 6000)}`);
      }
      liveContext = liveParts.join('\n\n');
    } catch { liveContext = ''; }
  }

  let answer: string;
  const hasLlm = !!c.env.AI || !!(c.env.MISTRAL_API_KEY || c.env.LLM_API_KEY || c.env.NVIDIA_API_KEY || c.env.NVIDIA_API);
  if (c.env.MOCK === '1' || !hasLlm) {
    answer = `[MOCK LLM — worker agent loop]\nЗапит: ${message}\n\nЗнайдено фрагментів KB: ${hits.length} (${hits.map((h) => h.doc_id).join(', ')})`;
  } else {
    // condensed recap of the current dialog, delivered as its OWN system message
    // right before the conversation (small models weight context near the last
    // user message far more than a paragraph buried in a 28KB prompt).
    // Memory budget (review decision): only the LAST 3 messages go to the LLM
    // verbatim; everything older is compressed into this вижимка digest — the
    // model keeps the thread without drowning in stale context.
    const recentHistory = history.slice(-3);
    const earlierHistory = history.slice(0, -3);
    const recapMsg = earlierHistory.length
      ? {
          role: 'system',
          content:
            'КОНТЕКСТ ПОТОЧНОГО ДІАЛОГУ (це продовження розмови, не нове питання). ВИЖИМКА раніших реплік (стисло): ' +
            earlierHistory.slice(-6).map((h) => `${h.role === 'user' ? 'студент запитав' : 'ти відповів'}: ${h.content.replace(/\s+/g, ' ').slice(0, 200)}`).join(' || ') +
            '\nОстанні репліки наведені нижче повністю — читай запит студента в цьому контексті.',
        }
      : null;
    const sys = `${prompt}\n\nКОНТЕКСТ З БАЗИ ЗНАНЬ ЛПНУ:\n\n${buildContext(hits)}` +
      (liveContext
        ? `\n\nАКТУАЛЬНІ ДАНІ З ОФІЦІЙНИХ ДЖЕРЕЛ lpnu.ua (зібрано наживо сьогодні, ${new Date().toISOString().slice(0, 10)}):\n\n${liveContext.slice(0, 60000)}\n\nВідповідай на основі цього блоку, наводь конкретні дати й посилання.`
        : '');
    const messages: any[] = [
      { role: 'system', content: sys },
      ...(recapMsg ? [recapMsg] : []),
      ...recentHistory,
      { role: 'user', content: message },
    ];
    // Single-shot generation: live web data is already fetched deterministically
    // above (forced lookup) and injected into the system context, so the model does
    // NOT get tools — reasoning models like large-4 otherwise loop tool calls and
    // return thinking-only (empty) answers, wasting tokens.
    const maxTokens = parseInt(c.env.LLM_MAX_TOKENS || '2048', 10);

    // STREAMING (SSE): every event is sealed with the SAME session key as the
    // request envelope (and ML-DSA-65 signed on v2) — E2E holds end-to-end.
    // Deltas are forwarded as {t:'d'}; the final event carries the sanitized
    // full answer + sources; the client swaps its streamed preview for it.
    if (wantStream) {
      // deltas are AES-GCM sealed ONLY (the session key comes from the client's
      // ML-KEM encapsulation — GCM auth tags make every event tamper-proof);
      // the expensive ML-DSA-65 signature is reserved for the FINAL event, so a
      // long answer does not burn the free-plan CPU budget on hundreds of
      // signatures and die mid-stream
      const encEvent = (payload: any, sign = false): string => {
        const p = JSON.stringify(payload);
        if (isV2 && serverKeys) {
          const enc = encrypt(key, p);
          if (sign) {
            const sig = signCanonical(serverKeys.sigSk, canonicalEncBlob(enc.iv, enc.tag, enc.ct));
            return JSON.stringify({ enc, sig });
          }
          return JSON.stringify({ enc });
        }
        return body.enc ? JSON.stringify({ enc: encrypt(key, p) }) : p;
      };
      c.header('Cache-Control', 'no-cache');
      c.header('X-Accel-Buffering', 'no');
      return streamSSE(c, async (stream) => {
        let full = '';
        // writeSSE is async: serialize through a promise chain to preserve order.
        // Deltas are coalesced (~every 150ms / 400 chars) — token-level deltas would
        // mean hundreds of events per answer (CPU + framing overhead)
        let chain: Promise<void> = Promise.resolve();
        let pendingText = '';
        let lastFlush = 0;
        const flush = () => {
          if (!pendingText) return;
          const data = encEvent({ t: 'd', x: pendingText });
          pendingText = '';
          lastFlush = Date.now();
          chain = chain.then(() => stream.writeSSE({ data }).catch(() => {}));
        };
        const onDelta = (t: string) => {
          full += t;
          pendingText += t;
          if (Date.now() - lastFlush >= 150 || pendingText.length >= 400) flush();
        };
        try {
          let res = await runChat(c.env, { maxTokens, messages, onDelta });
          flush();
          await chain;
          if (!res.content) {
            // reasoning model answered with a thinking-only part — one plain retry,
            // delivered as a single delta (no upstream streaming needed)
            res = await runChat(c.env, {
              maxTokens,
              messages: [...messages, { role: 'user', content: 'Дай відповідь студенту простим текстом, на основі наявного контексту.' }],
            });
            full = res.content || '';
            if (full) await stream.writeSSE({ data: encEvent({ t: 'd', x: full }) });
          }
          // hard allowlist filter on the FINAL text (deltas may briefly show a
          // foreign URL; the client swaps the preview for this sanitized answer)
          const { answer: cleanAnswer, droppedHosts, redactedSecrets } = sanitizeAnswer(full);
          if (droppedHosts.length || redactedSecrets)
            console.log(`sanitize: droppedHosts=${droppedHosts.join(',')} redactedSecrets=${redactedSecrets}`);
          const cited = sources.filter((u) => cleanAnswer.includes(u));
          const usedSources = cited.length ? cited : sources.slice(0, 1);
          await stream.writeSSE({ data: encEvent({ t: 'final', answer: cleanAnswer, sources: usedSources, toolCalls, lang }, true) });
        } catch (e) {
          const why = String((e as any)?.message || e).slice(0, 160);
          await stream.writeSSE({ data: encEvent({ t: 'err', m: why }) }).catch(() => {});
        }
      });
    }

    try {
      let res = await runChat(c.env, { maxTokens, messages });
      if (!res.content) {
        // reasoning model answered with a thinking-only part — one plain retry
        res = await runChat(c.env, {
          maxTokens,
          messages: [...messages, { role: 'user', content: 'Дай відповідь студенту простим текстом, на основі наявного контексту.' }],
        });
      }
      answer = res.content || '(порожня відповідь моделі)';
    } catch (e) {
      // upstream LLM failure (quota/timeout/5xx) — graceful encrypted error, not a raw 500
      const why = String((e as any)?.message || e).slice(0, 160);
      return respond({
        answer: `⚠️ Не вдалося отримати відповідь від моделі (${why}). Спробуйте ще раз за хвилину — або уточніть запитання.`,
        sources: [],
        toolCalls,
        lang,
      });
    }
  }

  // Hard allowlist filter BEFORE sealing: prompt rules are ~95%; this is the
  // deterministic 100% — non-LPNU/Algotester URLs are dropped, secrets redacted.
  // Only hostnames are logged, never user content (privacy policy).
  const { answer: cleanAnswer, droppedHosts, redactedSecrets } = sanitizeAnswer(answer);
  answer = cleanAnswer;
  if (droppedHosts.length || redactedSecrets)
    console.log(`sanitize: droppedHosts=${droppedHosts.join(',')} redactedSecrets=${redactedSecrets}`);

  // Cite only sources the answer actually references (inline URLs); if the model
  // cited nothing, fall back to the single strongest hit's source — never dump all.
  const cited = sources.filter((u) => answer.includes(u));
  const usedSources = cited.length ? cited : sources.slice(0, 1);
  return respond({ answer, sources: usedSources, toolCalls, lang });
});

export default app;

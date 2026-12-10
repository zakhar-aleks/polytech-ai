/**
 * Real-time lookup tools for the agent — OFFICIAL LPNU sources only.
 *
 *  - web_search(query): DuckDuckGo HTML (lite), forced to site:lpnu.ua (+subdomains).
 *  - fetch_page(url): fetches a page but ONLY from allow-listed official hosts
 *    (lpnu.ua and its official subdomains). Returns cleaned text, truncated.
 *
 * Privacy: queries go to the search engine / official sites only — never to
 * arbitrary third parties; the allowlist prevents the model from fetching
 * external content. Search is used to FIND official pages, fetch_page reads them.
 */

const ALLOWED_HOSTS = [
  'lpnu.ua', 'www.lpnu.ua', 'student.lpnu.ua', 'vns.lpnu.ua', 'staff.lpnu.ua',
  'directory.lpnu.ua', 'directory-new.lpnu.ua', 'old.lpnu.ua', 'library.lpnu.ua',
  'eom.lpnu.ua', 'vstup.lpnu.ua',
];

import { extractPdfText, extractPdfCells } from './pdftext';
import { parseGrafikCells, parseGrafik, formatGrafik } from './grafik';

/** KV namespace handle, set once at worker startup (setWebtoolsKV). Used to cache
 *  extracted text of official PDFs (key pdftext:<url>, meta pdfmeta:<url>) so that
 *  big schedule PDFs — too CPU-heavy to parse on the free Workers plan — are served
 *  from the freshness-checked cache instead. */
let KV: { get(key: string): Promise<string | null>; put(key: string, val: string, opts?: any): Promise<void> } | null = null;
export function setWebtoolsKV(kv: typeof KV) { KV = kv; }

/** Mistral API key for the OCR fallback on scanned/unparseable PDFs (setWebtoolsEnv). */
let MISTRAL_KEY: string | null = null;
export function setWebtoolsEnv(env: any) { MISTRAL_KEY = env?.MISTRAL_API_KEY || env?.LLM_API_KEY || null; }

/** OCR a user-UPLOADED file (image or PDF) given as a base64 data-URL — the
 *  chat-attachment path. The bytes arrive E2E-encrypted from the client, are
 *  OCRed once by the Mistral OCR subprocessor (same boundary as the LLM) and
 *  are NEVER written to KV/log/storage. Returns markdown or null. */
export async function ocrDataUrl(dataUrl: string, _mime: string): Promise<string | null> {
  if (!MISTRAL_KEY) return null;
  try {
    const res = await fetch('https://api.mistral.ai/v1/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MISTRAL_KEY}` },
      // verified against the live API: images AND PDFs both go through
      // document.document_url as base64 data-URIs (image_url is rejected)
      body: JSON.stringify({ model: 'mistral-ocr-latest', document: { type: 'document_url', document_url: dataUrl } }),
    });
    if (!res.ok) return null;
    const j: any = await res.json();
    const pages: string[] = (j.pages || []).map((p: any) => String(p.markdown || p.text || ''));
    const md = pages.join('\n\n').trim();
    return md.length >= 10 ? md : null;
  } catch {
    return null;
  }
}


/** Quality gate for extracted PDF text: real Ukrainian text has a high Cyrillic
 *  share and almost no Latin-Ext/control mojibake (broken CID fonts produce lots
 *  of U+0080–U+02FF). Returns true when the text is usable as-is. */
export function pdfTextOk(t: string): boolean {
  if (!t || t.length < 40) return false;
  let cyr = 0, moji = 0, alnum = 0;
  for (const ch of t) {
    const o = ch.codePointAt(0)!;
    if (o >= 0x400 && o <= 0x4ff) cyr++;
    // mojibake = Latin-Ext/IPA range or control chars; bullets (U+0095/U+2022) are
    // legitimate extraction artifacts of the schedule grids, not mojibake
    else if ((o >= 0x80 && o <= 0x2ff && o !== 0x95 && o !== 0x2022) || (o < 0x20 && o !== 0x09 && o !== 0x0a && o !== 0x0d)) moji++;
    else if ((o >= 0x30 && o <= 0x39) || (o >= 0x41 && o <= 0x5a) || (o >= 0x61 && o <= 0x7a)) alnum++;
  }
  const letters = cyr + moji + alnum;
  if (!letters) return false;
  return moji / letters < 0.05;
}

/** Mistral OCR fallback (layout-aware markdown incl. tables) for scanned or
 *  mojibake PDFs. Billed per page, but KV-cached for 7 days like the raw text. */
async function ocrPdf(url: string): Promise<string | null> {
  if (!MISTRAL_KEY) return null;
  try {
    const res = await fetch('https://api.mistral.ai/v1/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MISTRAL_KEY}` },
      body: JSON.stringify({
        model: 'mistral-ocr-latest',
        document: { type: 'document_url', document_url: url },
        include_image_base64: false,
      }),
    });
    if (!res.ok) return null;
    const j: any = await res.json();
    const pages: string[] = (j.pages || []).map((p: any) => String(p.markdown || ''));
    const md = pages.join('\n\n').trim();
    return md.length >= 40 ? md : null;
  } catch {
    return null;
  }
}

const UA = 'polytech-ai/1.0 (+https://github.com/zakhar-aleks/polytech-ai; official-source lookup)';
const SEARCH_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export function isAllowedUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && ALLOWED_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function cleanHtml(t: string): string {
  return t
    .replace(/<script[\s\S]*?<\/script>/gis, ' ')
    .replace(/<style[\s\S]*?<\/style>/gis, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gis, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Keep link targets for OFFICIAL hosts as "text (url)" so the agent can follow
 *  them with fetch_page (still allow-listed). External links are dropped. */
function preserveOfficialLinks(html: string): string {
  return html.replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, text) => {
    try {
      const abs = new URL(href, 'https://lpnu.ua').toString();
      if (isAllowedUrl(abs)) return `${text} (${abs})`;
    } catch { /* not a url */ }
    return text;
  });
}

const searchCache = new Map<string, { at: number; payload: string }>();

async function ddgSearch(q: string): Promise<string | null> {
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
    headers: {
      'User-Agent': SEARCH_UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'uk-UA,uk;q=0.9,en;q=0.8',
    },
  }).catch(() => null);
  if (!res?.ok) return null;
  const html = await res.text();
  // <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=<urlencoded>">title</a>
  const blocks = html.split('class="result ').slice(1);
  const links = blocks
    .map((b) => {
      const a = /<a[^>]+class="result__a"[^>]+href="(?:https?:)?\/\/duckduckgo\.com\/l\/\?[^"]*?uddg=([^"&]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(b);
      if (!a) return null;
      const sn = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/.exec(b);
      return {
        url: decodeURIComponent(a[1]),
        title: cleanHtml(a[2]).slice(0, 200),
        snippet: sn ? cleanHtml(sn[1]).slice(0, 300) : '',
      };
    })
    .filter((l): l is NonNullable<typeof l> => !!l && l.url.startsWith('http') && l.url.includes('lpnu.ua'));
  return JSON.stringify(links);
}

async function mojeekSearch(q: string): Promise<string | null> {
  const res = await fetch(`https://www.mojeek.com/search?q=${encodeURIComponent(q)}`, {
    headers: { 'User-Agent': SEARCH_UA, Accept: 'text/html', 'Accept-Language': 'uk-UA,uk;q=0.9' },
  }).catch(() => null);
  if (!res?.ok) return null;
  const html = await res.text();
  const links = [...html.matchAll(/<a[^>]+class="title[^"]*"[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<p[^>]*>([\s\S]*?)<\/p>)?/g)]
    .map((m) => ({ url: m[1].replace(/&amp;/g, '&'), title: cleanHtml(m[2]).slice(0, 200), snippet: m[3] ? cleanHtml(m[3]).slice(0, 300) : '' }))
    .filter((l) => l.url.includes('lpnu.ua'));
  return JSON.stringify(links);
}


async function braveSearch(q: string): Promise<string | null> {
  const res = await fetch(`https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web`, {
    headers: { 'User-Agent': SEARCH_UA, Accept: 'text/html', 'Accept-Language': 'uk-UA,uk;q=0.9' },
  }).catch(() => null);
  if (!res?.ok) return null;
  const html = await res.text();
  const links = [...html.matchAll(/<a[^>]+href="(https:\/\/[^"]*lpnu\.ua[^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
    .map((m) => ({ url: m[1].replace(/&amp;/g, '&'), title: cleanHtml(m[2]).slice(0, 200), snippet: '' }))
    .filter((l) => !l.url.includes('brave.com'));
  return JSON.stringify(links);
}

async function bingSearch(q: string): Promise<string | null> {
  const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(q)}&count=10`, {
    headers: { 'User-Agent': SEARCH_UA, Accept: 'text/html', 'Accept-Language': 'uk-UA,uk;q=0.9' },
  }).catch(() => null);
  if (!res?.ok) return null;
  const html = await res.text();
  const items = [...html.matchAll(/<li class="b_algo"[\s\S]*?<h2><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)<\/li>/g)];
  const out: any[] = [];
  for (const m of items) {
    const bm = /u=a1([A-Za-z0-9_-]+)/.exec(m[1]);
    let url = m[1];
    if (bm) {
      try { url = atob(bm[1].replace(/-/g, '+').replace(/_/g, '/') + '=='); } catch { continue; }
    }
    if (!url.startsWith('http') || !url.includes('lpnu.ua')) continue;
    const sn = /<p[^>]*>([\s\S]*?)<\/p>/.exec(m[3] || '');
    out.push({ url, title: cleanHtml(m[2]).slice(0, 200), snippet: sn ? cleanHtml(sn[1]).slice(0, 300) : '' });
  }
  return JSON.stringify(out);
}


/** Search lpnu.ua's OWN search engine (Drupal /search/node) — official, reliable,
 *  and guaranteed on-topic. Returns official results with titles + snippets.
 *  Sanitizes the query (Drupal returns 0 hits if year tokens like 2026/2027 are present). */
async function lpnuSearch(q: string): Promise<string | null> {
  const sanitize = (s: string) =>
    s.replace(/site:lpnu\.ua/gi, '').replace(/\blpnu\.ua\b/gi, '').replace(/\d{4}(\s*\/\s*\d{4})?/g, ' ').replace(/\s+/g, ' ').trim();
  const run = async (query: string): Promise<any[] | null> => {
    const res = await fetch(`https://lpnu.ua/search/node?keys=${encodeURIComponent(query)}`, {
      headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'uk-UA,uk;q=0.9' },
    }).catch(() => null);
    if (!res?.ok) return null;
    const html = await res.text();
    const main = /<main[\s\S]*?<\/main>/.exec(html)?.[0] || html;
    const out: any[] = [];
    for (const m of main.matchAll(/<h[23][^>]*>\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
      let url = m[1];
      if (url.startsWith('/')) url = 'https://lpnu.ua' + url;
      if (!url.includes('lpnu.ua')) continue;
      const sn = /<p[^>]*>([\s\S]*?)<\/p>/.exec(main.slice(m.index, m.index + 2000));
      out.push({ url, title: cleanHtml(m[2]).slice(0, 200), snippet: sn ? cleanHtml(sn[1]).slice(0, 300) : '' });
      if (out.length >= 8) break;
    }
    return out;
  };
  const clean = sanitize(q);
  let out = await run(clean);
  if (out && out.length) return JSON.stringify(out);
  const words = clean.split(' ').filter(Boolean);
  if (words.length > 3) {
    out = await run(words.slice(0, 3).join(' '));
    if (out && out.length) return JSON.stringify(out);
  }
  return JSON.stringify(out || []);
}

export async function webSearch(query: string, k = 5): Promise<string> {
  const q = `site:lpnu.ua ${query} lpnu.ua`;
  const cached = searchCache.get(q);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.payload;
  const raw = (await lpnuSearch(q)) || (await ddgSearch(q)) || (await mojeekSearch(q)) || (await braveSearch(q)) || (await bingSearch(q));
  let results: any[] = [];
  try { results = JSON.parse(raw || '[]'); } catch { results = []; }
  const seen = new Set<string>();
  const out: any[] = [];
  for (const l of results) {
    if (seen.has(l.url)) continue;
    seen.add(l.url);
    out.push(l);
    if (out.length >= k) break;
  }
  const payload = JSON.stringify({ ok: out.length > 0, results: out });
  searchCache.set(q, { at: Date.now(), payload });
  return payload;
}

export async function fetchPage(url: string, maxChars = 8000): Promise<string> {
  if (!isAllowedUrl(url)) {
    return JSON.stringify({ ok: false, error: 'Only official lpnu.ua hosts are allowed' });
  }
  const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow' }).catch((e) => null);
  if (!res?.ok) return JSON.stringify({ ok: false, error: `fetch HTTP ${res?.status}` });
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('pdf') || /\.pdf($|\?)/i.test(new URL(res.url).pathname)) {
    const etag = res.headers.get('etag');
    const lastmod = res.headers.get('last-modified');
    const buf = new Uint8Array(await res.arrayBuffer());
    // 1) KV cache of the official PDF's extracted text (freshness-checked by etag/last-modified)
    if (KV) {
      try {
        const metaRaw = await KV.get(`pdfmeta:${res.url}`);
        const cached = await KV.get(`pdftext:${res.url}`);
        if (cached) {
          let fresh = false;
          if (metaRaw) {
            try {
              const meta = JSON.parse(metaRaw);
              fresh = (etag && meta.etag === etag) || (!etag && lastmod && meta.lastmod === lastmod) || (!etag && !lastmod);
            } catch { fresh = true; }
          } else fresh = true;
          if (fresh) return JSON.stringify({ ok: true, url: res.url, kind: 'pdf', cached: true, text: cached.slice(0, Math.max(maxChars, 80000)) });
          // stale cache: re-extract below; if it fails we return the stale copy with a note
          const live = await extractPdfBest(buf, res.url);
          if (live) {
            await KV.put(`pdftext:${res.url}`, live.text, { expirationTtl: 7 * 24 * 3600 }).catch(() => null);
            await KV.put(`pdfmeta:${res.url}`, JSON.stringify({ etag, lastmod, at: Date.now() }), { expirationTtl: 7 * 24 * 3600 }).catch(() => null);
            return JSON.stringify({ ok: true, url: res.url, kind: 'pdf', etag, extractor: live.extractor, text: live.text.slice(0, Math.max(maxChars, 80000)) });
          }
          return JSON.stringify({ ok: true, url: res.url, kind: 'pdf', cached: true, stale: true, note: 'cached copy; the file on lpnu.ua may have been updated', text: cached.slice(0, Math.max(maxChars, 80000)) });
        }
      } catch { /* fall through to live parse */ }
    }
    // 2) live parse (in-worker CID-aware, with Mistral OCR fallback for scans/mojibake)
    const live = await extractPdfBest(buf, res.url);
    if (live) {
      if (KV) {
        await KV.put(`pdftext:${res.url}`, live.text, { expirationTtl: 7 * 24 * 3600 }).catch(() => null);
        await KV.put(`pdfmeta:${res.url}`, JSON.stringify({ etag, lastmod, at: Date.now() }), { expirationTtl: 7 * 24 * 3600 }).catch(() => null);
      }
      return JSON.stringify({ ok: true, url: res.url, kind: 'pdf', etag, extractor: live.extractor, text: live.text.slice(0, Math.max(maxChars, 80000)) });
    }
    let dbg = { kv: !!KV };
    if (KV) {
      try {
        const metaRaw2 = await KV.get(`pdfmeta:${res.url}`);
        const cached2 = await KV.get(`pdftext:${res.url}`);
        dbg = { kv: true, hasMeta: !!metaRaw2, hasText: !!cached2, key: `pdftext:${res.url}`.slice(0, 120) };
      } catch (e: any) { dbg = { kv: true, err: String(e?.message || e) }; }
    }
    return JSON.stringify({ ok: false, url: res.url, dbg, error: 'PDF too large to parse in-worker on the current plan', hint: 'Use web_search with a specific query — search snippets of lpnu.ua PDFs often contain the dates; or fetch the HTML page that links this PDF.' });
  }
  const text = cleanHtml(preserveOfficialLinks(await res.text()));
  return JSON.stringify({ ok: true, url: res.url, kind: 'html', text: text.slice(0, maxChars) });
}

async function tryLivePdf(buf: Uint8Array): Promise<string | null> {
  if (buf.length > 700_000) return null; // too CPU-heavy for the free 10 ms budget
  try {
    return await extractPdfText(buf, 80000);
  } catch {
    return null;
  }
}

/** Best available extraction: in-worker CID-aware parse if it passes the quality
 *  gate, else Mistral OCR (layout-aware markdown), else whatever we got. */
async function extractPdfBest(buf: Uint8Array, url: string): Promise<{ text: string; extractor: string } | null> {
  const live = await tryLivePdf(buf);
  if (live && pdfTextOk(live)) return { text: live, extractor: 'pdftext' };
  const ocr = await ocrPdf(url);
  if (ocr) return { text: ocr, extractor: 'ocr' };
  return live ? { text: live, extractor: 'pdftext-lowq' } : null;
}

/** Deterministic parsed summary of a grafik*.pdf (schedule grid), KV-cached by
 *  URL+ETag so a re-uploaded PDF re-parses immediately. Layout-aware (x-column
 *  bucketing) first, flat-text parse as fallback. */
export async function fetchGrafikSummary(url: string): Promise<string | null> {
  if (!isAllowedUrl(url)) return null;
  const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow' }).catch(() => null);
  if (!res?.ok) return null;
  const etag = res.headers.get('etag') || '';
  const key = `grafik:v4:${url}:${etag}`;
  if (KV) {
    const cached = await KV.get(key).catch(() => null);
    if (cached) return cached;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  let out: string | null = null;
  try {
    const cells = await extractPdfCells(buf);
    const sum = parseGrafikCells(cells, url);
    if (sum) out = formatGrafik(sum);
  } catch { /* fall through to flat */ }
  if (!out) {
    try {
      const txt = await extractPdfText(buf, 300000);
      const sum = parseGrafik(txt, url);
      if (sum) out = formatGrafik(sum);
    } catch { /* ignore */ }
  }
  if (out && KV) await KV.put(key, out, { expirationTtl: 7 * 24 * 3600 }).catch(() => null);
  return out;
}

export const WEB_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'web_search',
      description:
        'Real-time search on OFFICIAL LPNU sources only (forced site:lpnu.ua). Use for CURRENT info: session/exam dates, schedules, deadlines, news, order changes. Returns official lpnu.ua links with titles and snippets.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search query in Ukrainian/English (site:lpnu.ua is added automatically)' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'fetch_page',
      description:
        'Fetch and read a page or PDF from an official lpnu.ua host (lpnu.ua, student.lpnu.ua, vns.lpnu.ua, directory.lpnu.ua…). PDFs are converted to text. Use after web_search to read the actual dates/content — e.g. the hrafiky-navchalnoho-protsesu page links schedule PDFs (grafik*.pdf) with week-by-week dates; fetch those to answer "коли сесія/канікули". Returns cleaned text (truncated).',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'Full https URL of an official lpnu.ua page' } },
        required: ['url'],
      },
    },
  },
];

export async function executeWebTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === 'web_search') return webSearch(String(args.query || ''));
  if (name === 'fetch_page') return fetchPage(String(args.url || ''));
  return JSON.stringify({ ok: false, error: `unknown tool: ${name}` });
}

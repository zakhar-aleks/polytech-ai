/**
 * Minimal dependency-free PDF text extractor for Cloudflare Workers.
 * Uses only DecompressionStream + TextDecoder (both available in the Workers runtime).
 *
 * Handles the LPNU schedule/regulation PDFs: Type0/Identity-H fonts without ToUnicode
 * (CID -> unicode recovered from the embedded TrueType 'cmap' / 'post' glyph names),
 * FlateDecode content streams, Tj/TJ/'/" text operators.
 *
 * CPU-conscious (free Workers plan has a 10 ms CPU budget):
 *  - never decodes the whole file to a string; objects are located by byte scanning
 *  - streams are inflated with a hard cap, fonts capped lower
 *  - text operators are extracted with a single-pass O(n) scanner (no backtracking)
 *  - total work is capped; oversized PDFs throw 'too large' and the caller falls back
 *    to the KV-cached official copy (see webtools.fetchPage)
 */

const MAC_NAMES = ['.notdef','.null','nonmarkingreturn','space','exclam','quotedbl','numbersign','dollar','percent','ampersand','quotesingle','parenleft','parenright','asterisk','plus','comma','hyphen','period','slash','zero','one','two','three','four','five','six','seven','eight','nine','colon','semicolon','less','equal','greater','question','at','A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P','Q','R','S','T','U','V','W','X','Y','Z','bracketleft','backslash','bracketright','asciicircum','underscore','grave','a','b','c','d','e','f','g','h','i','j','k','l','m','n','o','p','q','r','s','t','u','v','w','x','y','z','braceleft','bar','braceright','asciitilde'];

function glyphNameToUni(n: string | null): number | null {
  if (!n) return null;
  let m = /^uni([0-9A-Fa-f]{4,6})$/.exec(n);
  if (m) return parseInt(m[1], 16);
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(n);
  if (m) return parseInt(m[1], 16);
  m = /^afii(\d+)$/.exec(n);
  if (m) {
    const v = parseInt(m[1], 10);
    if (v === 10033) return 0x0401;
    if (v === 10081) return 0x0451;
    if (v >= 10017 && v <= 10082) return 0x0410 + (v - 10017);
  }
  const idx = MAC_NAMES.indexOf(n);
  if (idx >= 32 && idx < 127) return idx;
  return null;
}

const MAX_COMPRESSED = 3_000_000;
const MAX_STREAM_INFLATED = 1_000_000;
const MAX_FONT_INFLATED = 300_000;
const MAX_CONTENT_SCANNED = 2_500_000;

async function inflateCapped(data: Uint8Array, cap: number): Promise<Uint8Array | null> {
  try {
    const ds = new DecompressionStream('deflate');
    const reader = new Blob([data as any]).stream().pipeThrough(ds).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.length;
        if (total >= cap) { await reader.cancel().catch(() => null); break; }
      }
    }
    const out = new Uint8Array(total);
    let o = 0;
    for (const ch of chunks) { out.set(ch.subarray(0, Math.min(ch.length, total - o)), o); o += ch.length; }
    return out.subarray(0, o);
  } catch {
    return null;
  }
}

const u16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const i16 = (b: Uint8Array, o: number) => { const v = u16(b, o); return v >= 0x8000 ? v - 0x10000 : v; };
const u32 = (b: Uint8Array, o: number) => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);

function fontMaps(font: Uint8Array): Map<number, number> {
  const out = new Map<number, number>();
  if (!font || font.length < 12) return out;
  const magic = u32(font, 0);
  if (magic !== 0x00010000 && magic !== 0x4f54544f && magic !== 0x74727565) return out;
  const nt = u16(font, 4);
  const tabs: Record<string, { o: number; l: number }> = {};
  for (let i = 0; i < nt; i++) {
    const off = 12 + i * 16;
    const tag = String.fromCharCode(font[off], font[off + 1], font[off + 2], font[off + 3]);
    const o = u32(font, off + 8), l = u32(font, off + 12);
    if (o + l <= font.length) tabs[tag] = { o, l };
  }
  if (tabs.cmap) {
    const cm = font.subarray(tabs.cmap.o, tabs.cmap.o + tabs.cmap.l);
    const n = u16(cm, 2);
    const prefs = [[3, 10], [3, 1], [0, 6], [0, 4], [3, 0], [0, 3], [0, 2], [0, 1], [0, 0]];
    let best: { soff: number; fmt: number; rank: number } | null = null;
    for (let i = 0; i < n; i++) {
      const pid = u16(cm, 4 + i * 8), eid = u16(cm, 6 + i * 8), soff = u32(cm, 8 + i * 8);
      if (soff + 2 > cm.length) continue;
      const fmt = u16(cm, soff);
      const rank = prefs.findIndex(([p, e]) => p === pid && e === eid);
      if (rank >= 0 && (best === null || rank < best.rank)) best = { soff, fmt, rank };
    }
    if (best) {
      const { soff, fmt } = best;
      if (fmt === 4 && soff + 14 <= cm.length) {
        const segX2 = u16(cm, soff + 6); const seg = segX2 / 2; const b = soff + 14;
        if (b + 4 * segX2 + 2 <= cm.length) {
          for (let i = 0; i < seg; i++) {
            const end = u16(cm, b + i * 2);
            const start = u16(cm, b + segX2 + 2 + i * 2);
            const delta = i16(cm, b + 2 * segX2 + 2 + i * 2);
            const ro = u16(cm, b + 3 * segX2 + 2 + i * 2);
            for (let c = start; c <= Math.min(end, 0xffff); c++) {
              if (c === 0xffff) continue;
              let gid: number;
              if (ro === 0) gid = (c + delta) & 0xffff;
              else {
                const gi = b + 3 * segX2 + 2 + i * 2 + ro + 2 * (c - start);
                if (gi + 2 > cm.length) continue;
                gid = u16(cm, gi);
                if (gid) gid = (gid + delta) & 0xffff;
              }
              if (gid) out.set(gid, c);
            }
          }
        }
      } else if (fmt === 12 && soff + 16 <= cm.length) {
        const ng = u32(cm, soff + 12); let p = soff + 16;
        for (let i = 0; i < ng && p + 12 <= cm.length; i++) {
          const s = u32(cm, p), e = u32(cm, p + 4), g = u32(cm, p + 8); p += 12;
          for (let c = s; c <= e && c <= s + 0x20000; c++) out.set(g + (c - s), c);
        }
      } else if (fmt === 6 && soff + 10 <= cm.length) {
        const first = u16(cm, soff + 6), cnt = u16(cm, soff + 8);
        for (let i = 0; i < cnt && soff + 10 + i * 2 + 2 <= cm.length; i++) out.set(first + i, u16(cm, soff + 10 + i * 2));
      } else if (fmt === 0 && soff + 262 <= cm.length) {
        for (let i = 0; i < 256; i++) out.set(i, cm[soff + 6 + i]);
      }
    }
  }
  if (tabs.post && u32(font, tabs.post.o) === 0x00020000) {
    const p = font.subarray(tabs.post.o, tabs.post.o + tabs.post.l);
    if (p.length >= 34) {
      const n = u16(p, 32);
      const names: string[] = [];
      let q = 34 + 2 * n;
      for (let i = 0; i < n && q < p.length; i++) {
        const ln = p[q]; names.push(String.fromCharCode(...p.subarray(q + 1, Math.min(q + 1 + ln, p.length)))); q += 1 + ln;
      }
      let numGlyphs = 0;
      if (tabs.maxp) numGlyphs = u16(font, tabs.maxp.o + 4);
      for (let gid = 258; gid < 258 + n && gid < numGlyphs; gid++) {
        const ix = u16(p, 34 + (gid - 258) * 2);
        const nm = ix < 258 ? MAC_NAMES[ix] : names[ix - 258];
        const uni = glyphNameToUni(nm);
        if (uni !== null && !out.has(gid)) out.set(gid, uni);
      }
    }
  }
  return out;
}

function parseToUnicode(txt: string): Map<number, string> {
  const map = new Map<number, string>();
  const dec = (h: string) => {
    let s = '';
    for (let i = 0; i + 3 < h.length + 1; i += 4) {
      const cp = parseInt(h.substr(i, 4), 16);
      s += String.fromCodePoint(Number.isNaN(cp) || cp > 0xffff ? 0xfffd : cp);
    }
    return s;
  };
  for (const m of txt.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const mm of m[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(parseInt(mm[1], 16), dec(mm[2]));
  }
  for (const m of txt.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const mm of m[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const lo = parseInt(mm[1], 16), hi = parseInt(mm[2], 16), base = parseInt(mm[3], 16);
      for (let c = lo; c <= Math.min(hi, lo + 0xffff); c++) map.set(c, String.fromCodePoint(base + (c - lo)));
    }
  }
  return map;
}

const latin = new TextDecoder('latin1');

function decodeHexToStr(h: string, map: Map<number, number | string> | null): string {
  let clean = '';
  for (let i = 0; i < h.length; i++) { const ch = h.charCodeAt(i); if ((ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102)) clean += h[i]; }
  if (clean.length % 2) clean += '0';
  let str = '';
  if (map && map.size) {
    for (let i = 0; i + 1 < clean.length; i += 4) {
      const cid = parseInt(clean.substr(i, 4), 16);
      const v = map.get(cid);
      str += v !== undefined ? (typeof v === 'number' ? String.fromCodePoint(v) : v) : '';
    }
  } else {
    for (let i = 0; i + 1 < clean.length; i += 2) str += String.fromCharCode(parseInt(clean.substr(i, 2), 16));
  }
  return str;
}

/** Single-pass O(n) scanner over a content stream: extracts text from <hex> Tj/TJ,
 *  (literal) Tj and [...] TJ, inserting a space at Td/TD/T* line moves. */
function scanContent(c: string, resolveFont: (name: string | null) => Map<number, number | string>, budget: { scanned: number }): string {
  const out: string[] = [];
  const n = c.length;
  let i = 0;
  let curFont: string | null = null;
  const mapFor = () => resolveFont(curFont);
  const fontName = /^[A-Za-z][A-Za-z0-9]*$/;
  while (i < n && budget.scanned < MAX_CONTENT_SCANNED) {
    const ch = c[i];
    if (ch === '<') {
      if (c[i + 1] === '<') { // dict — skip to matching >>
        let depth = 0, j = i;
        while (j < n) { if (c[j] === '<' && c[j + 1] === '<') { depth++; j += 2; } else if (c[j] === '>' && c[j + 1] === '>') { depth--; j += 2; if (!depth) break; } else j++; }
        i = j; continue;
      }
      let j = c.indexOf('>', i + 1);
      if (j < 0) break;
      out.push(decodeHexToStr(c.slice(i + 1, j), mapFor()));
      i = j + 1; budget.scanned += j - i; continue;
    }
    if (ch === '(') {
      let j = i + 1, depth = 1, lit = '';
      while (j < n && depth > 0) {
        const cc = c[j];
        if (cc === '\\') { lit += c[j + 1] ?? ''; j += 2; continue; }
        if (cc === '(') depth++;
        else if (cc === ')') { depth--; if (!depth) break; }
        lit += cc; j++;
      }
      out.push(lit);
      i = j + 1; continue;
    }
    if (ch === '[') {
      // array — collect hex strings until ']' (bounded), used by TJ
      let j = i + 1, arr = '';
      while (j < n && c[j] !== ']') { arr += c[j]; j++; if (j - i > 8192) break; }
      for (const hm of arr.matchAll(/<([0-9A-Fa-f\s]+)>/g)) out.push(decodeHexToStr(hm[1], mapFor()));
      i = j + 1; continue;
    }
    if (ch === '/') {
      let j = i + 1;
      while (j < n && fontName.test(c[j])) j++;
      const name = c.slice(i + 1, j);
      // lookahead for "Tf"
      let k = j; while (k < n && (c[k] === ' ' || c[k] === '\n' || c[k] === '\r' || c[k] === '\t')) k++;
      let m = k; while (m < n && /[0-9.]/.test(c[m])) m++;
      let k2 = m; while (k2 < n && (c[k2] === ' ' || c[k2] === '\n' || c[k2] === '\r' || c[k2] === '\t')) k2++;
      if (c.slice(k2, k2 + 2) === 'Tf') { curFont = name; i = k2 + 2; continue; }
      i = j; continue;
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '*' || ch === '\'' || ch === '"') {
      let j = i;
      while (j < n && /[A-Za-z*'"]/.test(c[j])) j++;
      const op = c.slice(i, j);
      if (op === 'Td' || op === 'TD' || op === 'T*') out.push(' ');
      i = j; continue;
    }
    i++;
    budget.scanned++;
  }
  return out.join('');
}

const OBJ = [0x6f, 0x62, 0x6a]; // 'obj'
function* findObjs(data: Uint8Array) {
  for (let i = 0; i < data.length - 8; i++) {
    if (data[i] === OBJ[0] && data[i + 1] === OBJ[1] && data[i + 2] === OBJ[2] && data[i - 1] === 0x20) {
      // parse "<num> <gen> obj" backwards: skip spaces, gen digits, spaces, num digits
      let j = i - 1;
      while (j > 0 && data[j] === 0x20) j--;
      while (j > 0 && data[j] >= 0x30 && data[j] <= 0x39) j--; // generation
      while (j > 0 && data[j] === 0x20) j--;
      const nEnd = j + 1;
      while (j > 0 && data[j] >= 0x30 && data[j] <= 0x39) j--;
      const num = parseInt(latin.decode(data.subarray(j + 1, nEnd)), 10);
      if (Number.isFinite(num) && num > 0) yield { num, dictStart: i + 3 };
    }
  }
}

interface PdfSetup {
  streamOf: (o: { num: number; dict: string; stream: Uint8Array | null }) => Uint8Array | null;
  resolveFont: (name: string | null) => Map<number, number | string>;
  objs: { num: number; dict: string; stream: Uint8Array | null }[];
  budget: { scanned: number };
}

async function setupPdf(pdfBytes: Uint8Array): Promise<PdfSetup> {
  if (pdfBytes.length > MAX_COMPRESSED) throw new Error('PDF too large for in-worker parsing');
  const data = pdfBytes;

  interface Obj { num: number; dict: string; stream: Uint8Array | null }
  const objs: Obj[] = [];
  for (const { num, dictStart } of findObjs(data)) {
    // dict: from dictStart, find '<<' ... '>>'
    let p = dictStart;
    while (p < data.length && (data[p] === 0x20 || data[p] === 0x0a || data[p] === 0x0d || data[p] === 0x09)) p++;
    let dict = '';
    let stream: Uint8Array | null = null;
    if (data[p] === 0x3c && data[p + 1] === 0x3c) {
      let depth = 0, j = p;
      while (j < data.length - 1) {
        if (data[j] === 0x3c && data[j + 1] === 0x3c) { depth++; j += 2; }
        else if (data[j] === 0x3e && data[j + 1] === 0x3e) { depth--; j += 2; if (!depth) break; }
        else j++;
      }
      dict = latin.decode(data.subarray(p, j));
      // stream?
      let s = j;
      while (s < data.length && (data[s] === 0x20 || data[s] === 0x0a || data[s] === 0x0d || data[s] === 0x09)) s++;
      if (latin.decode(data.subarray(s, s + 6)) === 'stream') {
        let sStart = s + 6;
        if (data[sStart] === 0x0d && data[sStart + 1] === 0x0a) sStart += 2;
        else if (data[sStart] === 0x0a) sStart += 1;
        const needle = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];
        let sEnd = -1;
        outer: for (let q = sStart; q < data.length - 9; q++) {
          for (let w = 0; w < 9; w++) if (data[q + w] !== needle[w]) continue outer;
          sEnd = q; break outer;
        }
        if (sEnd > sStart) {
          let e = sEnd;
          if (data[e - 2] === 0x0d && data[e - 1] === 0x0a) e -= 2;
          else if (data[e - 1] === 0x0a) e -= 1;
          stream = data.subarray(sStart, e);
        }
      }
    }
    objs.push({ num, dict, stream });
  }
  const byNum = new Map(objs.map((o) => [o.num, o]));

  const inflated = new Map<number, Uint8Array | null>();
  for (const o of objs) {
    if (o.stream && o.dict.includes('FlateDecode')) {
      const isFont = o.dict.includes('FontFile');
      inflated.set(o.num, await inflateCapped(o.stream, isFont ? MAX_FONT_INFLATED : MAX_STREAM_INFLATED));
    }
  }
  const streamOf = (o: Obj): Uint8Array | null => (inflated.has(o.num) ? inflated.get(o.num)! : o.stream);

  const fontInfo = new Map<number, { toUni: Map<number, string> | null; ffMap: Map<number, number> | null }>();
  for (const o of objs) {
    if (!o.dict.includes('/Type') || !o.dict.includes('/Font')) continue;
    let toUni: Map<number, string> | null = null;
    let ffMap: Map<number, number> | null = null;
    const tu = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(o.dict);
    if (tu) {
      const tObj = byNum.get(parseInt(tu[1], 10));
      const s = tObj ? streamOf(tObj) : null;
      if (s) toUni = parseToUnicode(latin.decode(s));
    }
    let ff: number | null = null;
    const desc = /\/FontDescriptor\s+(\d+)\s+0\s+R/.exec(o.dict);
    if (desc) {
      const dObj = byNum.get(parseInt(desc[1], 10));
      const f2 = dObj ? /\/FontFile2\s+(\d+)\s+0\s+R/.exec(dObj.dict) : null;
      if (f2) ff = parseInt(f2[1], 10);
    }
    if (ff === null) {
      const f2 = /\/FontFile2\s+(\d+)\s+0\s+R/.exec(o.dict);
      if (f2) ff = parseInt(f2[1], 10);
    }
    if (ff !== null) {
      const fObj = byNum.get(ff);
      const s = fObj ? streamOf(fObj) : null;
      if (s) ffMap = fontMaps(s);
    }
    if (toUni || ffMap) fontInfo.set(o.num, { toUni, ffMap });
  }

  const nameToFont = new Map<string, number>();
  for (const o of objs) {
    for (const fm of o.dict.matchAll(/\/([A-Za-z][A-Za-z0-9]*)\s+(\d+)\s+0\s+R/g)) {
      const fnum = parseInt(fm[2], 10);
      if (fontInfo.has(fnum) && !nameToFont.has(fm[1])) nameToFont.set(fm[1], fnum);
    }
  }

  const union = new Map<number, number | string>();
  for (const [, fi] of fontInfo) {
    if (fi.ffMap) for (const [k, v] of fi.ffMap) if (!union.has(k)) union.set(k, v);
    if (fi.toUni) for (const [k, v] of fi.toUni) if (!union.has(k)) union.set(k, v);
  }

  const budget = { scanned: 0 };
  const resolveFont = (fname: string | null) => {
    const fObj = fname ? nameToFont.get(fname) : undefined;
    const fi = fObj !== undefined ? fontInfo.get(fObj) : null;
    if (fi) return (fi.toUni as Map<number, number | string>) ?? (fi.ffMap as Map<number, number | string>) ?? union;
    return union;
  };
  return { streamOf, resolveFont, objs, budget };
}

export async function extractPdfText(pdfBytes: Uint8Array, maxChars = 20000): Promise<string> {
  const { streamOf, resolveFont, objs, budget } = await setupPdf(pdfBytes);
  const out: string[] = [];
  for (const o of objs) {
    const s = streamOf(o);
    if (!s) continue;
    // quick check: is this a content stream?
    const head = latin.decode(s.subarray(0, Math.min(4000, s.length)));
    if (!head.includes('BT')) continue;
    const c = s.length > 4_000_000 ? latin.decode(s.subarray(0, 4_000_000)) : latin.decode(s);
    const text = scanContent(c, resolveFont, budget);
    out.push(text.replace(/[ \t]+/g, ' '));
    if (budget.scanned >= MAX_CONTENT_SCANNED) break;
  }
  return out
    .join(' ')
    .replace(/\s+/g, ' ')
    .slice(0, maxChars)
    .trim();
}

/* ---------- position-aware extraction (for table/grid PDFs like the grafiks) ---------- */

export interface PdfCell { s: string; x: number; y: number }

/** Like scanContent, but tracks the text matrix (Tm/Td/TD/T*) and emits one cell
 *  per shown string with its (x, y) origin — enough to bucket grid cells into
 *  columns even when empty cells produce no tokens. */
function scanContentCells(c: string, resolveFont: (name: string | null) => Map<number, number | string>, budget: { scanned: number }): PdfCell[] {
  const out: PdfCell[] = [];
  const n = c.length;
  let i = 0;
  let curFont: string | null = null;
  let tx = 0, ty = 0, leading = 0;
  const nums: number[] = [];
  const mapFor = () => resolveFont(curFont);
  const fontName = /^[A-Za-z][A-Za-z0-9]*$/;
  const emit = (s: string) => { if (s) out.push({ s, x: tx, y: ty }); };
  while (i < n && budget.scanned < MAX_CONTENT_SCANNED && out.length < 40000) {
    const ch = c[i];
    if (ch === '<') {
      if (c[i + 1] === '<') {
        let depth = 0, j = i;
        while (j < n) { if (c[j] === '<' && c[j + 1] === '<') { depth++; j += 2; } else if (c[j] === '>' && c[j + 1] === '>') { depth--; j += 2; if (!depth) break; } else j++; }
        i = j; continue;
      }
      let j = c.indexOf('>', i + 1);
      if (j < 0) break;
      emit(decodeHexToStr(c.slice(i + 1, j), mapFor()));
      i = j + 1; budget.scanned += j - i; continue;
    }
    if (ch === '(') {
      let j = i + 1, depth = 1, lit = '';
      while (j < n && depth > 0) {
        const cc = c[j];
        if (cc === '\\') { lit += c[j + 1] ?? ''; j += 2; continue; }
        if (cc === '(') depth++;
        else if (cc === ')') { depth--; if (!depth) break; }
        lit += cc; j++;
      }
      emit(lit);
      i = j + 1; continue;
    }
    if (ch === '[') {
      let j = i + 1, arr = '';
      while (j < n && c[j] !== ']') { arr += c[j]; j++; if (j - i > 8192) break; }
      for (const hm of arr.matchAll(/<([0-9A-Fa-f\s]+)>/g)) emit(decodeHexToStr(hm[1], mapFor()));
      i = j + 1; continue;
    }
    if (ch === '/') {
      let j = i + 1;
      while (j < n && fontName.test(c[j])) j++;
      const name = c.slice(i + 1, j);
      let k = j; while (k < n && (c[k] === ' ' || c[k] === '\n' || c[k] === '\r' || c[k] === '\t')) k++;
      let m = k; while (m < n && /[0-9.]/.test(c[m])) m++;
      let k2 = m; while (k2 < n && (c[k2] === ' ' || c[k2] === '\n' || c[k2] === '\r' || c[k2] === '\t')) k2++;
      if (c.slice(k2, k2 + 2) === 'Tf') { curFont = name; i = k2 + 2; continue; }
      i = j; continue;
    }
    if (ch >= '0' && ch <= '9' || ch === '-' || ch === '.') {
      let j = i;
      while (j < n && /[0-9.\-]/.test(c[j])) j++;
      const v = parseFloat(c.slice(i, j));
      if (Number.isFinite(v)) { nums.push(v); if (nums.length > 8) nums.shift(); }
      i = j; budget.scanned += j - i; continue;
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '*' || ch === '\'' || ch === '"') {
      let j = i;
      while (j < n && /[A-Za-z*'"]/.test(c[j])) j++;
      const op = c.slice(i, j);
      if (op === 'Tm' && nums.length >= 6) { tx = nums[nums.length - 2]; ty = nums[nums.length - 1]; }
      else if (op === 'BT') { tx = 0; ty = 0; } // BT resets the text matrix to identity
      else if (op === 'Td' && nums.length >= 2) { tx += nums[nums.length - 2]; ty += nums[nums.length - 1]; }
      else if (op === 'TD' && nums.length >= 2) { leading = nums[nums.length - 1]; tx += nums[nums.length - 2]; ty += nums[nums.length - 1]; }
      else if (op === 'T*') { ty -= leading; }
      nums.length = 0;
      i = j; continue;
    }
    i++;
    budget.scanned++;
  }
  return out;
}

export async function extractPdfCells(pdfBytes: Uint8Array): Promise<PdfCell[]> {
  const { streamOf, resolveFont, objs, budget } = await setupPdf(pdfBytes);
  const out: PdfCell[] = [];
  for (const o of objs) {
    const s = streamOf(o);
    if (!s) continue;
    const head = latin.decode(s.subarray(0, Math.min(4000, s.length)));
    if (!head.includes('BT')) continue;
    const c = s.length > 4_000_000 ? latin.decode(s.subarray(0, 4_000_000)) : latin.decode(s);
    out.push(...scanContentCells(c, resolveFont, budget));
    if (budget.scanned >= MAX_CONTENT_SCANNED) break;
  }
  return out;
}

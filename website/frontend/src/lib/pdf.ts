/**
 * Client-side .pdf export of an assistant answer.
 *
 * Replaces the old store-only-zip .docx writer: pdf-lib + @pdf-lib/fontkit
 * (both lazy-loaded on the first export click, never on page load) with the
 * app's self-hosted e-Ukraine fonts embedded (subset), so the PDF matches the
 * product's typography and Ukrainian renders natively:
 *   - headings  → e-Ukraine Head Bold (the display face used by the UI)
 *   - bold runs → e-Ukraine Medium (body text face has no true bold)
 *   - body      → e-Ukraine Regular
 *   - code      → DejaVu Sans Mono (full Cyrillic, free license)
 * Math keeps its TeX as plain text (same trade-off as before), mermaid
 * sources export as code blocks. A4, 56pt margins, footer with page numbers.
 */

export interface PdfAssets {
  regular: ArrayBuffer;
  medium: ArrayBuffer;
  headBold: ArrayBuffer;
  mono: ArrayBuffer;
}

const FONT_FILES: Record<keyof PdfAssets, string> = {
  regular: '/fonts/e-Ukraine-Regular.otf',
  medium: '/fonts/e-Ukraine-Medium.otf',
  headBold: '/fonts/e-UkraineHead-Bold.otf',
  mono: '/fonts/DejaVuSansMono.ttf',
};

let assetsPromise: Promise<PdfAssets> | null = null;
/** Fetch the four fonts from our own origin (no third party involved). */
export function loadPdfAssets(): Promise<PdfAssets> {
  if (!assetsPromise) {
    assetsPromise = Promise.all(
      (Object.keys(FONT_FILES) as (keyof PdfAssets)[]).map((k) =>
        fetch(FONT_FILES[k]).then((r) => {
          if (!r.ok) throw new Error(`font ${k}: HTTP ${r.status}`);
          return r.arrayBuffer();
        }),
      ),
    ).then(([regular, medium, headBold, mono]) => ({ regular, medium, headBold, mono }));
  }
  return assetsPromise;
}

// ---------- layout ----------
const A4: [number, number] = [595.28, 841.89];
const MARGIN = 56;
const CONTENT_W = A4[0] - 2 * MARGIN;

interface Ctx {
  doc: any; page: any; y: number; pages: number;
  reg: any; med: any; head: any; mono: any;
  rgb: (r: number, g: number, b: number) => any;
}

function newPage(c: Ctx) {
  c.page = c.doc.addPage(A4);
  c.pages++;
  c.y = A4[1] - MARGIN;
}

function ensure(c: Ctx, need: number) {
  if (c.y - need < MARGIN + 24) newPage(c);
}

const ink = (c: Ctx) => c.rgb(0.06, 0.06, 0.08);
const gray = (c: Ctx) => c.rgb(0.42, 0.45, 0.5);
const accent = (c: Ctx) => c.rgb(0.13, 0.19, 0.27);

/** Inline run: {text, bold, code, head} — mirrors render.ts/docx.ts tokenizer. */
type Run = { text: string; b?: boolean; code?: boolean; head?: boolean };

export function inlineRuns(s: string): Run[] {
  const runs: Run[] = [];
  const re = /(\*\*([^*]+)\*\*|\*([^*\n]+)\*|`([^`\n]+)`)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) runs.push({ text: s.slice(last, m.index) });
    if (m[2] !== undefined) runs.push({ text: m[2], b: true });
    else if (m[4] !== undefined) runs.push({ text: m[4], code: true });
    else if (m[3] !== undefined) runs.push({ text: m[3] }); // italics: e-Ukraine has no italic face
    last = m.index + m[0].length;
  }
  if (last < s.length) runs.push({ text: s.slice(last) });
  return runs.length ? runs : [{ text: s }];
}

const runFont = (c: Ctx, r: Run) => (r.head ? c.head : r.code ? c.mono : r.b ? c.med : c.reg);

/** Wrap mixed runs into lines that fit maxWidth. */
function wrapRuns(c: Ctx, runs: Run[], size: number, maxWidth: number) {
  const lines: { x: number; segs: { text: string; font: any }[] }[] = [];
  let cur: { x: number; segs: { text: string; font: any }[] } = { x: 0, segs: [] };
  const pushLine = () => { lines.push(cur); cur = { x: 0, segs: [] }; };
  for (const r of runs) {
    const font = runFont(c, r);
    const sz = r.code ? size - 1 : size;
    for (const w of r.text.split(/(\s+)/)) {
      let piece = w;
      if (!piece) continue;
      let width = font.widthOfTextAtSize(piece, sz);
      while (width > maxWidth - cur.x && piece.length > 1 && !/\s/.test(piece)) {
        let n = piece.length;
        while (n > 1 && font.widthOfTextAtSize(piece.slice(0, n), sz) > maxWidth - cur.x) n--;
        cur.segs.push({ text: piece.slice(0, n), font });
        pushLine();
        piece = piece.slice(n);
        width = font.widthOfTextAtSize(piece, sz);
      }
      if (width > maxWidth - cur.x) { pushLine(); if (/^\s+$/.test(piece)) continue; }
      cur.segs.push({ text: piece, font });
      cur.x += width;
    }
  }
  if (cur.segs.length) pushLine();
  return lines;
}

function drawWrapped(c: Ctx, runs: Run[], size: number, lineH: number, indent = 0, color: any = ink(c)) {
  const lines = wrapRuns(c, runs, size, CONTENT_W - indent);
  for (const line of lines) {
    ensure(c, lineH);
    let x = MARGIN + indent;
    for (const seg of line.segs) {
      const sz = seg.font === c.mono ? size - 1 : size;
      c.page.drawText(seg.text, { x, y: c.y - size, size: sz, font: seg.font, color });
      x += seg.font.widthOfTextAtSize(seg.text, sz);
    }
    c.y -= lineH;
  }
}

function heading(c: Ctx, level: number, text: string) {
  const size = level === 1 ? 17 : level === 2 ? 14 : 12.5;
  c.y -= level === 1 ? 10 : 7;
  ensure(c, size + 10);
  drawWrapped(c, inlineRuns(text).map((r) => ({ ...r, head: true })), size, size * 1.35, 0, accent(c));
  c.y -= 3;
}

function codeBlock(c: Ctx, lines: string[]) {
  const size = 9, lineH = 12.5;
  c.y -= 4;
  for (const ln of lines) {
    ensure(c, lineH + 2);
    c.page.drawRectangle({ x: MARGIN - 6, y: c.y - lineH - 2, width: CONTENT_W + 12, height: lineH + 2, color: c.rgb(0.94, 0.95, 0.96) });
    let x = MARGIN;
    let rest = ln || ' ';
    while (rest) {
      let n = rest.length;
      while (n > 1 && c.mono.widthOfTextAtSize(rest.slice(0, n), size) > CONTENT_W) n--;
      c.page.drawText(rest.slice(0, n), { x, y: c.y - size - 1.5, size, font: c.mono, color: ink(c) });
      if (n >= rest.length) break;
      rest = rest.slice(n);
      c.y -= lineH;
      ensure(c, lineH + 2);
      c.page.drawRectangle({ x: MARGIN - 6, y: c.y - lineH - 2, width: CONTENT_W + 12, height: lineH + 2, color: c.rgb(0.94, 0.95, 0.96) });
      x = MARGIN;
    }
    c.y -= lineH;
  }
  c.y -= 6;
}

function table(c: Ctx, rows: string[]) {
  const cells = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim());
  const isSep = (r: string) => /^\|?[\s:|-]+\|?$/.test(r.trim()) && r.includes('-');
  const body = rows.map(cells);
  if (body.length > 1 && isSep(rows[1])) body.splice(1, 1);
  if (!body.length) return;
  const cols = Math.max(...body.map((r) => r.length));
  const size = 10, lineH = 13, cellPad = 5, minCol = 42;
  const nat: number[] = Array.from({ length: cols }, (_, i) =>
    Math.max(...body.map((r) => (r[i] ? Math.min(260, c.reg.widthOfTextAtSize(r[i], size)) : 0))));
  const total = nat.reduce((a, w) => a + Math.max(w + 2 * cellPad, minCol), 0);
  const colW = nat.map((w) => Math.max(w + 2 * cellPad, minCol) * (CONTENT_W / total));

  const drawRow = (row: string[], header: boolean) => {
    const wrapped = Array.from({ length: cols }, (_, i) => wrapRuns(c, inlineRuns(row[i] || ''), size, colW[i] - 2 * cellPad));
    const rowH = Math.max(...wrapped.map((w) => w.length)) * lineH + 2 * cellPad;
    ensure(c, rowH);
    const top = c.y;
    if (header) c.page.drawRectangle({ x: MARGIN, y: top - rowH, width: CONTENT_W, height: rowH, color: c.rgb(0.93, 0.94, 0.96) });
    let x = MARGIN;
    wrapped.forEach((w, i) => {
      let y = top - cellPad;
      for (const line of w) {
        let lx = x + cellPad;
        for (const seg of line.segs) {
          const font = header ? c.med : seg.font;
          const sz = font === c.mono ? size - 1 : size;
          c.page.drawText(seg.text, { x: lx, y: y - size, size: sz, font, color: header ? accent(c) : ink(c) });
          lx += font.widthOfTextAtSize(seg.text, sz);
        }
        y -= lineH;
      }
      c.page.drawRectangle({ x, y: top - rowH, width: colW[i], height: rowH, borderColor: c.rgb(0.78, 0.8, 0.83), borderWidth: 0.5 });
      x += colW[i];
    });
    c.y -= rowH;
  };
  body.forEach((r, i) => drawRow(r, i === 0));
  c.y -= 8;
}

/** Block renderer — recursive (collapse content re-enters with its own lines). */
function renderBlocks(c: Ctx, lines: string[]) {
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    let m: RegExpMatchArray | null;
    if (/^\s*```/.test(ln)) {
      const cm = ln.trim().match(/^```\s*collapse\b[\s:—-]*(.*)$/i);
      const tl = ln.trim().match(/^```\s*timeline\b/i);
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
      if (tl) {
        c.y -= 2;
        for (const l of buf) {
          const parts = l.split('|').map((x) => x.trim());
          if (!parts[0]) continue;
          drawWrapped(c, [{ text: parts[0], b: true }], 10.5, 14);
          if (parts[1]) drawWrapped(c, inlineRuns(parts[1] + (parts[2] ? ` (${parts[2]})` : '')), 10, 13.5, 10, gray(c));
        }
        c.y -= 6;
      } else if (cm) {
        c.y -= 4;
        if (cm[1].trim()) heading(c, 3, cm[1].trim());
        renderBlocks(c, buf);
        c.y -= 4;
      } else {
        codeBlock(c, buf);
      }
      continue;
    }
    if (/^\s*(?:---|___|\*\*\*)\s*$/.test(ln)) {
      c.y -= 8; ensure(c, 20);
      c.page.drawLine({ start: { x: MARGIN, y: c.y - 6 }, end: { x: MARGIN + CONTENT_W, y: c.y - 6 }, thickness: 0.6, color: c.rgb(0.8, 0.82, 0.85) });
      c.y -= 18;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(ln)) {
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i++; }
      i--;
      table(c, rows);
      continue;
    }
    if ((m = ln.match(/^(#{1,6})\s+(.*)$/))) { heading(c, Math.min(m[1].length, 3), m[2]); continue; }
    if ((m = ln.match(/^\s*[-*]\s+(.*)$/))) { drawWrapped(c, [{ text: '•  ' }, ...inlineRuns(m[1])], 11, 15.5, 6); c.y -= 1; continue; }
    if ((m = ln.match(/^\s*(\d+)[.)]\s+(.*)$/))) { drawWrapped(c, [{ text: `${m[1]}.  ` }, ...inlineRuns(m[2])], 11, 15.5, 6); c.y -= 1; continue; }
    if (ln.trim() === '') { c.y -= 6; continue; }
    // paragraph: join soft-wrapped lines
    const buf = [ln];
    while (i + 1 < lines.length && lines[i + 1].trim() && !/^\s*(```|#{1,6}\s|[-*]\s|\d+[.)]\s|\|)/.test(lines[i + 1])) { i++; buf.push(lines[i]); }
    drawWrapped(c, inlineRuns(buf.join(' ')), 11, 15.5);
  }
}

/** markdown → PDF bytes. Assets default to fetch() but are injectable for tests. */
export async function markdownToPdf(md: string, assets?: PdfAssets): Promise<Uint8Array> {
  const [{ PDFDocument, rgb }, fontkit, a] = await Promise.all([
    import('pdf-lib'), import('@pdf-lib/fontkit'), assets ? Promise.resolve(assets) : loadPdfAssets(),
  ]);
  const doc = await PDFDocument.create();
  doc.registerFontkit((fontkit as any).default ?? fontkit);
  const c: Ctx = {
    doc, page: null as any, y: 0, pages: 0,
    // CFF (OTF) subsetting crashes fontkit on wide charsets — embed e-Ukraine
    // in full (they're ~70KB each, flate-compressed in the PDF). The mono TTF
    // subsets fine and shrinks a lot, so only it uses subset: true.
    reg: await doc.embedFont(a.regular, { subset: false }),
    med: await doc.embedFont(a.medium, { subset: false }),
    head: await doc.embedFont(a.headBold, { subset: false }),
    mono: await doc.embedFont(a.mono, { subset: true }),
    rgb,
  };
  newPage(c);
  renderBlocks(c, md.split('\n'));

  // footer: source + page number on every page
  const pages = doc.getPages();
  pages.forEach((p: any, idx: number) => {
    p.drawText('Polytech AI — НУ «Львівська політехніка»', { x: MARGIN, y: 30, size: 7.5, font: c.reg, color: c.rgb(0.62, 0.65, 0.68) });
    const n = `${idx + 1} / ${pages.length}`;
    p.drawText(n, { x: A4[0] - MARGIN - c.reg.widthOfTextAtSize(n, 7.5), y: 30, size: 7.5, font: c.reg, color: c.rgb(0.62, 0.65, 0.68) });
  });

  return doc.save();
}

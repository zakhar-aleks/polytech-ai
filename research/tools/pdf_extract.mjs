// Extract text from a PDF. Pipeline:
//   1. pdfjs-dist with layout reconstruction (rows by y, cells by x -> markdown tables)
//   2. quality gate (Cyrillic share, mojibake ratio) — LPNU PDFs often use CID
//      fonts without ToUnicode, which pdfjs renders as mojibake
//   3. fallback: the worker's CID-aware extractor (pdftext.ts, glyph names from the
//      embedded TrueType cmap/post) — the same code the prod worker runs
// usage: node pdf_extract.mjs <in.pdf> <out.txt>
import { readFileSync, writeFileSync } from 'node:fs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const WORKER_PDFTEXT = new URL('../../website/cloudflare/worker/src/pdftext.ts', import.meta.url).pathname;

const [inPath, outPath] = process.argv.slice(2);
const data = new Uint8Array(readFileSync(inPath));

function qualityScore(t) {
  if (!t || t.length < 40) return 0;
  let cyr = 0, moji = 0, alnum = 0;
  for (const ch of t) {
    const o = ch.codePointAt(0);
    if (o >= 0x400 && o <= 0x4ff) cyr++;
    else if ((o >= 0x80 && o <= 0x2ff && o !== 0x95 && o !== 0x2022) || (o < 0x20 && o !== 9 && o !== 10 && o !== 13)) moji++;
    else if ((o >= 0x30 && o <= 0x39) || (o >= 0x41 && o <= 0x5a) || (o >= 0x61 && o <= 0x7a)) alnum++;
  }
  const letters = cyr + moji + alnum;
  return letters ? cyr / letters - 2 * (moji / letters) : 0;
}

/** Reconstruct layout: group text items into rows by y, split cells by x-gap,
 *  emit markdown tables when >=2 consecutive rows have >=3 cells. */
function layoutPage(items) {
  const rows = [];
  const sorted = [...items].sort((a, b) => (b.transform[5] - a.transform[5]) || (a.transform[4] - b.transform[4]));
  for (const it of sorted) {
    const y = Math.round(it.transform[5] / 3) * 3;
    let row = rows.find((r) => Math.abs(r.y - y) <= 3);
    if (!row) { row = { y, cells: [] }; rows.push(row); }
    row.cells.push({ x: it.transform[4], s: it.str });
  }
  rows.sort((a, b) => b.y - a.y);
  const out = [];
  let table = null;
  const flushTable = () => {
    if (table && table.length >= 2 && table[0].length >= 3) {
      out.push(table.map((r) => `| ${r.join(' | ')} |`).join('\n'));
    } else if (table) {
      for (const r of table) out.push(r.join(' '));
    }
    table = null;
  };
  for (const row of rows) {
    row.cells.sort((a, b) => a.x - b.x);
    const cells = row.cells.map((c) => c.s.trim()).filter(Boolean);
    if (!cells.length) continue;
    const multi = row.cells.length >= 3 && row.cells.some((c, i) => i > 0 && c.x - row.cells[i - 1].x > 12);
    if (multi) {
      if (!table) table = [];
      table.push(cells);
    } else {
      flushTable();
      out.push(cells.join(' '));
    }
  }
  flushTable();
  return out.join('\n');
}

async function pdfjsExtract() {
  // pdfjs may detach the underlying ArrayBuffer — give it a copy so the
  // pdftext.ts fallback below still sees the bytes
  const doc = await pdfjs.getDocument({ data: data.slice(), useSystemFonts: true }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    pages.push(layoutPage(tc.items));
  }
  return pages.join('\n\n');
}

const pdfjsOut = await pdfjsExtract();
const qJs = qualityScore(pdfjsOut);
let out = pdfjsOut;
let extractor = 'pdfjs-layout';
// run the worker's CID-aware extractor too and keep the better result — LPNU PDFs
// often mix fonts, some CID without ToUnicode (pdfjs renders those as mojibake)
try {
  const { extractPdfText } = await import(WORKER_PDFTEXT);
  const alt = await extractPdfText(data, 300000);
  const qAlt = qualityScore(alt);
  if (alt.length >= 40 && qAlt > qJs + 0.05) { out = alt; extractor = 'pdftext-cid'; }
} catch (e) {
  console.error('pdftext fallback failed:', e.message);
}
out = out.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n');
writeFileSync(outPath, out, 'utf8');
console.log(`${inPath}: ${out.length} chars via ${extractor} (quality ${qualityScore(out).toFixed(2)}) -> ${outPath}`);

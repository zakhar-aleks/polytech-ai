/**
 * Minimal dependency-free .docx export (WordprocessingML in a store-only ZIP).
 *
 * Converts assistant answer markdown to a genuine .docx that Word, LibreOffice
 * and Google Docs open natively: headings, paragraphs, bold/italic runs, inline
 * code, fenced code blocks (monospace), tables, collapse blocks (```collapse
 * becomes a heading + its content). Math keeps its TeX as plain text — better
 * than losing it. No ZIP compression needed: Word accepts stored entries, so
 * no CompressionStream/polyfill/dependency — just CRC32 + zip structure.
 */

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Store-only ZIP (no compression) — valid per APPNOTE, accepted by Word. */
function makeZip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  const u16 = (v: number) => [v & 0xff, (v >>> 8) & 0xff];
  const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  for (const f of files) {
    const nameB = enc.encode(f.name);
    const crc = crc32(f.data);
    const lh = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...u16(20), ...u16(0), ...u16(0), ...u32(0), ...u32(crc), ...u32(f.data.length), ...u32(f.data.length), ...u16(nameB.length), ...u16(0)]);
    locals.push(lh, nameB, f.data);
    const ch = new Uint8Array([0x50, 0x4b, 0x01, 0x02, ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(crc), ...u32(f.data.length), ...u32(f.data.length), ...u16(nameB.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)]);
    centrals.push(ch, nameB);
    offset += lh.length + nameB.length + f.data.length;
  }
  const eoc = new Uint8Array([0x50, 0x4b, 0x05, 0x06, ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(centrals.reduce((n, c) => n + c.length, 0)), ...u32(offset), ...u16(0)]);
  const parts = [...locals, ...centrals, eoc];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}

// ---------- OOXML ----------
const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** One paragraph with optional style. runs = pre-split runs. */
type Run = { text: string; b?: boolean; i?: boolean; code?: boolean };
const para = (runs: Run[], style = '') =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${runs.map((r) =>
    `<w:r>${r.code ? '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>' : ''}${r.b || r.i ? `<w:rPr>${r.b ? '<w:b/>' : ''}${r.i ? '<w:i/>' : ''}</w:rPr>` : ''}<w:t xml:space="preserve">${xmlEsc(r.text)}</w:t></w:r>`,
  ).join('')}</w:p>`;

/** Split an already-XML-escaped-free line into bold/italic/code runs. */
function inlineRuns(s: string): Run[] {
  const runs: Run[] = [];
  // tokenize: **bold**, *italic*, `code` (same precedence order as render.ts)
  const re = /(\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`\n]+)`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) runs.push({ text: s.slice(last, m.index) });
    if (m[2] !== undefined) runs.push({ text: m[2], b: true });
    else if (m[3] !== undefined) runs.push({ text: m[3], i: true });
    else if (m[4] !== undefined) runs.push({ text: m[4], code: true });
    last = m.index + m[0].length;
  }
  if (last < s.length) runs.push({ text: s.slice(last) });
  return runs.length ? runs : [{ text: s }];
}

/** Markdown table (| rows |) → w:tbl with borders; first row is the header. */
function tableXml(rows: string[]): string {
  const cells = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const isSep = (r: string) => /^\|?[\s:|-]+\|?$/.test(r.trim()) && r.includes('-');
  const tr = (c: string[], header = false) =>
    `<w:tr>${c.map((t) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>${header ? '<w:shd w:val="clear" w:fill="EEEEEE"/>' : ''}</w:tcPr>${para(inlineRuns(t))}</w:tc>`).join('')}</w:tr>`;
  const body = rows.map(parse_).filter((c) => !(c.length === 1 && c[0] === ''));
  function parse_(r: string) { return cells(r); }
  if (body.length > 1 && isSep(rows[1])) body.splice(1, 1);
  return `<w:tbl><w:tblPr><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((e) => `<w:${e} w:val="single" w:sz="4" w:color="999999"/>`).join('')}</w:tblBorders></w:tblPr>${body.map((c, i) => tr(c, i === 0)).join('')}</w:tbl>`;
}

/** Full markdown → document.xml body. Mirrors render.ts block grammar. */
function markdownToDocumentXml(md: string): string {
  const lines = md.split('\n');
  const out: string[] = [];
  let paraBuf: string[] = [];
  const flush = () => { if (paraBuf.length) { out.push(para(inlineRuns(paraBuf.join(' ')))); paraBuf = []; } };
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    let m: RegExpMatchArray | null;
    if (/^\s*```/.test(ln)) {
      flush();
      const cm = ln.trim().match(/^```\s*collapse\b[\s:—-]*(.*)$/i);
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
      const tm = ln.trim().match(/^```\s*timeline\b/i);
      if (tm) {
        // timeline card → one bold-date paragraph per row
        for (const l of buf) {
          const c = l.split('|').map((x) => x.trim());
          if (!c.length || !c[0]) continue;
          out.push(para([{ text: c[0], b: true }, { text: ` — ${c[1] || ''}${c[2] ? ` (${c[2]})` : ''}` }]));
        }
        continue;
      }
      if (cm) {
        if (cm[1].trim()) out.push(para([{ text: cm[1].trim(), b: true }]));
        out.push(markdownToDocumentXml(buf.join('\n'))); // recursive: collapse content is plain blocks
        continue;
      }
      // code block: monospace, shaded
      for (const b of buf) out.push(`<w:p><w:pPr><w:shd w:val="clear" w:fill="F4F4F4"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr><w:t xml:space="preserve">${xmlEsc(b)}</w:t></w:r></w:p>`);
      continue;
    }
    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(ln)) { flush(); continue; }
    if (/^\s*\|.*\|\s*$/.test(ln)) {
      flush();
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i++; }
      i--;
      out.push(tableXml(rows));
      continue;
    }
    if ((m = ln.match(/^(#{1,6})\s+(.*)$/))) {
      flush();
      const lvl = Math.min(m[1].length, 3); // Word: Heading1-3
      out.push(para(inlineRuns(m[2]), `Heading${lvl}`));
      continue;
    }
    if ((m = ln.match(/^\s*[-*]\s+(.*)$/))) { flush(); out.push(para(inlineRuns(`• ${m[1]}`))); continue; }
    if ((m = ln.match(/^\s*(\d+)[.)]\s+(.*)$/))) { flush(); out.push(para(inlineRuns(`${m[1]}. ${m[2]}`))); continue; }
    if (ln.trim() === '') { flush(); continue; }
    paraBuf.push(ln);
  }
  flush();
  return out.join('');
}

/** markdown → .docx bytes. */
export function markdownToDocx(md: string): Uint8Array {
  const enc = new TextEncoder();
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${markdownToDocumentXml(md)}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body></w:document>`;
  return makeZip([
    { name: '[Content_Types].xml', data: enc.encode(contentTypes) },
    { name: '_rels/.rels', data: enc.encode(rels) },
    { name: 'word/document.xml', data: enc.encode(document) },
  ]);
}

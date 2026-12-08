/**
 * Deterministic parser for LPNU "графік навчального процесу" PDFs.
 *
 * Input: plain text from extractPdfText() (pdftext.ts — the CID-aware extractor;
 * pdfjs output is mojibake on these PDFs). Output: structured week ranges.
 * No LLM involved: the model never has to count table columns.
 *
 * Layout of the PDF text: a header row of 52 week-start dates (dd.mm.yy),
 * then one row per ОПП: <code> <abbr> <course> <52 markers>, where markers are
 *   • (U+0095 from pdftext) = навчання,  СК = семестровий контроль (сесія),
 *   = канікули, Х практика, // атестація, О/І/ІЗ індивідуальні заняття.
 * Pages repeat the header; a date that goes backwards starts a new page header.
 */

export interface GrafikRange {
  kind: string;      // 'СК' | '=' | 'Х' | '//' | ...
  label: string;     // Ukrainian label
  fromISO: string;   // YYYY-MM-DD (week start, Monday)
  toISO: string;     // inclusive end = next week start − 1 day
  fromUA: string;    // "11 січня 2027"
  toUA: string;
  rows: number;      // how many ОПП rows have exactly this range
}

export interface GrafikSummary {
  url: string;
  title: string;
  courses: string[];
  ranges: GrafikRange[];
}

const MARKER_LABEL: Record<string, string> = {
  '•': 'навчання (семестр)',
  'СК': 'семестровий контроль (екзаменаційна сесія)',
  '=': 'канікули',
  'Х': 'практика',
  '//': 'атестація',
  'ІЗ': 'індивідуальні заняття',
  'І': 'індивідуальні заняття',
  'О': 'індивідуальні заняття',
};
// bullets extract as U+0095 from pdftext.ts, U+2022 from other extractors
const MARKER_TOKENS = new Set(['\u0095', '\u2022', '=', 'СК', 'Х', '//', 'О', 'І', 'ІЗ', 'К']);
const BULLETS = new Set(['\u0095', '\u2022']);
const CODE_RE = /^\d\.[A-Z]\d+\.\d+\.\d+$/;      // 6.G18.00.08
const ABBR_RE = /^[А-ЯA-ZІЇЄҐ]{2,4}$/;          // ІГ, ГД, ЦЗ …
const DATE_RE = /^(\d{2})\.(\d{2})\.(\d{2})$/;

const MON_UA = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня', 'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];

const toDate = (dd: string, mm: string, yy: string) => new Date(Date.UTC(2000 + +yy, +mm - 1, +dd));
const iso = (d: Date) => d.toISOString().slice(0, 10);
const fmtUA = (d: Date) => `${d.getUTCDate()} ${MON_UA[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);

/** Human-readable level/form from the PDF filename (page anchor titles are not
 *  available — fetchPage extracts text, and hrefs alone carry no title). */
export function titleFromUrl(url: string): string {
  const f = url.toLowerCase();
  if (f.includes('aspi')) return 'Аспіранти';
  if (f.includes('magzao') || f.includes('magoz')) return 'Магістри заочна';
  if (f.includes('mag')) return 'Магістри денна';
  if (f.includes('baczao') || f.includes('baczaorozsh')) return 'Бакалаври заочна';
  if (f.includes('bac')) return 'Бакалаври денна';
  return 'Графік навчального процесу';
}

export function parseGrafik(text: string, url = ''): GrafikSummary | null {
  const toks = text.split(/\s+/);
  let dates: Date[] = [];
  const rows: { course: string; markers: string[] }[] = [];

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const dm = DATE_RE.exec(t);
    if (dm) {
      const d = toDate(dm[1], dm[2], dm[3]);
      // headers repeat per page; dates are monotonic within a page
      if (dates.length && d.getTime() <= dates[dates.length - 1].getTime()) dates = [];
      dates.push(d);
      continue;
    }
    if (CODE_RE.test(t) && ABBR_RE.test(toks[i + 1] || '') && /^\d$/.test(toks[i + 2] || '') && dates.length >= 40) {
      const markers: string[] = [];
      let j = i + 3;
      while (j < toks.length && markers.length < dates.length && MARKER_TOKENS.has(toks[j])) {
        markers.push(toks[j]);
        j++;
      }
      // trust a row only when marker count matches the header column count exactly
      if (markers.length === dates.length) {
        rows.push({ course: toks[i + 2], markers });
        i = j - 1;
      }
    }
  }
  if (!rows.length) return null;

  const agg = new Map<string, GrafikRange>();
  for (const r of rows) {
    let k = 0;
    while (k < r.markers.length) {
      const raw = r.markers[k];
      const m = BULLETS.has(raw) ? '•' : raw; // normalize bullet codepoints
      let e = k;
      while (e + 1 < r.markers.length && (BULLETS.has(r.markers[e + 1]) ? '•' : r.markers[e + 1]) === m) e++;
      const from = dates[k];
      const to = e + 1 < dates.length ? addDays(dates[e + 1], -1) : addDays(dates[e], 6);
      const key = `${m}|${iso(from)}|${iso(to)}`;
      const hit = agg.get(key);
      if (hit) hit.rows++;
      else agg.set(key, { kind: m, label: MARKER_LABEL[m] || `маркер ${m}`, fromISO: iso(from), toISO: iso(to), fromUA: fmtUA(from), toUA: fmtUA(to), rows: 1 });
      k = e + 1;
    }
  }
  const ranges = [...agg.values()].sort((a, b) => a.fromISO.localeCompare(b.fromISO));
  return { url, title: titleFromUrl(url), courses: [...new Set(rows.map((r) => r.course))].sort(), ranges };
}

/** Render the tiny structured block that replaces ~20k chars of raw table text
 *  in the LLM context. Only ranges shared by a meaningful share of rows are
 *  shown as the main line; rare per-ОПП deviations are listed separately. */
export function formatGrafik(s: GrafikSummary): string {
  const totalRows = Math.max(...s.ranges.map((r) => r.rows), 1);
  const lines: string[] = [`${s.title} (${s.url.split('/').pop()}): курси ${s.courses.join(', ')}.`];
  const byKind = new Map<string, GrafikRange[]>();
  for (const r of s.ranges) {
    if (r.kind === 'К') continue;
    if (!byKind.has(r.kind)) byKind.set(r.kind, []);
    byKind.get(r.kind)!.push(r);
  }
  for (const [kind, rs] of byKind) {
    const main = rs.filter((r) => r.rows >= Math.max(2, totalRows / 2)).sort((a, b) => b.rows - a.rows || a.fromISO.localeCompare(b.fromISO));
    const rare = rs.filter((r) => !main.includes(r));
    for (const r of main) lines.push(`- ${r.label}: з ${r.fromUA} по ${r.toUA} (основний діапазон, ${r.rows} ОПП).`);
    for (const r of rare.slice(0, 6)) lines.push(`- ${r.label}: з ${r.fromUA} по ${r.toUA} (окремі ОПП, ${r.rows} рядків).`);
  }
  return lines.join('\n');
}

/** Compact hybrid retrieval (sha256-hashed sparse embeddings + BM25) — same
 *  hashing as the Python/TS RAG so the same polytech-index.json works here. */
import { createHash } from 'node:crypto';

const WORD_RE = /[A-Za-zÀ-ÿА-Яа-яІіЇїЄєҐґ0-9]+(?:['’ʼ][A-Za-zÀ-ÿА-Яа-яІіЇїЄєҐґ]+)?/g;
const SUFFIXES = ['мент','ами','ями','ого','ього','ому','ьому','ах','ях','ам','ям','ас','яс','ом','ем','ою','єю','ий','ій','ти','ть','ся','сь','а','я','е','є','и','і','о','у','ю','но'];

function tokenize(t: string): string[] { return t.normalize('NFC').toLowerCase().match(WORD_RE) || []; }
function stem(w: string): string {
  if (w.length < 6) return w;
  for (const s of SUFFIXES) if (w.endsWith(s) && w.length - s.length >= 4) return w.slice(0, w.length - s.length);
  return w;
}
function terms(t: string): string[] { return tokenize(t).map(stem); }
function bigrams(t: string[]): string[] { const o: string[] = []; for (let i = 0; i < t.length - 1; i++) o.push(`${t[i]}_${t[i+1]}`); return o; }
function hashFeat(term: string): number {
  const d = createHash('sha256').update(term, 'utf8').digest();
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(d[i]);
  return Number(v % BigInt(1 << 15));
}
export function detectLang(t: string): string {
  let cyr = 0, lat = 0;
  for (const ch of t) { if (ch >= 'Ѐ' && ch <= 'ӿ') cyr++; else if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) lat++; }
  return cyr > lat ? 'uk' : 'en';
}

export interface Hit { doc_id: string; title: string; heading: string; score: number; text: string; sources: string[] }

export function search(index: any, query: string, k = 6): Hit[] {
  const chunks: any[] = index.chunks || [];
  const vectors: Record<string, Record<string, number>> = index.vectors || {};
  const df: Record<string, number> = index.df || {};
  const n = index.n_docs || chunks.length || 1;
  const avgdl = index.avgdl || 1;
  const qlang = detectLang(query);
  const qT = terms(query);
  const qFeats = qT.concat(bigrams(qT));

  // query sparse vector
  const qv = new Map<number, number>();
  for (const f of qFeats) {
    const h = hashFeat(f);
    const idf = f in df ? Math.log((1 + n) / (1 + df[f])) + 1 : Math.log(1 + n);
    qv.set(h, (qv.get(h) || 0) + idf);
  }
  let norm = 0; for (const v of qv.values()) norm += v * v; norm = Math.sqrt(norm) || 1;
  for (const [h, v] of qv) qv.set(h, v / norm);

  const scored: Array<{ score: number; ch: any; matched: number }> = [];
  let maxBm = 1;
  const bms = new Map<string, number>();
  const matchedMap = new Map<string, number>();
  for (const ch of chunks) {
    const tf = new Map<string, number>();
    for (const t of terms(ch.text)) tf.set(t, (tf.get(t) || 0) + 1);
    const dl = [...tf.values()].reduce((a, b) => a + b, 0);
    let s = 0;
    let matched = 0;
    for (const t of new Set(qT)) {
      const idf = Math.log((1 + n) / (1 + (df[t] || 0))) + 1;
      const f = tf.get(t) || 0;
      s += idf * (f * 2.5) / (f + 1.5 * (1 - 0.75 + 0.75 * (dl / avgdl)));
      if (f > 0) matched++;
    }
    bms.set(ch.chunk_id, s);
    matchedMap.set(ch.chunk_id, matched);
    if (s > maxBm) maxBm = s;
  }
  for (const ch of chunks) {
    const vec = vectors[ch.chunk_id] || {};
    let dense = 0;
    for (const [h, v] of qv) { const w = vec[String(h)]; if (w) dense += v * w; }
    dense = Math.max(dense, 0);
    let score = 0.55 * dense + 0.45 * ((bms.get(ch.chunk_id) || 0) / maxBm);
    if ((ch.lang || 'uk') === qlang) score += 0.08;
    // Recency boost (checklist: «ранжування по подібності і датах»): a fresh
    // chunk wins ties; similarity still dominates (boost ≤ 0.06 < 0.08 lang
    // bonus). Undated chunks keep their base score — university rules don't
    // expire, so age must never *punish* them.
    const upd = typeof ch.updated === 'string' ? ch.updated : '';
    const ts = upd ? Date.parse(upd) : NaN;
    if (!Number.isNaN(ts)) {
      const ageDays = (Date.now() - ts) / 86_400_000;
      if (ageDays <= 30) score += 0.06;
      else if (ageDays <= 90) score += 0.04;
      else if (ageDays <= 365) score += 0.02;
    }
    if (score >= 0.02) scored.push({ score, ch, matched: matchedMap.get(ch.chunk_id) || 0 });
  }
  scored.sort((a, b) => b.score - a.score);

  // Relevance gate: drop hash-collision junk. Keep a hit if it is well above the
  // noise floor AND actually contains a query term — or is a very strong match.
  const top = scored.length ? scored[0].score : 0;
  const threshold = Math.max(0.12, 0.45 * top);
  const relevant = scored.filter((s) => s.score >= threshold && (s.matched > 0 || s.score >= 0.55 * top));

  const out: Hit[] = [];
  const perDoc = new Map<string, number>();
  const picked: Set<string>[] = [];
  for (const s of relevant) {
    if (out.length >= k) break;
    if ((perDoc.get(s.ch.doc_id) || 0) >= 2) continue;
    const toks = new Set(terms(s.ch.text));
    let dup = false;
    for (const p of picked) { let inter = 0; for (const x of toks) if (p.has(x)) inter++; if (inter / (toks.size + p.size - inter) > 0.85) { dup = true; break; } }
    if (dup) continue;
    out.push({ doc_id: s.ch.doc_id, title: s.ch.title, heading: s.ch.heading, score: Math.round(s.score * 1e4) / 1e4, text: s.ch.text, sources: s.ch.sources || [] });
    perDoc.set(s.ch.doc_id, (perDoc.get(s.ch.doc_id) || 0) + 1);
    picked.push(toks);
  }
  return out;
}

export function buildContext(hits: Hit[]): string {
  if (!hits.length) return '(База знань не дала релевантних фрагментів.)';
  return hits.map((h, i) => `<fragment ${i + 1} doc=${h.doc_id} score=${h.score}>${h.sources?.[0] ? `  Джерело: ${h.sources[0]}` : ''}\n${h.text}\n</fragment>`).join('\n\n');
}

/** Safe markdown rendering for assistant answers (used both server-side for the
 *  plaintext bubble and client-side after decrypting the E2E ciphertext).
 *  Escape HTML first, then block structure (### headers, - / 1. lists, --- hr,
 *  paragraphs) and inline (**bold**, *italic*, `code`, links). */

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export const escHtml = esc;

function mdInline(s: string): string {
  // markdown links [text](url) first, so the bare-URL autolink below never
  // touches a URL that is already inside an href attribute
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer nofollow">${t}</a>`);
  s = s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
  // autolink bare URLs only in text runs (not inside tags)
  return s
    .split(/(<[^>]+>)/g)
    .map((part) =>
      part.startsWith('<')
        ? part
        : part.replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer nofollow">${u}</a>`),
    )
    .join('');
}

function renderTable(rows: string[]): string {
  const parse = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const isSep = (r: string) => /^\|?[\s:|-]+\|?$/.test(r.trim()) && r.includes('-');
  const body = rows.map(parse).filter((cells) => !(cells.length === 1 && cells[0] === ''));
  if (!body.length) return '';
  let head: string[] | null = null;
  let start = 0;
  if (body.length > 1 && isSep(rows[1])) { head = body[0]; start = 2; }
  const td = (tag: string, cells: string[]) => `<${tag}>` + cells.map((c) => `<${tag === 'th' ? 'th' : 'td'}>${mdInline(c)}</${tag === 'th' ? 'th' : 'td'}>`).join('') + `</${tag}>`;
  let html = '<div class="table-wrap"><table>';
  if (head) html += '<thead><tr>' + head.map((c) => `<th>${mdInline(c)}</th>`).join('') + '</tr></thead>';
  html += '<tbody>';
  for (let i = start; i < body.length; i++) html += '<tr>' + body[i].map((c) => `<td>${mdInline(c)}</td>`).join('') + '</tr>';
  return html + '</tbody></table></div>';
}

/** Markdown block parsing over ALREADY-escaped HTML (math spans must be rendered before this). */
export function renderBlocks(escapedHtml: string): string {
  const lines = escapedHtml.split('\n');
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: Array<{ n?: number; text: string }> } | null = null;
  const flushPara = () => {
    if (para.length) { out.push('<p>' + para.map(mdInline).join('<br/>') + '</p>'); para = []; }
  };
  const flushList = () => {
    if (list) {
      // value="N" preserves the model's own numbering — when a numbered list is
      // interrupted by a continuation paragraph, the next <ol> resumes at the
      // written number instead of restarting the visual count at 1
      out.push(
        `<${list.tag}>` +
        list.items.map((i) => (list!.tag === 'ol' && i.n ? `<li value="${i.n}">${mdInline(i.text)}</li>` : `<li>${mdInline(i.text)}</li>`)).join('') +
        `</${list.tag}>`,
      );
      list = null;
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    let m: RegExpMatchArray | null;
    // fenced code block ```lang ... ``` (input is already escaped, so buf is safe)
    if (/^\s*```/.test(ln)) {
      flushPara(); flushList();
      // ```collapse Заголовок ... ``` → collapsible <details> for long secondary
      // content (literature lists, extended examples). Content is recursively
      // block-rendered; nested fences are not supported (the scan stops at the
      // first closing fence line), which the prompt discourages anyway.
      const cm = ln.trim().match(/^```\s*collapse\b[\s:—-]*(.*)$/i);
      // ```timeline — key dates of a schedule answer, one per line:
      // "період | назва | кому/примітка" → compact date card
      const tm = ln.trim().match(/^```\s*timeline\b/i);
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
      if (tm) {
        const items = buf
          .map((l) => l.split('|').map((c) => c.trim()))
          .filter((c) => c.length && c[0]);
        out.push(
          `<div class="timeline">` +
          items.map((c) => (
            `<div class="tl-item"><span class="tl-date">${mdInline(c[0])}</span>` +
            `<span class="tl-title">${mdInline(c[1] || '')}</span>` +
            (c[2] ? `<span class="tl-note">${mdInline(c[2])}</span>` : '') +
            `</div>`
          )).join('') +
          `</div>`,
        );
      } else if (cm) {
        const title = mdInline(cm[1].trim()) || 'Додатково';
        out.push(`<details class="collapse"><summary>${title}</summary><div class="collapse-body">${renderBlocks(buf.join('\n'))}</div></details>`);
      } else {
        const lang = esc(ln.trim().slice(3).trim().replace(/[^a-zA-Z0-9+-]/g, ''));
        out.push(`<pre class="code-block"><code${lang ? ` class="lang-${lang}"` : ''}>${buf.join('\n')}</code></pre>`);
      }
      continue;
    }
    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(ln)) { flushPara(); flushList(); out.push('<hr/>'); continue; }
    if (/^\s*\|.*\|\s*$/.test(ln)) {
      flushPara(); flushList();
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i++; }
      i--;
      const tbl = renderTable(rows);
      if (tbl) out.push(tbl);
      continue;
    }
    if ((m = ln.match(/^(#{1,6})\s+(.*)$/))) {
      flushPara(); flushList();
      const lvl = Math.min(m[1].length + 2, 6);
      out.push(`<h${lvl}>${mdInline(m[2])}</h${lvl}>`);
      continue;
    }
    if ((m = ln.match(/^\s*[-*]\s+(.*)$/))) {
      flushPara();
      if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; }
      list.items.push({ text: m[1] });
      continue;
    }
    if ((m = ln.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
      flushPara();
      if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; }
      list.items.push({ n: parseInt(m[1], 10), text: m[2] });
      continue;
    }
    flushList();
    if (ln.trim() === '') { flushPara(); continue; }
    para.push(ln);
  }
  flushPara();
  flushList();
  return out.join('\n');
}

/** Back-compat name used by the API route. */
export const renderAnswer = renderSafe;

/** Escape + block-parse (no math). Kept for callers that handle math separately. */
export function renderSafe(s: string): string {
  return renderBlocks(esc(s));
}

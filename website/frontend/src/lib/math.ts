import { esc, renderBlocks } from './render';

/** Mask fenced code blocks and inline code spans so the KaTeX $...$ pass never
 *  touches them (C++ `$cout << x$` inside a ``` fence was parsed as inline math,
 *  which broke code rendering). */
function maskCodeSpans(s: string): { masked: string; store: string[] } {
  const store: string[] = [];
  const push = (m: string) => { store.push(m); return `\u0001${store.length - 1}\u0002`; };
  const masked = s.replace(/```[\s\S]*?(?:```|$)/g, push).replace(/`[^`\n]*`/g, push);
  return { masked, store };
}
const unmaskCodeSpans = (s: string, store: string[]) => s.replace(/\u0001(\d+)\u0002/g, (_m, i) => store[+i]);

/** Normalize math delimiters on the RAW answer: models sometimes emit bare LaTeX
 *  (no $ signs) or \(...\) / \[...\]. Wrap such lines so KaTeX can find them. */
export function wrapBareLatex(s: string): string {
  let inBlock = false;
  let inCode = false;
  return s
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, t) => `$${t}$`)
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, t) => `$$${t}$$`)
    .split('\n')
    .map((ln) => {
      // never touch fenced code blocks or lines containing inline code
      if (inCode) { if (/^\s*```/.test(ln)) inCode = false; return ln; }
      if (/^\s*```/.test(ln)) { inCode = true; return ln; }
      if (ln.includes('`')) return ln;
      // do not touch lines inside a $$...$$ display block — wrapping them in $...$ corrupts the TeX
      if (inBlock) { if (/\$\$/.test(ln)) inBlock = false; return ln; }
      if (/^\s*\$\$/.test(ln)) { inBlock = true; return ln; }
      if (ln.includes('$') || !/\\[a-zA-Z]+/.test(ln)) return ln;
      // wrap the whole line (keeping any list/heading marker outside the math)
      const m = ln.match(/^(\s*(?:[-*+]|\d+[.)]|#{1,6})\s+)?(.*)$/);
      return `${m?.[1] || ''}$${(m?.[2] || ln).trim()}$`;
    })
    .join('\n');
}

/** Render LaTeX math ($...$ inline, $$...$$ display) in already-safe HTML using KaTeX.
 *  KaTeX is dynamically imported so the ~270KB lib loads only when math is present. */
export async function renderMathInHtml(html: string): Promise<string> {
  if (!/\$\$?[^$]+\$\$?/.test(html)) return html;
  // never mathify inside rendered code blocks/spans
  const codeStore: string[] = [];
  const mask = (m: string) => { codeStore.push(m); return `\u0001${codeStore.length - 1}\u0002`; };
  const maskedHtml = html.replace(/<pre[\s\S]*?<\/pre>/gi, mask).replace(/<code[\s\S]*?<\/code>/gi, mask);
  if (!/\$\$?[^$]+\$\$?/.test(maskedHtml)) return html;
  const katex = await import('katex');
  // mhchem adds \ce (chemical equations) — ~5KB, loads only with math
  await import('katex/contrib/mhchem');
  // multi-line math inside a paragraph arrives with <br/> tags — strip all tags
  // inside the math capture, otherwise KaTeX throws on '<' and leaks its error text
  // strip tags AND decode the entities esc() produced (&amp; &lt; &gt; &#x27; …) —
  // otherwise matrix "&" arrives as "&amp;" and KaTeX errors on it
  const clean = (t: string) =>
    t.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')
     .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
     .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'");
  const render = (tex: string, displayMode: boolean) => {
    try {
      // throwOnError: true → real failures throw and land in the <code> fallback,
      // so KaTeX error text can never leak into the page (throwOnError:false renders it in red)
      return katex.renderToString(clean(tex), { displayMode, throwOnError: true, strict: 'ignore' });
    } catch {
      return `<code>$${tex}$</code>`;
    }
  };
  // display math first, then inline; skip escaped \$ ; restore code blocks after
  return maskedHtml
    .replace(/\\\$/g, '\u0000')
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex) => `<span class="math-display">${render(tex, true)}</span>`)
    .replace(/\$([^$]+?)\$/g, (_m, tex) => `<span class="math-inline">${render(tex, false)}</span>`)
    .replace(/\u0000/g, '$')
    .replace(/\u0001(\d+)\u0002/g, (_m, i2) => codeStore[+i2]);
}

/** Full answer pipeline: escape → KaTeX math on the escaped TEXT (before markdown block
 *  parsing, so multi-line $$...$$ never meets <br/>) → markdown blocks.
 *  Newlines inside math captures are collapsed to spaces so block parsing stays line-safe. */
export async function renderAnswerMath(raw: string): Promise<string> {
  const e = esc(raw);
  // code spans must survive the KaTeX pass untouched (mask → render math → unmask)
  const { masked, store } = maskCodeSpans(e);
  if (!/\$\$?[^$]+\$\$?/.test(masked) && !/\\[a-zA-Z]+/.test(masked)) return renderBlocks(unmaskCodeSpans(masked, store));
  const katex = await import('katex');
  // mhchem adds \ce (chemical equations) — ~5KB, loads only with math
  await import('katex/contrib/mhchem');
  const decode = (t: string) =>
    t.replace(/\n/g, ' ')
     .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
     .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'");
  const render = (tex: string, displayMode: boolean) => {
    try {
      // throwOnError: true → failures land in the <code> fallback, never leak as red error text
      return katex.renderToString(decode(tex), { displayMode, throwOnError: true, strict: 'ignore' });
    } catch {
      return `<code>$${tex.replace(/\n/g, ' ')}$</code>`;
    }
  };
  const withMath = masked
    .replace(/\\\$/g, '\u0000')
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, t) => `<span class="math-display">${render(t, true)}</span>`)
    .replace(/\$([^$\n]+)\$/g, (_m, t) => `<span class="math-inline">${render(t, false)}</span>`)
    .replace(/\u0000/g, '$');
  return renderBlocks(unmaskCodeSpans(withMath, store));
}

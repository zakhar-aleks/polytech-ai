import { esc, renderBlocks } from './render';

/** Normalize math delimiters on the RAW answer: models sometimes emit bare LaTeX
 *  (no $ signs) or \(...\) / \[...\]. Wrap such lines so KaTeX can find them. */
export function wrapBareLatex(s: string): string {
  let inBlock = false;
  return s
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, t) => `$${t}$`)
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, t) => `$$${t}$$`)
    .split('\n')
    .map((ln) => {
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
  const katex = await import('katex');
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
  // display math first, then inline; skip escaped \$
  return html
    .replace(/\\\$/g, '\u0000')
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex) => `<span class="math-display">${render(tex, true)}</span>`)
    .replace(/\$([^$]+?)\$/g, (_m, tex) => `<span class="math-inline">${render(tex, false)}</span>`)
    .replace(/\u0000/g, '$');
}

/** Full answer pipeline: escape → KaTeX math on the escaped TEXT (before markdown block
 *  parsing, so multi-line $$...$$ never meets <br/>) → markdown blocks.
 *  Newlines inside math captures are collapsed to spaces so block parsing stays line-safe. */
export async function renderAnswerMath(raw: string): Promise<string> {
  const e = esc(raw);
  if (!/\$\$?[^$]+\$\$?/.test(e) && !/\\[a-zA-Z]+/.test(e)) return renderBlocks(e);
  const katex = await import('katex');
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
  const withMath = e
    .replace(/\\\$/g, '\u0000')
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, t) => `<span class="math-display">${render(t, true)}</span>`)
    .replace(/\$([^$\n]+)\$/g, (_m, t) => `<span class="math-inline">${render(t, false)}</span>`)
    .replace(/\u0000/g, '$');
  return renderBlocks(withMath);
}

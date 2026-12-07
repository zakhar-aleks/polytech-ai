/** Normalize math delimiters on the RAW answer: models sometimes emit bare LaTeX
 *  (no $ signs) or \(...\) / \[...\]. Wrap such lines so KaTeX can find them. */
export function wrapBareLatex(s: string): string {
  return s
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, t) => `$${t}$`)
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, t) => `$$${t}$$`)
    .split('\n')
    .map((ln) => {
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
  // display math first, then inline; skip escaped \$
  return html
    .replace(/\\\$/g, '\u0000')
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex) => `<span class="math-display">${katex.renderToString(tex, { displayMode: true, throwOnError: false })}</span>`)
    .replace(/\$([^$\n]+?)\$/g, (_m, tex) => `<span class="math-inline">${katex.renderToString(tex, { displayMode: false, throwOnError: false })}</span>`)
    .replace(/\u0000/g, '$');
}

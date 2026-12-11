/**
 * Code-block enhancer for chat answers.
 *
 * renderBlocks emits `<pre class="code-block"><code class="lang-X">…</code></pre>`
 * (fenced code from the model). This pass, run after the answer HTML is inserted:
 *   1. adds a small header — language label + «Копіювати» button (clipboard);
 *   2. syntax-highlights the code with highlight.js, lazy-loaded once per page
 *      (core + a curated set of languages only), theme: Atom One Dark (see CSS).
 *
 * Nothing leaves the page: the code is already decrypted client-side plaintext;
 * the copy uses the browser clipboard API only.
 */

let hlPromise: Promise<any> | null = null;

async function loadHighlighter(): Promise<any> {
  if (!hlPromise) {
    hlPromise = (async () => {
      const hljs: any = (await import('highlight.js/lib/core')).default;
      const langs: Array<[string, any]> = [
        ['cpp', (await import('highlight.js/lib/languages/cpp')).default],
        ['python', (await import('highlight.js/lib/languages/python')).default],
        ['javascript', (await import('highlight.js/lib/languages/javascript')).default],
        ['typescript', (await import('highlight.js/lib/languages/typescript')).default],
        ['java', (await import('highlight.js/lib/languages/java')).default],
        ['csharp', (await import('highlight.js/lib/languages/csharp')).default],
        ['bash', (await import('highlight.js/lib/languages/bash')).default],
        ['json', (await import('highlight.js/lib/languages/json')).default],
        ['sql', (await import('highlight.js/lib/languages/sql')).default],
        ['css', (await import('highlight.js/lib/languages/css')).default],
        ['xml', (await import('highlight.js/lib/languages/xml')).default],
        ['go', (await import('highlight.js/lib/languages/go')).default],
        ['rust', (await import('highlight.js/lib/languages/rust')).default],
      ];
      for (const [name, def] of langs) hljs.registerLanguage(name, def);
      return hljs;
    })().catch((e) => {
      hlPromise = null; // allow a retry on the next answer
      throw e;
    });
  }
  return hlPromise;
}

const LANG_LABELS: Record<string, string> = {
  cpp: 'C++', python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript',
  java: 'Java', csharp: 'C#', bash: 'Bash', json: 'JSON', sql: 'SQL',
  css: 'CSS', xml: 'HTML', go: 'Go', rust: 'Rust',
};

export async function enhanceCodeBlocks(root: HTMLElement | ParentNode): Promise<void> {
  const pres = root.querySelectorAll<HTMLPreElement>('pre.code-block:not([data-enhanced])');
  if (!pres.length) return;

  let hljs: any = null;
  try { hljs = await loadHighlighter(); } catch { /* plain code block is still fine */ }

  for (const pre of Array.from(pres)) {
    pre.dataset.enhanced = '1';
    const code = pre.querySelector('code');
    if (code && code.classList.contains('lang-mermaid')) continue; // mermaid.ts renders those
    const lang = code?.className?.match(/lang-([\w#+-]+)/)?.[1] || '';

    // header: language label + copy button
    const bar = document.createElement('div');
    bar.className = 'code-bar';
    const label = document.createElement('span');
    label.className = 'code-lang';
    label.textContent = LANG_LABELS[lang.toLowerCase()] || (lang ? lang.toUpperCase() : 'Код');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn';
    btn.textContent = 'Копіювати';
    btn.setAttribute('aria-label', 'Копіювати код у буфер обміну');
    btn.addEventListener('click', () => {
      const text = code?.textContent ?? '';
      const done = () => {
        btn.textContent = 'Скопійовано ✓';
        btn.classList.add('copied');
        setTimeout(() => { btn.textContent = 'Копіювати'; btn.classList.remove('copied'); }, 1600);
      };
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, done);
      else done();
    });
    bar.append(label, btn);
    pre.prepend(bar);

    // highlight (best-effort; unknown languages stay plain)
    if (hljs && code) {
      try {
        const l = lang.toLowerCase();
        if (l && hljs.getLanguage(l)) {
          code.innerHTML = hljs.highlight(code.textContent || '', { language: l, ignoreIllegals: true }).value;
        }
      } catch { /* keep raw text */ }
    }
  }
}

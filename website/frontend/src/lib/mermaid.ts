/**
 * Mermaid diagram enhancer for chat answers.
 *
 * renderBlocks emits ```mermaid fences as plain code blocks
 * (code.lang-mermaid) — same as any fenced code. This pass, run after the
 * answer HTML is inserted, swaps them for rendered SVG diagrams:
 *   - mermaid is lazy-loaded ONCE, only when a diagram is actually present
 *     (~1MB chunk never ships to users who never get a diagram);
 *   - securityLevel: 'strict' — mermaid sanitizes all generated SVG;
 *   - theme follows the system (dark/light);
 *   - on ANY failure (bad syntax, render error) the block silently stays a
 *     readable code block — a broken diagram must never break the answer.
 */

let mermaidPromise: Promise<any> | null = null;

async function loadMermaid(): Promise<any> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m: any) => {
      const mermaid = m.default ?? m;
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'default',
        fontFamily: 'inherit',
      });
      return mermaid;
    }).catch((e: any) => {
      mermaidPromise = null; // allow a retry on the next answer
      throw e;
    });
  }
  return mermaidPromise;
}

export async function enhanceMermaid(root: HTMLElement | ParentNode): Promise<void> {
  const codes = root.querySelectorAll<HTMLElement>('pre.code-block code.lang-mermaid');
  if (!codes.length) return;
  let mermaid: any;
  try { mermaid = await loadMermaid(); } catch { return; /* code-block fallback */ }
  for (const code of Array.from(codes)) {
    const pre = code.parentElement as HTMLPreElement | null;
    if (!pre || pre.dataset.mermaid === 'done') continue;
    pre.dataset.mermaid = 'done';
    // textContent un-escapes the entities esc() produced — mermaid needs raw source
    const src = (code.textContent || '').trim();
    if (!src) continue;
    try {
      const { svg } = await mermaid.render(`mmd-${Math.random().toString(36).slice(2, 10)}`, src);
      const div = document.createElement('div');
      div.className = 'mermaid-block';
      div.innerHTML = svg;
      pre.replaceWith(div);
    } catch { /* invalid diagram: keep the readable code block */ }
  }
}

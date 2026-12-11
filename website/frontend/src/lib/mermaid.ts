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
      const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: dark ? 'dark' : 'default',
        fontFamily: 'inherit',
        // a touch of color: brand navy primary + green/amber secondaries so
        // flowcharts distinguish node kinds instead of a single gray fill
        themeVariables: dark
          ? {
              primaryColor: '#1c3a63', primaryBorderColor: '#7fa3d8', primaryTextColor: '#e8ecf5',
              secondaryColor: '#17402f', secondaryBorderColor: '#5fbf95', secondaryTextColor: '#e8ecf5',
              tertiaryColor: '#3d3115', tertiaryBorderColor: '#d8a94e', tertiaryTextColor: '#e8ecf5',
              lineColor: '#9aa7c2', textColor: '#e8ecf5', edgeLabelBackground: '#131c2e',
              clusterBkg: '#131c2e', clusterBorder: '#223050',
              actorBkg: '#1c3a63', actorBorder: '#7fa3d8', actorTextColor: '#e8ecf5',
              signalColor: '#e8ecf5', signalTextColor: '#e8ecf5',
              labelBoxBkgColor: '#1c3a63', labelBoxBorderColor: '#7fa3d8', labelTextColor: '#e8ecf5',
              loopTextColor: '#e8ecf5', noteBkgColor: '#3d3115', noteBorderColor: '#d8a94e',
            }
          : {
              primaryColor: '#dbe7fb', primaryBorderColor: '#0b2e59', primaryTextColor: '#101828',
              secondaryColor: '#d8f1e3', secondaryBorderColor: '#1a6b4a', secondaryTextColor: '#101828',
              tertiaryColor: '#fdeeca', tertiaryBorderColor: '#8a5a00', tertiaryTextColor: '#101828',
              lineColor: '#5c6470', textColor: '#101828', edgeLabelBackground: '#ffffff',
              clusterBkg: '#f7f6f2', clusterBorder: '#c9d4e8',
              actorBkg: '#dbe7fb', actorBorder: '#0b2e59', actorTextColor: '#101828',
              signalColor: '#101828', signalTextColor: '#101828',
              labelBoxBkgColor: '#dbe7fb', labelBoxBorderColor: '#0b2e59', labelTextColor: '#101828',
              loopTextColor: '#101828', noteBkgColor: '#fdeeca', noteBorderColor: '#8a5a00',
            },
      });
      return mermaid;
    }).catch((e: any) => {
      mermaidPromise = null; // allow a retry on the next answer
      throw e;
    });
  }
  return mermaidPromise;
}

/** Kick off the chunk download early (call as soon as a streamed answer
 *  is known to contain a diagram — the ~700KB chunk then loads during the
 *  remaining stream time instead of after the answer finishes). */
export function preloadMermaid(): void {
  loadMermaid().catch(() => { /* fallback keeps the code block */ });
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

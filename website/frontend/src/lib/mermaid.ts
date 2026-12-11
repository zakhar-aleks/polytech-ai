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
      // theme: 'base' + full themeVariables is the only way mermaid fully
      // respects custom colors — named themes ('dark') hue-rotate and
      // gradient-transform user values, which is why the first palette
      // attempt silently produced default brown nodes.
      const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const ink = dark ? '#e8ecf5' : '#101828';
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        fontFamily: 'inherit',
        themeVariables: {
          darkmode: dark,
          background: 'transparent',
          // readable, code-highlighting-like distinction of node kinds:
          // process = blue, decision = amber, terminal/secondary = green
          primaryColor: dark ? '#26406b' : '#d9e6fb',
          primaryBorderColor: dark ? '#7fa3d8' : '#0b2e59',
          primaryTextColor: ink,
          secondaryColor: dark ? '#1c4a37' : '#d5f0e2',
          secondaryBorderColor: dark ? '#5fbf95' : '#1a6b4a',
          secondaryTextColor: ink,
          tertiaryColor: dark ? '#5c4718' : '#fbe9c4',
          tertiaryBorderColor: dark ? '#d8a94e' : '#8a5a00',
          tertiaryTextColor: ink,
          lineColor: dark ? '#9aa7c2' : '#5c6470',
          textColor: ink,
          edgeLabelBackground: dark ? '#131c2e' : '#ffffff',
          mainBkg: dark ? '#26406b' : '#d9e6fb',
          nodeBorder: dark ? '#7fa3d8' : '#0b2e59',
          clusterBkg: dark ? '#131c2e' : '#f7f6f2',
          clusterBorder: dark ? '#223050' : '#c9d4e8',
          actorBkg: dark ? '#26406b' : '#d9e6fb',
          actorBorder: dark ? '#7fa3d8' : '#0b2e59',
          actorTextColor: ink,
          signalColor: ink,
          signalTextColor: ink,
          labelBoxBkgColor: dark ? '#26406b' : '#d9e6fb',
          labelBoxBorderColor: dark ? '#7fa3d8' : '#0b2e59',
          labelTextColor: ink,
          loopTextColor: ink,
          noteBkgColor: dark ? '#5c4718' : '#fbe9c4',
          noteBorderColor: dark ? '#d8a94e' : '#8a5a00',
          noteTextColor: ink,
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

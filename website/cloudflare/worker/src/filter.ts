/**
 * Hard output filter — allowlist, not blocklist.
 *
 * The system prompt already forbids Russian-language and third-party resources,
 * but a prompt rule is ~95%, not 100% (a codeforces link slipped through on a
 * prod eval). This deterministic pass runs on the model's answer BEFORE it is
 * sealed and delivered to the student:
 *
 *   1. any URL whose host is NOT on the allowlist is removed — new/unknown
 *      sites (russian mirrors, leetcode, future archives) are dropped by
 *      default, so "перелік заборон" never has to be exhaustive;
 *   2. secret-shaped tokens (API keys, GitHub/AWS tokens, JWTs) are redacted.
 *
 * Fenced code blocks are masked first and restored untouched — code is never
 * edited. Only hostnames may be logged, never user content (privacy §).
 */

const ALLOWED_HOSTS = ['lpnu.ua', 'algotester.com'];

function hostAllowed(u: string): boolean {
  try {
    const h = new URL(u).hostname.toLowerCase();
    return ALLOWED_HOSTS.some((a) => h === a || h.endsWith('.' + a));
  } catch {
    return false;
  }
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname;
  } catch {
    return u.slice(0, 40);
  }
}

const SECRET_RES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // generic API keys (Mistral/OpenAI style)
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access keys
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWTs
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi, // bearer tokens
];

export interface Sanitized {
  answer: string;
  droppedHosts: string[];
  redactedSecrets: number;
}

export function sanitizeAnswer(raw: string): Sanitized {
  let text = raw;

  // Mask fenced code blocks — code is never edited or filtered.
  const fences: string[] = [];
  text = text.replace(/```[\s\S]*?```/g, (m) => {
    fences.push(m);
    return `\u0001${fences.length - 1}\u0002`;
  });

  const droppedHosts: string[] = [];
  const note = (u: string) => {
    const h = hostOf(u);
    if (!droppedHosts.includes(h)) droppedHosts.push(h);
  };

  // Markdown links [label](url): allowed host → keep; otherwise keep the label
  // as plain text (the sentence must still read naturally — «див. RFC 9110»)
  // and drop only the link itself.
  text = text.replace(/\[([^\]]*)\]\(\s*(https?:\/\/[^)\s]+)\s*\)/g, (_m, label, url) => {
    if (hostAllowed(url)) return _m;
    note(url);
    return label || '';
  });

  // Bare URLs outside code: allowed host → keep; otherwise remove.
  text = text.replace(/https?:\/\/[^\s<>"')]+/g, (u) => {
    if (hostAllowed(u)) return u;
    note(u);
    return '';
  });

  // Secret-shaped tokens: redact in place.
  let redactedSecrets = 0;
  for (const re of SECRET_RES) {
    text = text.replace(re, () => {
      redactedSecrets++;
      return '[редаговано фільтром]';
    });
  }

  // Restore fenced code blocks.
  text = text.replace(/\u0001(\d+)\u0002/g, (_m, i) => fences[+i]);
  return { answer: text, droppedHosts, redactedSecrets };
}

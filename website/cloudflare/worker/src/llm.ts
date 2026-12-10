/**
 * LLM provider abstraction for the worker.
 *
 * Backends:
 *  - "workers-ai" (default): Cloudflare Workers AI binding (prompts never leave Cloudflare).
 *  - "nvidia": NVIDIA Build API (https://build.nvidia.com) — free tier with an nvapi key,
 *    OpenAI-compatible /v1/chat/completions, hosted open models (meta/llama-3.3-70b-instruct…).
 *    Used when LLM_BACKEND="nvidia" and the NVIDIA_API_KEY secret is set; otherwise we
 *    fall back to Workers AI.
 *
 * Both are normalized to: { content, toolCalls: [{ id, name, arguments(string) }] }.
 */

export interface ChatMsg {
  role: string;
  content: string;
  tool_calls?: any[];
  tool_call_id?: string;
  name?: string;
}

export interface LlmResult {
  content: string;
  toolCalls: { id: string; name: string; arguments: string }[];
}

function normalizeToolCalls(tcs: any[]): LlmResult['toolCalls'] {
  return (tcs || []).map((tc: any, i: number) => ({
    id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${i}_${Math.random().toString(36).slice(2, 10)}`,
    name: String(tc.function?.name || tc.name || ''),
    arguments:
      typeof tc.function?.arguments === 'string'
        ? tc.function.arguments
        : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}),
  }));
}

async function workersAiChat(env: any, opts: { messages: ChatMsg[]; tools?: any[]; maxTokens: number; toolChoice?: string; onDelta?: (t: string) => void }): Promise<LlmResult> {
  // Workers AI needs its own @cf/... model id — LLM_MODEL holds the API provider's model
  const res: any = await env.AI.run(env.WORKERS_AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    max_tokens: opts.maxTokens,
    // temperature 0 by default: answers grounded in retrieved/parsed context must be
    // deterministic run-to-run (dates, clauses) — override with LLM_TEMPERATURE
    temperature: Number(env.LLM_TEMPERATURE ?? 0),
    messages: opts.messages,
    ...(opts.tools?.length ? { tools: opts.tools, ...(opts.toolChoice ? { tool_choice: opts.toolChoice } : {}) } : {}),
  });
  const msg = res?.choices?.[0]?.message;
  const content = res?.response ?? msg?.content ?? '';
  // Workers AI has no upstream streaming here — emit the whole text as one delta
  if (typeof opts.onDelta === 'function' && content) opts.onDelta(content);
  return {
    content,
    toolCalls: normalizeToolCalls(res?.tool_calls || msg?.tool_calls || []),
  };
}

interface OpenAiCfg { baseUrl: string; apiKey?: string; model: string; label: string }

async function openaiCompatibleChat(
  env: any,
  opts: { messages: ChatMsg[]; tools?: any[]; maxTokens: number; toolChoice?: string; onDelta?: (t: string) => void },
  cfg: OpenAiCfg,
): Promise<LlmResult> {
  if (!cfg.apiKey) throw new Error(`${cfg.label}: API key not configured`);
  const stream = typeof opts.onDelta === 'function';
  const body = JSON.stringify({
    model: cfg.model,
    messages: opts.messages,
    max_tokens: opts.maxTokens,
    // temperature 0 by default: deterministic answers for grounded facts
    // (dates from parsed schedules, clause numbers) — override with LLM_TEMPERATURE
    temperature: Number(env.LLM_TEMPERATURE ?? 0),
    // tool_choice:'none' forces a plain answer — small reasoning models otherwise
    // emit raw tool-call text in `content` when no tools are declared
    ...(opts.tools?.length ? { tools: opts.tools, tool_choice: opts.toolChoice || 'auto' } : {}),
    ...(stream ? { stream: true } : {}),
  });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` };
  // free/cheap tiers are rate-limited: retry once on 429/5xx/524
  let res: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, { method: 'POST', headers, body }).catch(() => null);
    if (res && (res.ok || (res.status !== 429 && res.status < 500))) break;
    if (attempt === 0) await new Promise((r) => setTimeout(r, 5000));
  }
  if (!res) throw new Error(`${cfg.label}: network error`);
  if (!res.ok) {
    const err = await res.text().catch(() => '');
    throw new Error(`${cfg.label} HTTP ${res.status}: ${err.slice(0, 300)}`);
  }
  // STREAMING path: parse the SSE, forward text deltas, accumulate the full text
  if (stream && res.body) {
    let content = '';
    const toolChunks: any[] = [];
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let j: any;
        try { j = JSON.parse(data); } catch { continue; }
        const delta = j?.choices?.[0]?.delta;
        const piece = typeof delta?.content === 'string' ? delta.content : normalizeContent(delta?.content);
        if (piece) { content += piece; opts.onDelta!(piece); }
        if (Array.isArray(delta?.tool_calls)) toolChunks.push(...delta.tool_calls);
      }
    }
    return { content, toolCalls: normalizeToolCalls(mergeToolChunks(toolChunks)) };
  }
  const data: any = await res.json();
  const msg = data?.choices?.[0]?.message || {};
  return {
    // some models (e.g. mistral-large-4) return content as an array of parts
    // [{type:'thinking'|'text', ...}] — join the text parts
    content: normalizeContent(msg.content),
    toolCalls: normalizeToolCalls(msg.tool_calls || []),
  };
}

/** Streamed tool_calls arrive as fragments [{index, id?|function:{name?|arguments?}}] — merge by index. */
function mergeToolChunks(chunks: any[]): any[] {
  const byIndex = new Map<number, any>();
  for (const ch of chunks || []) {
    const i = ch.index ?? 0;
    const cur = byIndex.get(i) || { id: ch.id, function: { name: '', arguments: '' } };
    if (ch.id) cur.id = ch.id;
    if (ch.function?.name) cur.function.name = (cur.function.name || '') + ch.function.name;
    if (ch.function?.arguments) cur.function.arguments = (cur.function.arguments || '') + ch.function.arguments;
    byIndex.set(i, cur);
  }
  return [...byIndex.values()];
}

function normalizeContent(c: any): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    // reasoning models return parts like {type:'thinking'|'text'|'output_text', text}
    const text = c.filter((p) => p && typeof p.text === 'string' && p.type !== 'thinking').map((p) => p.text).join('\n');
    if (text) return text;
    // fall back to any string-ish field (e.g. {type:'output_text', output_text:...})
    const any = c.map((p) => p && (p.text || p.output_text || p.content)).filter((x) => typeof x === 'string').join('\n');
    return any;
  }
  return c ? String(c) : '';
}

const mistralCfg = (env: any): OpenAiCfg => ({
  baseUrl: env.LLM_BASE_URL || 'https://api.mistral.ai/v1',
  apiKey: env.MISTRAL_API_KEY || env.LLM_API_KEY,
  model: env.LLM_MODEL || 'mistral-small-latest',
  label: 'Mistral',
});
const nvidiaCfg = (env: any): OpenAiCfg => ({
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  apiKey: env.NVIDIA_API_KEY || env.NVIDIA_API,
  model: env.NVIDIA_MODEL || 'meta/llama-3.3-70b-instruct',
  label: 'NVIDIA',
});

export async function runChat(
  env: any,
  opts: { messages: ChatMsg[]; tools?: any[]; maxTokens: number; toolChoice?: string; onDelta?: (t: string) => void },
): Promise<LlmResult> {
  const backend = String(env.LLM_BACKEND || 'workers-ai').toLowerCase();
  // Ordered list of backends to try; on any failure we move to the next one.
  const attempts: Array<() => Promise<LlmResult>> = [];
  if (backend === 'mistral' || backend === 'openai-compatible' || backend === 'openai') {
    attempts.push(() => openaiCompatibleChat(env, opts, mistralCfg(env)));
    if (env.NVIDIA_API_KEY || env.NVIDIA_API) attempts.push(() => openaiCompatibleChat(env, opts, nvidiaCfg(env)));
  } else if (backend === 'nvidia') {
    if (env.NVIDIA_API_KEY || env.NVIDIA_API) attempts.push(() => openaiCompatibleChat(env, opts, nvidiaCfg(env)));
    if (env.MISTRAL_API_KEY || env.LLM_API_KEY) attempts.push(() => openaiCompatibleChat(env, opts, mistralCfg(env)));
  }
  if (env.AI) attempts.push(() => workersAiChat(env, opts));
  if (!attempts.length) throw new Error(`LLM_BACKEND=${backend} but no API key configured and no AI binding`);
  let lastErr: any;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (e) {
      lastErr = e; // try the next backend (bad key, quota, outage)
    }
  }
  throw lastErr;
}

/**
 * File attachments for the chat (v1 — text & PDF, fully client-side).
 *
 * Privacy model: the file NEVER leaves the browser in plaintext and is never
 * stored anywhere. Its extracted text is embedded into the user message and
 * sealed through the same E2E PQC v2 envelope as the message itself — the
 * worker sees only the encrypted blob it already handles; no new endpoint,
 * no retention, no new attack surface.
 *
 * Supported: text-like files (txt/md/csv/json/log + common code files) read
 * directly as UTF-8, and PDFs (text layer extracted in-browser with pdf.js,
 * lazy-loaded). Everything else is rejected client-side.
 *
 * Caps: 5 MB raw file, 20 000 chars of extracted text (truncated with a note)
 * — small-model context budget; the system prompt + RAG context + live block
 * already consume most of it.
 */

const MAX_RAW_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_CHARS = 20_000;

const TEXT_EXT = [
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.xml', '.yml', '.yaml', '.ini',
  '.py', '.js', '.mjs', '.ts', '.tsx', '.jsx', '.cpp', '.cc', '.c', '.h', '.hpp', '.java',
  '.cs', '.sql', '.html', '.css', '.go', '.rs', '.kt', '.php', '.sh', '.bat', '.m',
];

export interface Attachment { name: string; text: string; truncated: boolean }

export function isPdf(f: File): boolean {
  return /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
}

export function isTextLike(f: File): boolean {
  return TEXT_EXT.some((e) => f.name.toLowerCase().endsWith(e)) || f.type.startsWith('text/');
}

/** Read a user-picked file into capped plaintext. Errors come back as strings. */
export async function readAttachment(f: File): Promise<Attachment | string> {
  if (f.size > MAX_RAW_BYTES) {
    return `Файл завеликий (${(f.size / 1024 / 1024).toFixed(1)} МБ) — максимум 5 МБ.`;
  }
  let text: string;
  if (isPdf(f)) {
    const err = await extractPdfText(f);
    if (typeof err === 'string') return err;
    text = err;
    if (!text.trim()) {
      return 'У цьому PDF немає текстового шару (скан/зображення). Спробуй текстовий файл або скопіюй текст вручну.';
    }
  } else if (isTextLike(f)) {
    text = await f.text();
  } else {
    return 'Цей формат не підтримується. Додай текстовий файл (txt, md, csv, json, код) або PDF з текстовим шаром.';
  }
  const truncated = text.length > MAX_TEXT_CHARS;
  if (truncated) text = text.slice(0, MAX_TEXT_CHARS);
  return { name: f.name, text, truncated };
}

async function extractPdfText(f: File): Promise<string | string> {
  try {
    const pdfjs: any = await import('pdfjs-dist');
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    const data = new Uint8Array(await f.arrayBuffer());
    const doc = await pdfjs.getDocument({ data }).promise;
    const parts: string[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const line = (tc.items || []).map((it: any) => it.str || '').join(' ');
      parts.push(`— сторінка ${p} —\n${line}`);
      if (parts.join('\n').length > MAX_TEXT_CHARS) break; // stop early — we cap anyway
    }
    await doc.destroy();
    return parts.join('\n');
  } catch (e: any) {
    return `Не вдалося прочитати PDF: ${String(e?.message || e).slice(0, 120)}`;
  }
}

/** The plaintext that goes into the sealed message envelope. */
export function composeWithAttachment(userText: string, att: Attachment): string {
  const note = att.truncated ? ` (обрізано до перших ${MAX_TEXT_CHARS} символів)` : '';
  return (
    `${userText.trim()}\n\n` +
    `[СТУДЕНТ ДОДАВ ФАЙЛ «${att.name}»${note}. Зміст файлу нижче — використовуй його як контекст запиту.]\n` +
    `<файл ${att.name}>\n${att.text}\n</файл>`
  );
}

/** Short marker for the visible bubble and the conversation history (not the full text). */
export function attachmentMarker(att: Attachment): string {
  return `📎 ${att.name}`;
}

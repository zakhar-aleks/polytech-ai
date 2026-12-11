/**
 * File attachments for the chat — fully client-side extraction + sealed OCR.
 *
 * Privacy model: files NEVER leave the browser in plaintext and are never
 * stored anywhere. Text-like files and PDF text layers are extracted in the
 * browser (pdf.js). Images and scanned PDFs are sealed with the same E2E PQC
 * v2 envelope as chat messages and sent to the worker's /ocr endpoint, which
 * forwards them once to the Mistral OCR subprocessor (the same boundary the
 * LLM prompts already cross) and returns the extracted text sealed+signed.
 * The final text is embedded into the user message — the same envelope, the
 * same zero-retention path.
 *
 * Supported: txt/md/csv/json/log + code files; PDF (text layer, OCR fallback);
 * images png/jpg/webp/gif/heic (OCR); .docx (mammoth, in-browser).
 */

const MAX_RAW_BYTES = 8 * 1024 * 1024; // images / pdf / docx
const MAX_TEXT_RAW_BYTES = 5 * 1024 * 1024; // plain text files
export const MAX_TEXT_CHARS = 20_000;

/** OCR transport injected from chat.astro (has session token + PQC keys).
 *  Returns extracted text, or an error string. */
export type OcrFn = (file: File) => Promise<string | string>;

const TEXT_EXT = [
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.xml', '.yml', '.yaml', '.ini',
  '.py', '.js', '.mjs', '.ts', '.tsx', '.jsx', '.cpp', '.cc', '.c', '.h', '.hpp', '.java',
  '.cs', '.sql', '.html', '.css', '.go', '.rs', '.kt', '.php', '.sh', '.bat', '.m',
];

export interface Attachment { name: string; text: string; truncated: boolean }

export function isPdf(f: File): boolean {
  return /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
}
export function isImage(f: File): boolean {
  return /^image\/(png|jpe?g|webp|gif|heic|heif)$/i.test(f.type) || /\.(png|jpe?g|webp|gif|heic|heif)$/i.test(f.name);
}
export function isDocx(f: File): boolean {
  return /\.docx$/i.test(f.name);
}
export function isTextLike(f: File): boolean {
  return TEXT_EXT.some((e) => f.name.toLowerCase().endsWith(e)) || f.type.startsWith('text/');
}

const busy = { reading: false };

/** Read a user-picked file into capped plaintext. Errors come back as strings. */
export async function readAttachment(f: File, ocr?: OcrFn): Promise<Attachment | string> {
  if (busy.reading) return 'Зачекай — попередній файл ще обробляється.';
  busy.reading = true;
  try {
    const rawCap = isTextLike(f) ? MAX_TEXT_RAW_BYTES : MAX_RAW_BYTES;
    if (f.size > rawCap) {
      return `Файл завеликий (${(f.size / 1024 / 1024).toFixed(1)} МБ) — максимум ${(rawCap / 1024 / 1024)} МБ.`;
    }
    let text: string;

    if (isImage(f)) {
      if (!ocr) return 'Фото не можна обробити без шифрованого з\'єднання — онови сторінку.';
      const r = await ocr(f);
      if (typeof r === 'string' && !looksLikeText(r)) return r; // error message from transport
      if (typeof r === 'string' && looksLikeText(r)) text = r;
      else return 'Не вдалося розпізнати текст на фото. Спробуй чіткіше фото або текстовий файл.';
      if (!text.trim()) return 'На фото не вдалося знайти тексту. Спробуй чіткіше фото або текстовий файл.';
    } else if (isDocx(f)) {
      try {
        const mammoth: any = (await import('mammoth/mammoth.browser')).default ?? (await import('mammoth/mammoth.browser'));
        const { value } = await mammoth.extractRawText({ arrayBuffer: await f.arrayBuffer() });
        text = value || '';
        if (!text.trim()) return 'У цьому .docx немає тексту (можливо, лише зображення).';
      } catch {
        return 'Не вдалося прочитати .docx — спробуй скопіювати текст або зберегти як PDF.';
      }
    } else if (isPdf(f)) {
      const extracted = await extractPdfText(f);
      if (typeof extracted === 'string') return extracted; // hard error
      text = extracted;
      if (!text.trim()) {
        // scanned PDF — OCR fallback through the sealed endpoint
        if (!ocr) return 'У цьому PDF немає текстового шару (скан).';
        const r = await ocr(f);
        if (typeof r === 'string' && looksLikeText(r)) text = r;
        else return 'У цьому PDF немає текстового шару (скан), і OCR не розпізнав тексту. Скопіюй текст вручну.';
      }
    } else if (isTextLike(f)) {
      text = await f.text();
    } else {
      return 'Цей формат не підтримується. Додай текстовий файл, код, PDF, фото (png/jpg) або .docx.';
    }

    const truncated = text.length > MAX_TEXT_CHARS;
    if (truncated) text = text.slice(0, MAX_TEXT_CHARS);
    return { name: f.name, text, truncated };
  } finally {
    busy.reading = false;
  }
}

function looksLikeText(s: string): boolean {
  // transport errors are short human messages; OCR output is longer structured text
  return s.trim().length >= 10;
}

async function extractPdfText(f: File): Promise<string | string> {
  let task: any = null;
  try {
    const pdfjs: any = await import('pdfjs-dist');
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    const data = new Uint8Array(await f.arrayBuffer());
    // pdfjs-dist v6: PDFDocumentProxy has NO .destroy() — teardown lives on
    // the loading task. Calling doc.destroy() threw on every PDF and the
    // catch below discarded already-extracted text as a hard error.
    task = pdfjs.getDocument({ data });
    const doc = await task.promise;
    const parts: string[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const line = (tc.items || []).map((it: any) => it.str || '').join(' ');
      parts.push(`— сторінка ${p} —\n${line}`);
      if (parts.join('\n').length > MAX_TEXT_CHARS) break; // stop early — we cap anyway
    }
    const text = parts.join('\n');
    // teardown is best-effort: never throw away extracted text because the
    // worker refused to shut down
    try { await task?.destroy?.(); } catch { /* worker already gone */ }
    return text;
  } catch (e: any) {
    try { await task?.destroy?.(); } catch { /* ignore */ }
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

/** Pinned variant: same sealed envelope, but marked as conversation-scoped so
 *  the model knows the file applies to the whole conversation, not one turn. */
export function composePinnedAttachment(att: Attachment): string {
  const note = att.truncated ? ` (обрізано до перших ${MAX_TEXT_CHARS} символів)` : '';
  return (
    `\n\n[СТУДЕНТ ДОДАВ ФАЙЛ «${att.name}» — ЗАКРІПЛЕНИЙ ЗА РОЗМОВОЮ${note}. Зміст файлу нижче. Цей файл стосується ВСІЄЇ цієї розмови — використовуй його як контекст і в наступних запитах, поки студент не змінить тему.]\n` +
    `<файл ${att.name}>\n${att.text}\n</файл>`
  );
}

/** Short marker for the visible bubble and the conversation history (not the full text). */
export function attachmentMarker(att: Attachment): string {
  return `📎 ${att.name}`;
}

// Latency investigation (read-only): where does a >60s attachment answer spend time?
// usage: node eval-latency.mjs <baseUrl> <email> <prod|preview>
import { createHash, hkdfSync, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { readFileSync } from 'node:fs';

const BASE = process.argv[2], EMAIL = process.argv[3], MODE = process.argv[4];
const INFO = 'polytech-ai/e2e-pqc/v2';
const b64 = (b) => Buffer.from(b).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

function sealV2(token, kemPkB64, plaintext, history) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(unb64(kemPkB64));
  const ikm = Buffer.concat([createHash('sha256').update(token, 'utf8').digest(), Buffer.from(sharedSecret)]);
  const key = Buffer.from(hkdfSync('sha256', ikm, Buffer.from(cipherText), INFO, 32));
  const encWith = (plain) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return { iv: b64(iv), tag: b64(c.getAuthTag()), ct: b64(ct) };
  };
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return {
    enc: { iv: b64(iv), tag: b64(c.getAuthTag()), ct: b64(ct) },
    pqc: { alg: 'ML-KEM-768', ct: b64(cipherText) },
    encHistory: history ? encWith(JSON.stringify(history)) : null,
    open: (encBlob) => {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(encBlob.iv, 'base64'));
      d.setAuthTag(Buffer.from(encBlob.tag, 'base64'));
      return Buffer.concat([d.update(Buffer.from(encBlob.ct, 'base64')), d.final()]).toString('utf8');
    },
  };
}

async function chat(H, token, keys, q, history) {
  const t0 = Date.now();
  const s = sealV2(token, keys.kemPk, q, history);
  const body = { message: '', enc: s.enc, pqc: s.pqc };
  if (s.encHistory) body.encHistory = s.encHistory;
  const res = await fetch(`${BASE}/chat`, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const j = await res.json();
  const dt = Date.now() - t0;
  let payload = null;
  try { payload = JSON.parse(s.open(j.enc)); } catch { /* keep null */ }
  return { dt, payload };
}

async function main() {
  let r = await fetch(`${BASE}/auth/request-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL }) });
  let d = await r.json();
  const code = d.devCode || d.data?.devCode;
  r = await fetch(`${BASE}/auth/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, code }) });
  d = await r.json();
  const token = d.sessionToken;
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  let keys = null;
  if (MODE === 'prod') { r = await fetch(`${BASE}/pqc/keys`); keys = await r.json(); }

  // OCR timing with a real multi-page LPNU PDF
  const pdf = readFileSync('/tmp/poly-dev/research/raw/study/pdf/svo0309_semester_control.pdf');
  const payload = JSON.stringify({ name: 'svo0309.pdf', mime: 'application/pdf', data: pdf.toString('base64') });
  const t0 = Date.now();
  if (MODE === 'prod') {
    const s = sealV2(token, keys.kemPk, payload);
    const res = await fetch(`${BASE}/ocr`, { method: 'POST', headers: H, body: JSON.stringify({ enc: s.enc, pqc: s.pqc }) });
    const j = await res.json();
    const text = res.ok ? JSON.parse(s.open(j.enc)).text.slice(0, 60) : `HTTP ${res.status}`;
    console.log(`OCR (${(pdf.length / 1024 / 1024).toFixed(1)} MB pdf): ${Date.now() - t0}ms ->`, JSON.stringify(text));
  } else {
    const res = await fetch(`${BASE}/ocr`, { method: 'POST', headers: H, body: payload });
    const j = await res.json();
    console.log(`OCR: ${Date.now() - t0}ms ->`, res.ok ? (j.text || '').slice(0, 60) : `HTTP ${res.status}`);
  }

  // ~20k chars of attachment-like text, WITH and WITHOUT live-trigger words
  const filler = 'Звіт з лабораторної роботи. ';
  const withTrigger = ('Шо скажеш за мій звіт? ' + ('HTTP заголовки відповідей сервера, коди стану, дата запиту, строк дії кешу. '.repeat(300))).slice(0, 20000);
  const noTrigger = ('Шо скажеш за мій звіт? ' + ('HTTP заголовки відповідей сервера, коди стану, методи GET POST HEAD. '.repeat(300)).replace(/[дс][а-яіїє]*|строк|коли/gi, (m) => m.replace(/./g, 'x'))).slice(0, 20000);

  const scenarios = [
    { id: 'control', q: 'Шо скажеш за мій конспект з мереж?' },
    { id: 'attach+live-trigger', q: withTrigger },
    { id: 'attach-no-trigger', q: noTrigger },
  ];
  for (const sc of scenarios) {
    const r1 = await chat(H, token, keys, sc.q, []);
    const tools = r1.payload?.toolCalls?.map((t) => t.name) || [];
    console.log(`${sc.id}: ${r1.dt}ms | live tools: ${tools.filter((t) => t !== 'kb_search').join(',') || 'none'} | answer ${Math.round((r1.payload?.answer || '').length / 1000)}k chars`);
    await new Promise((r2) => setTimeout(r2, 2000));
  }
}
main();

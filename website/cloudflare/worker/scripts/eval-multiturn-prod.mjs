// Multi-turn prod test: the session question is OLDER than the last 3 messages,
// so the model can only resolve the follow-up «А для заочної форми?» through the
// вижимка digest. Verifies the memory-trim change (PR #244) end to end.
// usage: node eval-multiturn-prod.mjs <baseUrl> <email>
import { createHash, hkdfSync, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

const BASE = process.argv[2], EMAIL = process.argv[3];
const INFO = 'polytech-ai/e2e-pqc/v2';
const b64 = (b) => Buffer.from(b).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

function deriveKey(token, kemCtB64, sharedSecret) {
  const ikm = Buffer.concat([createHash('sha256').update(token, 'utf8').digest(), Buffer.from(sharedSecret)]);
  return Buffer.from(hkdfSync('sha256', ikm, Buffer.from(unb64(kemCtB64)), INFO, 32));
}

function sealV2(token, kemPkB64, plaintext) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(unb64(kemPkB64));
  const key = deriveKey(token, b64(cipherText), sharedSecret);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  const enc = { iv: b64(iv), tag: b64(c.getAuthTag()), ct: b64(ct) };
  return {
    enc, pqc: { alg: 'ML-KEM-768', ct: b64(cipherText) },
    encWith: (other, k = key) => {
      const iv2 = randomBytes(12);
      const c2 = createCipheriv('aes-256-gcm', k, iv2);
      const ct2 = Buffer.concat([c2.update(JSON.stringify(other), 'utf8'), c2.final()]);
      return { iv: b64(iv2), tag: b64(c2.getAuthTag()), ct: b64(ct2) };
    },
    open: (encBlob, sig, sigPkB64) => {
      const data = [INFO, encBlob.iv, encBlob.tag, encBlob.ct].join('|');
      const sigOk = ml_dsa65.verify(unb64(sig), new TextEncoder().encode(data), unb64(sigPkB64));
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(encBlob.iv, 'base64'));
      d.setAuthTag(Buffer.from(encBlob.tag, 'base64'));
      const plain = Buffer.concat([d.update(Buffer.from(encBlob.ct, 'base64')), d.final()]).toString('utf8');
      return { sigOk, plain };
    },
  };
}

async function main() {
  let r = await fetch(`${BASE}/auth/request-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL }) });
  let d = await r.json();
  if (!d.devCode) { console.error('no devCode', d); process.exit(1); }
  r = await fetch(`${BASE}/auth/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, code: d.devCode }) });
  d = await r.json();
  if (!d.sessionToken) { console.error('no token', d); process.exit(1); }
  const token = d.sessionToken;
  r = await fetch(`${BASE}/pqc/keys`);
  const keys = await r.json();
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  // topic is in turn 1; two filler pairs push it OUTSIDE the last-3 verbatim window
  const history = [
    { role: 'user', content: 'Коли зимова екзаменаційна сесія 2026/2027 для бакалаврів денної форми навчання?' },
    { role: 'assistant', content: 'Зимова екзаменаційна сесія 2026/2027 для бакалаврів денної форми триває з 11 січня 2027 по 31 січня 2027.' },
    { role: 'user', content: 'Дякую! А ще підкажи, де подивитися розклад занять?' },
    { role: 'assistant', content: 'Розклад занять доступний у електронному кабінеті студента на student.lpnu.ua у розділі розкладу.' },
    { role: 'user', content: 'Зрозумів, дякую!' },
    { role: 'assistant', content: 'Будь ласка! Якщо щось ще цікавить — питай.' },
  ];

  const s = sealV2(token, keys.kemPk, 'А для заочної форми навчання?');
  const res = await fetch(`${BASE}/chat`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ message: '', enc: s.enc, pqc: s.pqc, encHistory: s.encWith(history) }),
  });
  const j = await res.json();
  if (!res.ok) { console.error('HTTP', res.status, JSON.stringify(j).slice(0, 200)); process.exit(1); }
  const { sigOk, plain } = s.open(j.enc, j.sig, keys.sigPk);
  const payload = JSON.parse(plain);
  const a = payload.answer;
  console.log('sig ok:', sigOk);
  console.log('answer:', a.slice(0, 500));
  const ok = sigOk && /заочн/i.test(a) && /(11 січня|31 січня|11\.01|30\.01|31\.01)/.test(a);
  console.log(ok ? '\nMULTI-TURN PASS — follow-up resolved through the вижимка' : '\nMULTI-TURN FAIL');
  process.exit(ok ? 0 : 1);
}
main();

// Eval against PROD with real E2E PQC v2 (ML-KEM-768 + AES-256-GCM + ML-DSA-65 verify).
// usage: node eval-prod.mjs <baseUrl> <email> <runsPerQ> [outFile]
import { writeFileSync } from 'node:fs';
import { createHash, hkdfSync, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

const BASE = process.argv[2], EMAIL = process.argv[3];
const RUNS = parseInt(process.argv[4] || '3', 10), OUT = process.argv[5] || null;
const INFO = 'polytech-ai/e2e-pqc/v2';
const b64 = (b) => Buffer.from(b).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

const QUESTIONS = [
  { q: 'Коли зимова екзаменаційна сесія 2026/2027 для бакалаврів денної форми навчання?', kind: 'dates', expect: ['11 січня 2027', '31 січня 2027'] },
  { q: 'Коли літня сесія 2026/2027 у НУЛП для бакалаврів денної форми?', kind: 'dates', expect: ['31 травня 2027', '20 червня 2027'] },
  { q: 'Коли канікули після зимової сесії 2026/2027?', kind: 'dates', expect: ['1 лютого 2027', '14 лютого 2027'] },
  { q: 'Коли зимові канікули 2026/2027 (до сесії)?', kind: 'dates', expect: ['21 грудня 2026', '10 січня 2027'] },
  { q: 'Коли починається осінній семестр 2026/2027?', kind: 'dates', expect: ['7 вересня 2026'] },
  { q: 'Коли зимова сесія 2026/2027 для магістратури денної форми навчання?', kind: 'dates', expect: ['11 січня 2027', '31 січня 2027'] },
  { q: 'Коли зимова екзаменаційна сесія 2026/2027 для бакалаврів заочної форми навчання?', kind: 'dates', expect: ['11 січня 2027', '31 січня 2027'] },
  { q: 'Де дивитися розклад занять студенту НУЛП?', kind: 'prose', expect: ['student.lpnu.ua'] },
  { q: 'Які документи потрібні для поселення в гуртожиток?', kind: 'prose', expectAny: ['заяв', 'паспорт', 'оригінал'] },
];

function sealV2(token, kemPkB64, plaintext) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(unb64(kemPkB64));
  const ikm = Buffer.concat([createHash('sha256').update(token, 'utf8').digest(), Buffer.from(sharedSecret)]);
  const key = Buffer.from(hkdfSync('sha256', ikm, Buffer.from(cipherText), INFO, 32));
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return {
    enc: { iv: b64(iv), tag: b64(c.getAuthTag()), ct: b64(ct) },
    pqc: { alg: 'ML-KEM-768', ct: b64(cipherText) },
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
  if (!d.devCode) { console.error('no devCode (mailer delivered the code?)', d); process.exit(1); }
  r = await fetch(`${BASE}/auth/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, code: d.devCode }) });
  d = await r.json();
  if (!d.sessionToken) { console.error('no token', d); process.exit(1); }
  const token = d.sessionToken;
  console.log('authenticated as', d.email);
  r = await fetch(`${BASE}/pqc/keys`);
  const keys = await r.json();
  console.log('pqc keys:', keys.kemAlg, keys.sigAlg);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const results = [];
  for (const item of QUESTIONS) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      try {
        const s = sealV2(token, keys.kemPk, item.q);
        let res, j, tries = 0;
        do {
          res = await fetch(`${BASE}/chat`, { method: 'POST', headers: H, body: JSON.stringify({ message: '', enc: s.enc, pqc: s.pqc }) });
          const txt = await res.text();
          try { j = JSON.parse(txt); } catch { j = null; }
          tries++;
          if (j || res.ok) break;
          await new Promise((r2) => setTimeout(r2, 4000)); // transient 5xx/HTML — retry once
        } while (tries < 2);
        if (!j) { runs.push('ERROR HTTP ' + res.status + ' non-JSON'); }
        else if (!res.ok) { runs.push('ERROR HTTP ' + res.status + ': ' + JSON.stringify(j).slice(0, 200)); }
        else {
          const { sigOk, plain } = s.open(j.enc, j.sig, keys.sigPk);
          const payload = JSON.parse(plain);
          runs.push((sigOk ? '' : '[SIG-FAIL] ') + (payload.answer ?? plain));
        }
      } catch (e) { runs.push('ERROR: ' + e.message); }
      await new Promise((res) => setTimeout(res, 1800));
    }
    const norm = (a) => a.toLowerCase();
    const dateAlt = (s) => { const m = s.match(/(\d+) (\w+) (\d{4})/); if (!m) return []; const mm = { січня: '01', лютого: '02', березня: '03', квітня: '04', травня: '05', червня: '06', липня: '07', serpня: '08', вересня: '09', жовтня: '10', листопада: '11', грудня: '12' }[m[2]]; return [`${m[1]} ${m[2]}`, `${String(m[1]).padStart(2, '0')}.${mm}.${m[3]}`]; };
    const scoreRun = (a) => {
      if (a.startsWith('ERROR')) return false;
      const n = norm(a);
      if (item.kind === 'dates') {
        return item.expect.every((e) => {
          if ([e.toLowerCase(), ...dateAlt(e)].some((x) => n.includes(x))) return true;
          // ```timeline range form: «11.01–31.01.2027» — accept the bare
          // DD.MM when the expected year appears in the answer
          const dm = dateAlt(e)[1] || '';
          return !!dm && n.includes(dm.slice(0, 5)) && n.includes(dm.slice(6));
        });
      }
      return (item.expectAny || item.expect).some((e) => n.includes(e.toLowerCase()));
    };
    const scores = runs.map(scoreRun);
    results.push({ q: item.q, scores, pass: scores.filter(Boolean).length, runs: RUNS, answers: runs });
    console.log(`${scores.map((s) => (s ? 'PASS' : 'fail')).join(' ')}  ${item.q}`);
  }
  const tp = results.reduce((a, r) => a + r.pass, 0), tot = results.reduce((a, r) => a + r.runs, 0);
  console.log(`\nTOTAL: ${tp}/${tot}`);
  if (OUT) writeFileSync(OUT, JSON.stringify({ base: BASE, totalPass: tp, total: tot, results }, null, 2));
}
main();

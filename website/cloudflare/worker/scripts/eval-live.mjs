// Eval: run golden questions against the API worker (preview env, plaintext mode).
// usage: node eval-live.mjs <baseUrl> <email> <runsPerQ> [outFile]
import { writeFileSync } from 'node:fs';

const BASE = process.argv[2];
const EMAIL = process.argv[3];
const RUNS = parseInt(process.argv[4] || '3', 10);
const OUT = process.argv[5] || null;

// Ground truth from grafikbac2026.pdf (бакалаври денна 2026/2027), all 24 ОПП rows agree.
const QUESTIONS = [
  { q: 'Коли зимова екзаменаційна сесія 2026/2027 для бакалаврів денної форми навчання?', kind: 'dates', expect: ['11 січня 2027', '31 січня 2027'] },
  { q: 'Коли літня сесія 2026/2027 у НУЛП для бакалаврів денної форми?', kind: 'dates', expect: ['31 травня 2027', '20 червня 2027'] },
  { q: 'Коли канікули після зимової сесії 2026/2027?', kind: 'dates', expect: ['1 лютого 2027', '14 лютого 2027'] },
  { q: 'Коли зимові канікули 2026/2027 (до сесії)?', kind: 'dates', expect: ['21 грудня 2026', '10 січня 2027'] },
  { q: 'Коли починається осінній семестр 2026/2027?', kind: 'dates', expect: ['7 вересня 2026'] },
  { q: 'Де дивитися розклад занять студенту НУЛП?', kind: 'prose', expect: ['student.lpnu.ua'] },
  { q: 'Які документи потрібні для поселення в гуртожиток?', kind: 'prose', expectAny: ['заяв', 'паспорт', 'оригінал'] },
];

async function main() {
  // OTP login (dev/preview: devCode returned when mail not configured)
  let r = await fetch(`${BASE}/auth/request-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL }) });
  let d = await r.json();
  if (!d.devCode) { console.error('no devCode', d); process.exit(1); }
  r = await fetch(`${BASE}/auth/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, code: d.devCode }) });
  d = await r.json();
  if (!d.sessionToken) { console.error('no token', d); process.exit(1); }
  const token = d.sessionToken;
  console.log('authenticated as', d.email);

  const results = [];
  for (const item of QUESTIONS) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      try {
        const res = await fetch(`${BASE}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ message: item.q, history: [] }),
        });
        const j = await res.json();
        const answer = typeof j === 'string' ? j : (j.answer ?? JSON.stringify(j));
        runs.push(answer);
      } catch (e) { runs.push('ERROR: ' + e.message); }
      await new Promise((res) => setTimeout(res, 700)); // stay under rate limit
    }
    // score: date questions need ALL expect strings (or dd.mm variant); prose needs any
    const scoreRun = (a) => {
      if (a.startsWith('ERROR')) return false;
      const norm = a.toLowerCase();
      const dateAlt = (s) => { const m = s.match(/(\d+) (\w+) (\d{4})/); if (!m) return []; const mm = { січня: '01', лютого: '02', березня: '03', квітня: '04', травня: '05', червня: '06', липня: '07', серпня: '08', вересня: '09', жовтня: '10', листопада: '11', грудня: '12' }[m[2]]; return m ? [`${m[1]} ${m[2]}`, `${String(m[1]).padStart(2, '0')}.${mm}.${m[3]}`, `${m[1]}.${mm}.${m[3]}`] : []; };
      if (item.kind === 'dates') return item.expect.every((e) => { const alts = [e.toLowerCase(), ...dateAlt(e)]; return alts.some((x) => norm.includes(x)); });
      return (item.expectAny || item.expect).some((e) => norm.includes(e.toLowerCase()));
    };
    const scores = runs.map(scoreRun);
    results.push({ q: item.q, kind: item.kind, expect: item.expect, expectAny: item.expectAny, scores, pass: scores.filter(Boolean).length, runs: RUNS, answers: runs });
    console.log(`${scores.map((s) => (s ? 'PASS' : 'fail')).join(' ')}  ${item.q}`);
  }
  const totalPass = results.reduce((a, r) => a + r.pass, 0);
  const total = results.reduce((a, r) => a + r.runs, 0);
  console.log(`\nTOTAL: ${totalPass}/${total} runs passed`);
  if (OUT) writeFileSync(OUT, JSON.stringify({ base: BASE, runs: RUNS, totalPass, total, results }, null, 2));
}
main();

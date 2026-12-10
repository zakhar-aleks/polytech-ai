// Filter unit tests: URL allowlist + secret redaction (src/filter.ts).
// Run: node website/cloudflare/worker/test/filter.mjs   (bundles src via esbuild first)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
execFileSync('npx', ['esbuild', 'src/filter.ts', '--bundle', '--format=esm', '--outfile=/tmp/filter.test.mjs'], { cwd: root, stdio: 'pipe' });
const { sanitizeAnswer } = await import('/tmp/filter.test.mjs');

let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) { pass++; } else { fail++; console.log('FAIL:', name); } };
const urls = (s) => (s.match(/https?:\/\/[^\s<>"')]+/g) || []);

// 1. Allowed hosts survive (lpnu.ua + subdomains, algotester).
{
  const a = 'Дивись [НТБ](https://library.lpnu.ua) та [lpnu](https://lpnu.ua/announcement) і [Algotester](https://algotester.com) + www.algotester.com';
  const r = sanitizeAnswer(a);
  t('lpnu subdomain kept', r.answer.includes('https://library.lpnu.ua'));
  t('lpnu kept', r.answer.includes('https://lpnu.ua/announcement'));
  t('algotester kept', r.answer.includes('https://algotester.com'));
  t('www.algotester kept', r.answer.includes('www.algotester.com'));
  t('nothing dropped', r.droppedHosts.length === 0);
}

// 2. Forbidden sites: markdown link construct dropped entirely, bare URL dropped.
{
  const a = 'Тренуйся на [Codeforces](https://codeforces.com/problemset) або https://e-maxx.ru/algo + https://habr.com/ru/post/1/';
  const r = sanitizeAnswer(a);
  t('codeforces md link gone', !r.answer.includes('https://codeforces.com'));
  t('codeforces label kept as text', r.answer.includes('Codeforces'));
  t('habr bare url gone', !r.answer.includes('habr.com'));
  t('hosts reported', r.droppedHosts.includes('codeforces.com') && r.droppedHosts.includes('e-maxx.ru'));
  t('no urls left', urls(r.answer).length === 0);
}

// 3. Lookalike domains must NOT pass.
{
  const a = 'https://lpnu.com.ua https://fakelpnu.ua.evil.com https://algotester.com.evil.io';
  const r = sanitizeAnswer(a);
  t('lookalike lpnu dropped', !r.answer.includes('lpnu.com.ua'));
  t('subdomain-spoof dropped', !r.answer.includes('evil.com'));
  t('suffix-spoof algotester dropped', r.droppedHosts.length === 3);
}

// 4. Fenced code blocks are never touched — even with a URL inside.
{
  const a = 'Приклад:\n```cpp\n// see https://example.com/library\n#include <iostream>\nint main() { return 0; }\n```\nЗвернись до https://student.lpnu.ua';
  const r = sanitizeAnswer(a);
  t('code fence intact', r.answer.includes('// see https://example.com/library'));
  t('code intact', r.answer.includes('#include <iostream>'));
  t('allowed url outside code kept', r.answer.includes('https://student.lpnu.ua'));
  t('no host reported for code', r.droppedHosts.length === 0);
}

// 5. Secrets are redacted, normal text is not.
{
  const a = 'Ключ sk-ABCDEF1234567890abcdef і токен ghp_AbCdEf1234567890AbCdEf123456789012 не показуй, а звичайні слова sk-short ні.';
  const r = sanitizeAnswer(a);
  t('sk- key redacted', !r.answer.includes('sk-ABCDEF'));
  t('ghp_ token redacted', !r.answer.includes('ghp_AbCdEf'));
  t('redaction counted', r.redactedSecrets === 2);
  t('short sk- untouched', r.answer.includes('sk-short'));
}

// 6. Mixed real-world case: answer that slipped through before.
{
  const a = 'Розв' + "'" + 'язуйте задачі на **Algotester** та **Codeforces** ([тут](https://codeforces.com)). Документи: [наказ](https://lpnu.ua/nakaz) і [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110).';
  const r = sanitizeAnswer(a);
  t('codeforces link construct gone', !r.answer.includes('https://codeforces.com'));
  t('codeforces label kept', r.answer.includes('тут'));
  t('rfc label kept as plain text', r.answer.includes('RFC 9110') && !r.answer.includes('rfc-editor'));
  t('lpnu nakaz kept', r.answer.includes('https://lpnu.ua/nakaz'));
  t('codeforces + rfc dropped', JSON.stringify(r.droppedHosts) === '["codeforces.com","www.rfc-editor.org"]');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

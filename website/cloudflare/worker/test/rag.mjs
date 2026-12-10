// Retrieval unit tests: recency-aware ranking + dated chunks in the real index.
// Run: node website/cloudflare/worker/test/rag.mjs   (bundles src via esbuild first)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
execFileSync('npx', ['esbuild', 'src/rag.ts', '--bundle', '--format=esm', '--platform=node', '--outfile=/tmp/rag.test.mjs'], { cwd: root, stdio: 'pipe' });
const { search } = await import('/tmp/rag.test.mjs');

let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) { pass++; } else { fail++; console.log('FAIL:', name); } };

// 1. Real bundled index: every chunk must carry an `updated` date now.
{
  const idx = JSON.parse(readFileSync(join(root, 'src/polytech-index.json'), 'utf8'));
  const dated = idx.chunks.filter((c) => c.updated).length;
  t(`all chunks dated (${dated}/${idx.chunks.length})`, dated === idx.chunks.length);
  t('dates parse as ISO', idx.chunks.every((c) => !Number.isNaN(Date.parse(c.updated))));
}

// 2. Synthetic index: identical text, one chunk fresh, one from 2020 —
//    the fresh chunk must rank first (similarity identical → recency breaks the tie).
{
  const today = new Date().toISOString().slice(0, 10);
  const mk = (id, updated) => ({
    chunk_id: id, doc_id: id, title: 'Стипендія', heading: '', lang: 'uk', topics: [], sources: [],
    text:
      id === 'fresh-doc'
        ? 'Підвищена академічна стипендія призначається за високі успіхи у навчанні та наукову діяльність'
        : 'Академічна стипендія призначається за високі успіхи у навчанні згідно з наказом',
    has_table: false, quality: 1, page: 0, updated,
    vectors: {},
  });
  const ch1 = mk('fresh-doc', today);
  const ch2 = mk('old-doc', '2020-01-01');
  const index = {
    chunks: [ch1, ch2],
    vectors: { 'fresh-doc': {}, 'old-doc': {} },
    df: {}, avgdl: 12, n_docs: 2,
  };
  const hits = search(index, 'як отримати академічну стипендію за високі успіхи', 6);
  t('both synthetic hits returned', hits.length === 2);
  t('fresh chunk ranks first', hits[0] && hits[0].doc_id === 'fresh-doc');
  t('fresh strictly above old', hits.length === 2 && hits[0].score > hits[1].score);
}

// 3. Undated chunks must NOT be punished: identical text, one dated today, one
//    undated — undated keeps base score, still retrievable.
{
  const today = new Date().toISOString().slice(0, 10);
  const text = 'Гуртожиток студмістечка НУЛП поселення';
  const mk = (id, updated) => ({
    chunk_id: id, doc_id: id, title: 'Гуртожитки', heading: '', lang: 'uk', topics: [], sources: [],
    text: id === 'dated' ? text + ' за нового регламенту' : text + ' заява документи',
    has_table: false, quality: 1, page: 0, updated,
  });
  const index = {
    chunks: [mk('dated', today), mk('undated', '')],
    vectors: { dated: {}, undated: {} },
    df: {}, avgdl: 8, n_docs: 2,
  };
  const hits = search(index, 'поселення в гуртожиток', 6);
  t('undated chunk still retrieved', hits.some((h) => h.doc_id === 'undated'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

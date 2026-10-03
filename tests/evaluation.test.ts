import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { DocumentStore } from '../src/documents.js';
import { Searcher } from '../src/ranking.js';
import { documents, queries, NOW } from './evaluation/fixtures.js';
import { metrics } from './evaluation/metrics.js';

test('quality metrics count duplicate groups once and measure rank position', () => {
  const judged = { id: 'metric-check', query: 'unused', grades: { a: 3, b: 3, c: 1 }, groups: { a: 'same', b: 'same' } };
  const perfect = metrics([{ url: 'a', host: 'one.net' }, { url: 'c', host: 'two.org' }], judged);
  assert.equal(perfect.ndcg10, 1); assert.equal(perfect.mrr10, 1); assert.equal(perfect.recall10, 1); assert.equal(perfect.duplicateRate10, 0);
  const copied = metrics([{ url: 'a', host: 'one.net' }, { url: 'b', host: 'one.net' }, { url: 'c', host: 'two.org' }], judged);
  assert.ok(copied.ndcg10 < 1); assert.equal(copied.duplicateRate10, 1 / 3); assert.equal(copied.distinctDomains10, 2);
});

test('the judged synthetic set keeps relevant answers first, suppresses copies and finds scoped pages', () => {
  for (const q of queries) {
    const db = openDatabase(':memory:');
    try {
      const store = new DocumentStore(db); const searcher = new Searcher(store, () => NOW);
      for (const doc of q.documents ?? documents) store.upsert(doc);
      const result = metrics(searcher.search(q.query).hits, q);
      assert.equal(result.mrr10, 1, q.id); assert.equal(result.recall10, 1, q.id); assert.equal(result.duplicateRate10, 0, q.id);
      assert.ok(result.ndcg10 >= 0.95, `${q.id}: ${result.ndcg10}`);
    } finally { db.close(); }
  }
});

import { openDatabase } from '../../src/db.js';
import { DocumentStore } from '../../src/documents.js';
import { Searcher } from '../../src/ranking.js';
import { documents, queries, NOW } from './fixtures.js';
import { average, metrics } from './metrics.js';

const rows = queries.map(q => {
  const db = openDatabase(':memory:');
  try {
    const store = new DocumentStore(db); const searcher = new Searcher(store, () => NOW);
    for (const doc of q.documents ?? documents) store.upsert(doc);
    return { id: q.id, ...metrics(searcher.search(q.query).hits, q) };
  } finally { db.close(); }
});
console.log(JSON.stringify({ corpus: 'hand-authored synthetic fixtures', queries: rows.length, averages: average(rows), cases: rows }, null, 2));

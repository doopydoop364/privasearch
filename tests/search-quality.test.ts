import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, SCHEMA_VERSION } from '../src/db.js';
import { DocumentStore } from '../src/documents.js';
import type { DocumentInput } from '../src/documents.js';
import { Searcher, relevanceScale } from '../src/ranking.js';
import { DemandPlanner } from '../src/demand.js';
import { Frontier } from '../src/frontier.js';
import { Crawler } from '../src/driver.js';
import { FakeTransport, pageResult } from '../src/privanet/fake-transport.js';
import { contextSource, discover } from '../src/discovery.js';
import { parseQuery } from '../src/query.js';
import { urlKey } from '../src/url.js';
import { createSearchServer } from '../src/server.js';

const NOW = 1_900_000_000_000; const MIN = 60000;
const article = Array.from({ length: 180 }, (_, i) => `word${i}`).join(' ');
const doc = (url: string, title: string, text: string, extra: Partial<DocumentInput> = {}): DocumentInput => ({
  urlKey: urlKey(url), url, finalUrl: url, title, description: '', text, language: 'en', canonicalUrl: null,
  contentSha256: createHash('sha256').update(title).update(text).digest('hex'), fetchedAt: NOW, httpStatus: 200, ...extra,
});
function setup() {
  const db = openDatabase(':memory:'); const documents = new DocumentStore(db);
  return { db, documents, searcher: new Searcher(documents, () => NOW) };
}

test('common-term BM25 values remain meaningful and stronger text matches retain more relevance', t => {
  const r = setup(); t.after(() => r.db.close());
  r.documents.upsert(doc('https://one.example/a', 'Notes', 'tomato soil water seeds sunshine'));
  r.documents.upsert(doc('https://two.example/b', 'Notes', 'tomato tomato tomato soil water'));
  const raw = r.documents.candidates('tomato', 'AND', 10);
  assert.ok(raw.every(c => -c.ftsScore < 0.0001));
  const hits = r.searcher.search('tomato').hits;
  assert.ok(hits.every(h => h.signals.relevance > 0.2));
  assert.equal(hits[0]?.url, 'https://two.example/b');
  assert.ok(hits[0]!.signals.relevance > hits[1]!.signals.relevance);
  assert.equal(relevanceScale([]), 1); assert.equal(relevanceScale([{ ftsScore: 0 }]), 1);
  assert.equal(relevanceScale([{ ftsScore: -2 }, { ftsScore: -4 }]), 3);
});

test('subdomains share a diversity budget and private-suffix tenants stay independent', t => {
  const r = setup(); t.after(() => r.db.close());
  for (const h of ['a.big.org', 'b.big.org', 'c.big.org', 'other.net', 'alice.github.io', 'bob.github.io'])
    r.documents.upsert(doc(`https://${h}/guide`, 'Kayak guide', `Kayak guide for rivers ${h}`));
  const hits = r.searcher.search('kayak guide').hits;
  const big = hits.filter(h => h.host.endsWith('big.org'));
  assert.ok(big[0]!.score > big[1]!.score && big[1]!.score > big[2]!.score);
  assert.ok(hits.findIndex(h => h.host === 'other.net') < hits.findIndex(h => h.host === big[1]!.host));
  const tenants = hits.filter(h => h.host.endsWith('github.io'));
  assert.equal(tenants[0]!.score, tenants[1]!.score);
});

test('site filters match hostname boundaries before candidate limits and disable domain discount only for scoped queries', t => {
  const r = setup(); t.after(() => r.db.close());
  for (let i = 0; i < 305; i++) r.documents.upsert(doc(`https://noise.net/${i}`, 'Kayak guide', `kayak guide ${i}`));
  for (const h of ['big.org', 'docs.big.org', 'evilbig.org', 'big.org.attacker.net']) r.documents.upsert(doc(`https://${h}/p`, 'Kayak guide', `kayak guide for ${h}`));
  const scoped = r.searcher.search('kayak guide site:BIG.ORG');
  assert.equal(scoped.total, 2);
  assert.deepEqual(new Set(scoped.hits.map(h => h.host)), new Set(['big.org', 'docs.big.org']));
  assert.equal(scoped.terms, 2);
  assert.equal(r.searcher.search('site:big.org').terms, 0);
  assert.deepEqual(parseQuery('kayak site:bad.org/escape'), { text: 'kayak site:bad.org/escape' });
});

test('phrases respect token and field boundaries, original word order and repeated words', t => {
  const r = setup(); t.after(() => r.db.close());
  r.documents.upsert(doc('https://a.example/p', 'Rust', 'language notes', { description: 'programming' }));
  assert.equal(r.searcher.search('rust programming language').hits[0]?.signals.phraseMatch, false);
  r.documents.upsert(doc('https://b.example/p', 'Quotes', 'to be or not to be'));
  r.documents.upsert(doc('https://c.example/p', 'Quotes', 'to be or not'));
  assert.equal(r.searcher.search('to be or not to be').hits.find(h => h.host === 'b.example')?.signals.phraseMatch, true);
  assert.equal(r.searcher.search('to be or not to be').hits.find(h => h.host === 'c.example')?.signals.phraseMatch, false);
  r.documents.upsert(doc('https://d.example/p', 'Rust guide', 'crust programming language'));
  assert.equal(r.searcher.search('rust programming language').hits.find(h => h.host === 'd.example')?.signals.phraseMatch, false);
});

test('snippets select multiple whole query terms and preserve offsets for diacritics', t => {
  const r = setup(); t.after(() => r.db.close());
  r.documents.upsert(doc('https://snippet.example/p', 'Notes', `café ${'filler '.repeat(60)}CAFÉ brewing temperatures and water quality ${'tail '.repeat(60)}`));
  const hit = r.searcher.search('cafe brewing water').hits[0]!;
  assert.match(hit.snippet, /CAFÉ brewing/); assert.match(hit.snippet, /water/); assert.ok(hit.snippet.length <= 260);
  r.documents.upsert(doc('https://boundary.example/p', 'Rust', `${'crust '.repeat(60)}rust is here`));
  assert.match(r.searcher.search('rust').hits.find(h => h.host === 'boundary.example')!.snippet, /rust is here/);
});

test('near-duplicates with small timestamp changes are suppressed, counted and recovered when the original changes or disappears', t => {
  const r = setup(); t.after(() => r.db.close());
  const a = doc('https://a.example/p', 'Garden handbook', `${article} Updated 2026 10 02`);
  const b = doc('https://b.example/p', 'Garden handbook', `${article} Updated 2026 10 03`);
  r.documents.upsert(a); assert.equal(r.documents.upsert(b).duplicateOf, a.urlKey);
  assert.deepEqual(r.documents.count(), { documents: 2, indexed: 1, duplicates: 1 });
  r.documents.upsert(doc(a.url, a.title, 'replacement content about flowers'));
  assert.equal(r.documents.get(b.urlKey)?.duplicateOf, null);
  assert.equal(r.searcher.search('word100').total, 1);
  r.documents.upsert(doc('https://c.example/p', b.title, `${article} Updated 2026 10 04`));
  r.documents.remove(b.urlKey);
  assert.equal(r.searcher.search('word100').hits[0]?.host, 'c.example');
  assert.equal(r.db.prepare('SELECT 1 FROM document_fingerprints WHERE url_key=?').get(b.urlKey), undefined);
});

test('short pages, different titles and substantially different content are retained', t => {
  const r = setup(); t.after(() => r.db.close());
  r.documents.upsert(doc('https://a.example/p', 'Release 1', 'short release notes version 1'));
  r.documents.upsert(doc('https://b.example/p', 'Release 2', 'short release notes version 2'));
  r.documents.upsert(doc('https://c.example/p', 'Book alpha', article));
  r.documents.upsert(doc('https://d.example/p', 'Book beta', article + ' end'));
  r.documents.upsert(doc('https://e.example/p', 'Book alpha', article.replace(/word1\d\d/g, s => `changed${s}`)));
  assert.equal(r.documents.count().indexed, 5);
});

test('upgrading v4 adds quality metadata transactionally and fingerprint backfill resumes after a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'privasearch-quality-'));
  try {
    const path = join(dir, 'index.sqlite'); let db = openDatabase(path); let documents = new DocumentStore(db);
    for (let i = 0; i < 3; i++) documents.upsert(doc(`https://h${i}.example/p`, `Handbook ${i}`, `${article} edition ${i}`, { canonicalUrl: null }));
    db.exec(`DROP TABLE demand_candidates; DROP TABLE demand_domain_outcomes; DROP TABLE document_fingerprints;
      ALTER TABLE queries DROP COLUMN no_progress_rounds; ALTER TABLE queries DROP COLUMN round_strong; PRAGMA user_version=4;`);
    db.close(); db = openDatabase(path); documents = new DocumentStore(db);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
    assert.equal(documents.count().documents, 3);
    assert.equal(documents.backfillFingerprints(1), 1); db.close();
    db = openDatabase(path); documents = new DocumentStore(db);
    assert.equal(documents.backfillFingerprints(1), 1); assert.equal(documents.backfillFingerprints(10), 1); assert.equal(documents.backfillFingerprints(), 0);
    assert.equal(db.prepare('SELECT COUNT(DISTINCT url_key) AS n FROM document_fingerprints').get()?.n, 3);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('page context discovers opaque pending URLs, with bounded fanout, site scope and domain caps', t => {
  const r = setup(); t.after(() => r.db.close()); const frontier = new Frontier(r.db);
  const hub = doc('https://docs.example.org/guide', 'Composting handbook', 'composting soil and garden advice'); r.documents.upsert(hub);
  const urls = ['https://docs.example.org/102', 'https://docs.example.org/103', 'https://docs.example.org/104', 'https://other.net/105'];
  r.documents.setLinks(hub.urlKey, 'docs.example.org', urls.map(url => ({ key: urlKey(url), url, host: new URL(url).hostname })));
  frontier.add(urls[0]!, { queue: 'PUBLIC' }, NOW);
  const context = { db: r.db, documents: r.documents, terms: ['composting'], hits: [], limit: 12 };
  assert.ok(contextSource(context).includes(urls[0]!)); assert.equal(contextSource(context).length, 3);
  const scoped = discover([contextSource], { ...context, site: 'example.org' });
  assert.equal(scoped.length, 2); assert.ok(scoped.every(url => new URL(url).hostname.endsWith('example.org')));
});

test('completed useful demand crawls reset failure backoff; duplicates and irrelevant pages do not', async t => {
  const r = setup(); t.after(() => r.db.close()); let now = NOW;
  const frontier = new Frontier(r.db, { hostDelayMs: 0 });
  let candidate = 'https://bad.example/1';
  const planner = new DemandPlanner(r.db, frontier, r.documents, { clock: () => now, sources: [() => [candidate]], maxCandidates: 1 });
  const search = () => planner.consider('composting soil', r.searcher.search('composting soil'));
  const transport = new FakeTransport(input => pageResult(input.url, now, { title: 'Unrelated content', text: 'An unrelated page about music with enough useful prose to count as a real page.' }));
  const crawler = new Crawler({ frontier, documents: r.documents, transport, clock: () => now });
  assert.equal(search().state, 'scheduled'); await crawler.runOnce();
  now += 31 * MIN; assert.equal(search().state, 'cooldown');
  assert.equal(planner.stats().completed, 1); assert.equal(planner.stats().useful, 0);
  now += 30 * MIN; candidate = 'https://good.example/2'; assert.equal(search().state, 'scheduled');
  const good = new Crawler({ frontier, documents: r.documents, transport: new FakeTransport(input => pageResult(input.url, now, { title: 'Composting soil guide', text: 'Composting soil improves a garden. Here is useful advice on composting soil and keeping the garden productive.' })), clock: () => now });
  await good.runOnce(); now += 31 * MIN; candidate = 'https://next.example/3';
  assert.equal(search().state, 'scheduled'); // productive work restored the base 30 minute wait
  assert.equal(planner.stats().usefulPer100, 50);
  assert.equal(r.db.prepare('SELECT no_progress_rounds FROM queries').get()?.no_progress_rounds, 0);
  assert.equal(planner.queryKey('composting soil site:good.example'), planner.queryKey('soil composting site:GOOD.EXAMPLE'));
  assert.notEqual(planner.queryKey('composting soil'), planner.queryKey('composting soil site:good.example'));
  planner.prune({ maxRows: 0 });
  assert.equal(r.db.prepare('SELECT COUNT(*) AS n FROM demand_candidates').get()?.n, 0);
  assert.equal(r.db.prepare('SELECT COUNT(*) AS n FROM demand_domain_outcomes').get()?.n, 0);
});

test('pending and in-flight demand work never increases backoff or causes another discovery pass', t => {
  const r = setup(); t.after(() => r.db.close()); let now = NOW; let calls = 0;
  const frontier = new Frontier(r.db, { hostDelayMs: 0 });
  const planner = new DemandPlanner(r.db, frontier, r.documents, { clock: () => now, sources: [() => { calls++; return ['https://pending.example/p']; }] });
  const search = () => planner.consider('composting soil', r.searcher.search('composting soil'));
  search(); now += 31 * MIN; assert.equal(search().state, 'scheduled');
  frontier.lease(now, 1); now += 24 * 60 * MIN; assert.equal(search().state, 'scheduled');
  assert.equal(calls, 1); assert.equal(r.db.prepare('SELECT no_progress_rounds FROM queries').get()?.no_progress_rounds, 0);
});

test('local candidate admission respects the global demand budget even mid-round', t => {
  const r = setup(); t.after(() => r.db.close()); const frontier = new Frontier(r.db);
  frontier.add('https://already.example/p', { queue: 'DEMAND' }, NOW);
  const planner = new DemandPlanner(r.db, frontier, r.documents, { clock: () => NOW, maxPendingDemand: 2, sources: [() => ['https://one.net/p', 'https://two.net/p', 'https://three.net/p']] });
  planner.consider('composting', r.searcher.search('composting'));
  assert.equal(frontier.pendingDemand(), 2);
});

test('a fetched duplicate counts as unproductive demand work even when its original matches the query', async t => {
  const r = setup(); t.after(() => r.db.close()); let now = NOW;
  const original = doc('https://original.example/p', 'Composting soil', 'Composting soil produces healthy gardens. This guide explains composting soil and keeping a garden productive.');
  r.documents.upsert(original);
  const frontier = new Frontier(r.db, { hostDelayMs: 0 });
  const planner = new DemandPlanner(r.db, frontier, r.documents, { clock: () => now, sources: [() => ['https://copy.example/p']] });
  const search = () => planner.consider('composting soil', r.searcher.search('composting soil'));
  assert.equal(search().state, 'scheduled');
  const crawler = new Crawler({ frontier, documents: r.documents, clock: () => now,
    transport: new FakeTransport(input => pageResult(input.url, now, { title: original.title, text: original.text }, { contentSha256: original.contentSha256 })) });
  const pass = await crawler.runOnce(); assert.equal(pass.duplicates, 1);
  now += 31 * MIN; assert.equal(search().state, 'cooldown');
  assert.equal(planner.stats().useful, 0); assert.equal(planner.stats().completed, 1);
  assert.equal(r.db.prepare(`SELECT duplicates FROM domains WHERE domain='copy.example'`).get()?.duplicates, 1);
});

test('demand candidate selection rewards productive domains and reserves room for new ones', t => {
  const r = setup(); t.after(() => r.db.close()); const frontier = new Frontier(r.db);
  const planner = new DemandPlanner(r.db, frontier, r.documents, { clock: () => NOW, maxCandidates: 2,
    sources: [() => ['https://bad.net/1', 'https://good.net/1', 'https://new.net/1']] });
  const key = planner.queryKey('composting soil');
  r.db.prepare('INSERT INTO queries (qkey,first_seen,last_seen) VALUES (?,?,?)').run(key, NOW, NOW);
  const put = r.db.prepare('INSERT INTO demand_domain_outcomes (qkey,domain,attempts,useful) VALUES (?,?,?,?)');
  put.run(key, 'bad.net', 10, 0); put.run(key, 'good.net', 10, 8);
  planner.consider('composting soil', r.searcher.search('composting soil'));
  assert.equal(frontier.getByUrl('https://bad.net/1'), undefined);
  assert.equal(frontier.getByUrl('https://good.net/1')?.queue, 'DEMAND'); assert.equal(frontier.getByUrl('https://new.net/1')?.queue, 'DEMAND');
});

test('a failed quality migration preserves schema v4 and existing pages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'privasearch-quality-rollback-'));
  try {
    const path = join(dir, 'index.sqlite'); let db = openDatabase(path); const documents = new DocumentStore(db);
    documents.upsert(doc('https://saved.example/p', 'Saved page', 'persistent useful content'));
    db.exec(`DROP TABLE demand_candidates; DROP TABLE demand_domain_outcomes; DROP TABLE document_fingerprints;
      ALTER TABLE queries DROP COLUMN no_progress_rounds; ALTER TABLE queries DROP COLUMN round_strong;
      CREATE TABLE document_fingerprints (x INTEGER); PRAGMA user_version=4;`); db.close();
    assert.throws(() => openDatabase(path));
    // Read the failed upgrade without invoking initSchema again.
    db = new DatabaseSync(path);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 4);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM documents').get()?.n, 1);
    const cols = db.prepare('PRAGMA table_info(queries)').all(); assert.ok(!cols.some(c => c.name === 'no_progress_rounds'));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the search HTTP handler integrates site constraints, demand state and aggregate counters without exposing query metadata', t => {
  const r = setup(); t.after(() => r.db.close()); const frontier = new Frontier(r.db);
  r.documents.upsert(doc('https://docs.big.org/p', 'Kayak guide', 'kayak river guidance'));
  r.documents.upsert(doc('https://other.net/p', 'Kayak guide', 'kayak other river guidance'));
  const planner = new DemandPlanner(r.db, frontier, r.documents, { clock: () => NOW, sources: [() => ['https://docs.big.org/102', 'https://other.net/103']] });
  const server = createSearchServer({ documents: r.documents, searcher: r.searcher, planner, frontier, clock: () => NOW });
  const request = (url: string) => {
    let status = 0; let raw = '';
    server.emit('request', { method: 'GET', url, headers: {} }, { writeHead(s: number) { status = s; }, end(body: string) { raw = body; } });
    return { status, body: JSON.parse(raw) as { hits: Array<{ host: string }>; crawl: { state: string }; demand: { completed: number; usefulPer100: number } } };
  };
  const search = request('/search?q=kayak%20site%3Abig.org'); assert.equal(search.status, 200);
  assert.deepEqual(search.body.hits.map(h => h.host), ['docs.big.org']); assert.equal(search.body.crawl.state, 'scheduled');
  assert.equal(frontier.getByUrl('https://other.net/103'), undefined);
  const status = request('/status'); assert.equal(status.body.demand.completed, 0); assert.equal(status.body.demand.usefulPer100, 0);
  assert.equal(JSON.stringify(status.body).includes('kayak'), false);
});

test('demand outcome keys use the operator tracking-parameter policy consistently with the frontier', t => {
  const r = setup(); t.after(() => r.db.close()); const frontier = new Frontier(r.db, { trackingParams: ['campaign'] });
  const planner = new DemandPlanner(r.db, frontier, r.documents, { clock: () => NOW, sources: [() => ['https://docs.example/p?campaign=test', 'https://docs.example/p?campaign=other']] });
  const crawl = planner.consider('composting soil', r.searcher.search('composting soil')); assert.equal(crawl.candidates, 1);
  const pending = frontier.getByUrl('https://docs.example/p?campaign=other'); assert.ok(pending);
  assert.equal(pending.url, 'https://docs.example/p');
  assert.equal(r.db.prepare('SELECT url_key FROM demand_candidates').get()?.url_key, urlKey(pending.url));
});

test('a large near-duplicate group stays searchable once and recovers when its original is removed', t => {
  const r = setup(); t.after(() => r.db.close());
  const original = doc('https://original.net/p', 'Garden handbook', `${article} revision zero`); r.documents.upsert(original);
  for (let i = 0; i < 100; i++) {
    const copy = doc(`https://mirror${i}.net/p`, original.title, `${article} revision ${i}`);
    assert.equal(r.documents.upsert(copy).duplicateOf, original.urlKey);
  }
  assert.deepEqual(r.documents.count(), { documents: 101, indexed: 1, duplicates: 100 });
  assert.equal(r.searcher.search('word100').total, 1);
  r.documents.remove(original.urlKey);
  assert.deepEqual(r.documents.count(), { documents: 100, indexed: 1, duplicates: 99 });
  assert.equal(r.searcher.search('word100').total, 1);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSchema, openDatabase, SCHEMA_VERSION, rebuildCounters } from '../src/db.js';
import { parseServiceConfig, ConfigError } from '../src/service-config.js';
import { Frontier } from '../src/frontier.js';
import { DocumentStore } from '../src/documents.js';
import { createSearchServer } from '../src/server.js';
import { outcomeResult, pageResult } from '../src/privanet/fake-transport.js';
import { TransportError } from '../src/privanet/transport.js';
import { rig } from './helpers.js';
import { lowYieldSimulation } from './sim/low-yield.js';

const at = 1_000_000_000;
const options = { hostDelayMs: 0, backoffBaseMs: 1, lowYieldMinSamples: 4, domainCooldownMs: 1000, domainMaxCooldownMs: 8000 };
function badEvidence(f: Frontier, key: string, now = at) { for (let i = 0; i < 4; i++) f.recordPage(key, 'error', now, true); }

test('adaptive policy environment settings are validated with the correct setting names', () => {
  const config = parseServiceConfig({ PRIVASEARCH_INITIAL_PENDING_PER_DOMAIN: '32', PRIVASEARCH_LOW_YIELD_MIN_SAMPLES: '4', PRIVASEARCH_DOMAIN_COOLDOWN_MS: '1000', PRIVASEARCH_DOMAIN_MAX_COOLDOWN_MS: '8000' });
  assert.equal(config.frontier.initialPendingPerDomain, 32);
  assert.throws(() => parseServiceConfig({ PRIVASEARCH_DOMAIN_COOLDOWN_MS: '2000', PRIVASEARCH_DOMAIN_MAX_COOLDOWN_MS: '1000' }), error => error instanceof ConfigError && error.names.includes('PRIVASEARCH_DOMAIN_MAX_COOLDOWN_MS'));
});

test('unproven domains have a shared probation budget; success earns more room; one failure does not suppress', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db, options);
  for (let i = 0; i < 64; i++) assert.equal(f.add(`https://${i % 2 ? 'www.' : ''}social.test/${i}`, { queue: 'PUBLIC', source: 'discovered' }, at), 'ADDED');
  assert.equal(f.add('https://m.social.test/overflow', { queue: 'PUBLIC', source: 'discovered' }, at), 'DOMAIN_BUDGET');
  const key = f.getByUrl('https://social.test/0')!.url_key;
  f.recordPage(key, 'error', at);
  assert.equal(f.domainMetrics(at)[0]!.state, 'active');
  f.recordPage(key, 'useful', at);
  assert.equal(f.add('https://m.social.test/earned', { queue: 'PUBLIC', source: 'discovered' }, at), 'ADDED');
  db.close();
});

test('suppression trims a legacy backlog, protects explicit work, and still leases productive domains and demand', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db, { ...options, initialPendingPerDomain: 3000 });
  f.add('https://social.test/', { queue: 'PUBLIC', source: 'seed' }, at);
  for (let i = 0; i < 2000; i++) f.add(`https://www.social.test/${i}`, { queue: 'PUBLIC', source: 'discovered' }, at);
  f.add('https://social.test/asked', { queue: 'DEMAND', source: 'demand' }, at);
  f.add('https://social.test/redirected', { queue: 'PUBLIC', source: 'redirect' }, at);
  badEvidence(f, f.getByUrl('https://social.test/')!.url_key);
  assert.equal(f.stats().PENDING, 11);
  assert.equal(f.domainMetrics(at)[0]!.admitted, 2003); // pruning cannot erase admission history // 8 discovery + seed + demand + redirect
  assert.equal(f.add('https://m.social.test/new', { queue: 'PUBLIC', source: 'discovered' }, at), 'DOMAIN_COOLDOWN');
  assert.equal(f.add('https://m.social.test/redir', { queue: 'PUBLIC', source: 'redirect' }, at), 'DOMAIN_COOLDOWN');
  f.add('https://news.test/', { queue: 'PUBLIC', source: 'seed' }, at);
  const leases = f.lease(at, 8);
  assert.deepEqual(leases.map(l => l.url).sort(), ['https://news.test/', 'https://social.test/asked']);
  const before = f.stats(); rebuildCounters(db); assert.deepEqual(f.stats(), before);
  db.close();
});

test('cooldown persists through restart; only one public recovery probe across subdomains; success restores admission', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ps-cooldown-')); const path = join(dir, 'crawl.sqlite');
  try {
    let db = openDatabase(path); let f = new Frontier(db, options);
    f.add('https://social.test/', { queue: 'PUBLIC', source: 'seed' }, at);
    f.add('https://www.social.test/', { queue: 'PUBLIC', source: 'seed' }, at);
    badEvidence(f, f.getByUrl('https://social.test/')!.url_key);
    db.close(); db = openDatabase(path); f = new Frontier(db, options); f.requeueAll();
    assert.equal(f.lease(at + 999, 8).length, 0);
    const probe = f.lease(at + 1000, 8); assert.equal(probe.length, 1);
    assert.equal(f.lease(at + 1000, 8).length, 0);
    f.complete(probe[0]!.urlKey, pageResult(probe[0]!.url, at + 1000, { text: 'useful article content'.repeat(20) }), at + 1000);
    f.recordPage(probe[0]!.urlKey, 'useful', at + 1000);
    assert.equal(f.add('https://m.social.test/recovered', { queue: 'PUBLIC', source: 'discovered' }, at + 1000), 'ADDED');
    assert.equal(f.domainMetrics(at + 1000)[0]!.state, 'active'); db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('demand refresh of a completed page bypasses domain suppression but keeps the recrawl floor', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db, { ...options, recrawlMinMs: 1000 });
  const url = 'https://social.test/known'; f.add(url, { queue: 'PUBLIC', source: 'seed' }, at);
  const key = f.getByUrl(url)!.url_key;
  f.complete(key, pageResult(url, at, { text: 'A useful document with substantial content.'.repeat(5) }), at);
  badEvidence(f, key, at + 500);
  f.add(url, { queue: 'DEMAND', source: 'demand' }, at + 500);
  assert.equal(f.lease(at + 500, 1).length, 0);
  f.add(url, { queue: 'DEMAND', source: 'demand' }, at + 1000);
  const lease = f.lease(at + 1000, 1); assert.equal(lease.length, 1); assert.equal(lease[0]!.queue, 'DEMAND'); db.close();
});

test('exhausted public URLs recover on the bounded domain window instead of waiting thirty days', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db, { ...options, maxAttempts: 1 });
  const url = 'https://failed.test/'; f.add(url, { queue: 'PUBLIC', source: 'seed' }, at); const key = f.getByUrl(url)!.url_key;
  badEvidence(f, key); f.complete(key, outcomeResult('HTTP_ERROR', url, at, { httpStatus: 503 }), at);
  assert.equal(f.get(key)!.state, 'FAILED'); const until = f.get(key)!.next_at;
  assert.ok(until - at <= options.domainMaxCooldownMs);
  assert.equal(f.lease(until - 1, 8).length, 0); assert.equal(f.lease(until, 8).length, 1); db.close();
});

test('a recovery 304 restores a domain only when a useful document is actually held', async () => {
  const r = rig(input => pageResult(input.url, at, { title: 'Document', text: 'Useful document with detailed public information.'.repeat(5) }), options);
  const url = 'https://news.test/'; r.frontier.add(url, { queue: 'PUBLIC', source: 'seed' }, at); await r.crawler.runOnce();
  const key = r.frontier.getByUrl(url)!.url_key; badEvidence(r.frontier, key);
  r.frontier.complete(key, outcomeResult('NOT_MODIFIED', url, at + 1000, { httpStatus: 304 }), at + 1000);
  assert.equal(r.frontier.domainMetrics(at + 1000)[0]!.state, 'active');
  r.documents.remove(key); badEvidence(r.frontier, key, at + 2000);
  r.frontier.complete(key, outcomeResult('NOT_MODIFIED', url, at + 3000, { httpStatus: 304 }), at + 3000);
  assert.equal(r.frontier.domainMetrics(at + 3000)[0]!.state, 'cooldown'); r.db.close();
});

test('failed recovery escalates to a bounded cooldown, without a permanent blacklist', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db, options);
  f.add('https://bad.test/', { queue: 'PUBLIC', source: 'seed' }, at); const key = f.getByUrl('https://bad.test/')!.url_key;
  badEvidence(f, key);
  for (let i = 0; i < 8; i++) {
    const now = Number(db.prepare("SELECT cooldown_until FROM domain_health WHERE domain='bad.test'").get()!.cooldown_until);
    const probes = f.lease(now, 8); assert.equal(probes.length, 1);
    f.fail(probes[0]!.urlKey, now, 'JOB_FAILED');
    // Use another seed so per-URL maxAttempts is not the recovery policy under test.
    f.add(`https://h${i}.bad.test/new`, { queue: 'PUBLIC', source: 'seed' }, now);
    const until = Number(db.prepare("SELECT cooldown_until FROM domain_health WHERE domain='bad.test'").get()!.cooldown_until);
    assert.ok(until - now <= 8000); assert.ok(until > now);
  }
  db.close();
});

for (const outcome of ['ROBOTS_DISALLOWED', 'ROBOTS_UNAVAILABLE', 'BLOCKED_TARGET', 'RATE_LIMITED', 'HTTP_ERROR'] as const) {
  test(`${outcome} contributes blocked evidence and recent aggregates`, () => {
    const db = openDatabase(':memory:'); const f = new Frontier(db, options);
    for (let i = 0; i < 4; i++) {
      const url = `https://h${i}.bad.test/`; f.add(url, { queue: 'PUBLIC', source: 'seed' }, at);
      f.complete(f.getByUrl(url)!.url_key, outcomeResult(outcome, url, at, { httpStatus: 403, retryAfterSec: 1 }), at);
    }
    const metric = f.domainMetrics(at)[0]!;
    assert.equal(metric.state, 'cooldown'); assert.equal(metric.blocked_ratio, 1); assert.equal(metric.failure_ratio, 1);
    assert.equal(f.recentErrors(at).blocked, 4); assert.equal(f.recentErrors(at + 3600000).errors, 0); db.close();
  });
}

test('noindex, thin link farms, challenges, and duplicates do not replenish discovery; Core failures count, outages do not', async () => {
  for (const mode of ['noindex', 'thin', 'challenge', 'duplicate', 'duplicate_challenge', 'branded_login', 'javascript_gate', 'job_failed', 'outage']) {
    const isChallenge = mode.includes('challenge') || mode === 'branded_login' || mode === 'javascript_gate';
    const r = rig(input => {
      if (mode === 'job_failed' || mode === 'outage') throw new TransportError(mode === 'outage' ? 'UNAVAILABLE' : 'JOB_FAILED', true);
      return pageResult(input.url, at, { title: mode === 'branded_login' ? 'Example – log in or sign up' : mode === 'javascript_gate' ? 'JavaScript required' : isChallenge ? 'Verify you are human' : 'Title', text: mode === 'thin' ? 'Play video' : mode === 'javascript_gate' ? 'Please enable JavaScript to view this site.'.repeat(3) : isChallenge ? 'Please verify you are human before continuing.'.repeat(4) : 'A detailed article about browser authentication mechanisms.'.repeat(8), links: Array.from({ length: 100 }, (_, i) => ({ url: `https://bad.test/${i}` })) }, { ...(mode === 'noindex' ? { indexing: { noindex: true, nofollow: false, noarchive: false } } : {}), contentSha256: 'a'.repeat(64) });
    }, options);
    r.frontier.add('https://bad.test/', { queue: 'PUBLIC', source: 'seed' }, at);
    if (mode === 'duplicate' || mode === 'duplicate_challenge') r.documents.upsert({ urlKey: 'original', url: 'https://orig.test/', finalUrl: 'https://orig.test/', title: 'Original', description: '', canonicalUrl: null, language: null, text: 'original', contentSha256: 'a'.repeat(64), fetchedAt: at, httpStatus: 200 });
    const pass = await r.crawler.runOnce(); assert.equal(pass.discovered, 0, mode);
    const health = r.db.prepare("SELECT samples FROM domain_health WHERE domain='bad.test'").get();
    assert.equal(Number(health?.samples ?? 0), mode === 'outage' ? 0 : 1, mode);
    if (isChallenge) { assert.equal(r.frontier.domainMetrics(at)[0]!.challenge_ratio, 1); assert.equal(r.frontier.recentErrors(at).challenges, 1); }
    r.db.close();
  }
});

test('schema 5 data survives an atomic, idempotent schema 6 migration', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db);
  f.add('https://news.test/', { queue: 'PUBLIC', source: 'seed' }, at);
  db.prepare("UPDATE domains SET errors=7 WHERE domain='news.test'").run();
  f.add('https://old-failure.test/', { queue: 'PUBLIC', source: 'seed' }, at);
  db.prepare("UPDATE domains SET errors=20 WHERE domain='old-failure.test'").run();
  db.exec('DROP TRIGGER domain_health_admission; DROP TABLE domain_health; DROP TABLE crawl_error_buckets; PRAGMA user_version=5;');
  const before = f.stats();
  const oldReader = new Frontier(db, { readOnly: true });
  assert.equal(oldReader.evaluate('https://news.test/another', { queue: 'PUBLIC', source: 'discovered' }, at).verdict, 'WOULD_ADD');
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5);
  const exec = db.exec.bind(db);
  db.exec = sql => { if (sql.includes('CREATE TABLE IF NOT EXISTS domain_health')) throw new Error('migration fault'); exec(sql); };
  assert.throws(() => initSchema(db), /migration fault/);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5);
  db.exec = exec; initSchema(db); initSchema(db);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, SCHEMA_VERSION);
  assert.deepEqual(f.stats(), before);
  assert.equal(db.prepare("SELECT admitted FROM domain_health WHERE domain='news.test'").get()!.admitted, 1);
  const failures = f.domainMetrics(at, 'failures');
  assert.equal(failures[0]!.domain, 'old-failure.test'); assert.equal(failures[0]!.failures, 20);
  assert.equal(failures[0]!.failure_ratio, null); db.close();
});

test('compact summary is authenticated, bounded, and excludes private data without requiring a listening socket', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db); const docs = new DocumentStore(db);
  for (let i = 0; i < 100; i++) f.add(`https://site${i}.test/secret?token=sensitive`, { queue: 'PUBLIC', source: 'seed' }, at);
  const server = createSearchServer({ documents: docs, frontier: f, apiToken: 'secret-token', clock: () => at });
  const request = (path: string, token?: string) => {
    let status = 0; let body = '';
    server.emit('request', { method: 'GET', url: path, headers: { authorization: token ? `Bearer ${token}` : undefined } }, { writeHead(code: number) { status = code; }, end(value: string) { body = value; } });
    return { status, body, json: JSON.parse(body) as { top_pending: unknown[]; top_failures: unknown[]; top_low_yield: unknown[]; pending: number; schema_version: number } };
  };
  assert.equal(request('/summary').status, 401);
  const response = request('/summary', 'secret-token'); assert.equal(response.status, 200);
  assert.equal(response.json.pending, 100); assert.equal(response.json.schema_version, 1);
  assert.equal(response.json.top_pending.length, 20); assert.ok(response.json.top_failures.length <= 20); assert.ok(response.json.top_low_yield.length <= 20);
  assert.ok(response.body.length < 40000); assert.doesNotMatch(response.body, /sensitive|secret-token|secret\?|https?:|headers|recent_documents/);
  assert.equal(request('/status', 'secret-token').status, 200); db.close();
});

test('suppressed due recrawls cannot fill the candidate limit and hide a productive recrawl', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db, options);
  for (let i = 0; i < 40; i++) {
    const url = `https://h${i}.bad.test/`; f.add(url, { queue: 'PUBLIC', source: 'seed' }, at);
    db.prepare("UPDATE urls SET state='DONE', next_at=? WHERE url=?").run(at - 1000, url);
  }
  badEvidence(f, f.getByUrl('https://h0.bad.test/')!.url_key);
  f.add('https://news.test/', { queue: 'PUBLIC', source: 'seed' }, at);
  db.prepare("UPDATE urls SET state='DONE', next_at=? WHERE domain='news.test'").run(at);
  const leases = f.lease(at, 1); assert.deepEqual(leases.map(l => l.url), ['https://news.test/']); db.close();
});

test('failed attempts exhaust exploration eligibility even when no URL reaches DONE', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db, options);
  f.add('https://bad.test/', { queue: 'PUBLIC', source: 'seed' }, at);
  f.add('https://new.test/', { queue: 'PUBLIC', source: 'seed' }, at);
  db.prepare("UPDATE domains SET leased=5 WHERE domain='bad.test'").run();
  const inspect = f as unknown as { candidates(kind: string, vmin: number, now: number): Array<{ domain: string }> };
  assert.deepEqual(inspect.candidates('explore', 0, at).map(d => d.domain), ['new.test']); db.close();
});

test('70/20/10 class cycle remains intact, including configurable policies', () => {
  const db = openDatabase(':memory:'); const f = new Frontier(db);
  const slot = f as unknown as { slotClass(): string };
  const counts: Record<string, number> = {};
  for (let i = 0; i < 100; i++) { const kind = slot.slotClass(); counts[kind] = (counts[kind] ?? 0) + 1; }
  assert.deepEqual(counts, { exploit: 70, explore: 20, wildcard: 10 }); db.close();
});

test('synthetic social/video frontier stays bounded while news/docs progress and a temporary failure recovers', async () => {
  const m = await lowYieldSimulation();
  assert.ok(m.lowYieldFetches <= 20); assert.ok(m.peakLowPending <= 128);
  assert.ok(m.usefulDocuments >= 1200); assert.equal(m.productiveDomains, 3); assert.ok(m.recoveredDocuments >= 20);
  assert.ok((m.fetches['news.test'] ?? 0) >= 600); assert.ok((m.fetches['docs.test'] ?? 0) >= 600);
});

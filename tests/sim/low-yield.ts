import { rig } from '../helpers.js';
import { pageResult, outcomeResult } from '../../src/privanet/fake-transport.js';

/** Deterministic 600-second workload; run this unchanged against either revision. */
export async function lowYieldSimulation() {
  let at = 1_000_000_000;
  const counts: Record<string, number> = {};
  const r = rig(input => {
    const u = new URL(input.url); const host = u.hostname;
    counts[host] = (counts[host] ?? 0) + 1;
    if (host === 'recover.test' && at < 1_000_300_000) return outcomeResult('HTTP_ERROR', input.url, at, { httpStatus: 503 });
    const n = Number(u.pathname.slice(1)) || 0;
    if (host === 'social.test' && counts[host]! % 3 === 0) return outcomeResult('HTTP_ERROR', input.url, at, { httpStatus: 403 });
    const social = host === 'social.test'; const video = host === 'video.test';
    const links = Array.from({ length: 90 }, (_, i) => ({ url: `https://${host}/${n * 25 + i + 1}` }));
    if (!social && !video) links.push({ url: `https://social.test/${n + 10000}` }, { url: `https://video.test/${n + 10000}` });
    return pageResult(input.url, at, { title: social ? 'Sign in to continue' : `${host} article ${n}`, text: social ? 'Log in to continue' : video ? 'Play video' : `${host} article ${n}: ${Array.from({ length: 80 }, (_, i) => `topic${n}_${i}`).join(' ')}`, links });
  }, { hostDelayMs: 0, backoffBaseMs: 1000, maxBackoffMs: 1000, maxDepth: 100 });
  for (const host of ['social.test', 'video.test', 'news.test', 'docs.test', 'recover.test']) r.frontier.add(`https://${host}/0`, { queue: 'PUBLIC', source: 'seed' }, at);
  for (let i = 1; i <= 16; i++) r.frontier.add(`https://recover.test/${i}`, { queue: 'PUBLIC', source: 'discovered' }, at);
  const initialPending = r.frontier.stats().PENDING;
  let peakPending = 0; let peakLowPending = 0;
  for (let tick = 0; tick < 600; tick++) {
    at = r.time.now;
    await r.crawler.runOnce();
    peakPending = Math.max(peakPending, r.frontier.stats().PENDING);
    peakLowPending = Math.max(peakLowPending, Number(r.db.prepare("SELECT COUNT(*) AS n FROM urls WHERE state='PENDING' AND host IN ('social.test','video.test')").get()!.n));
    r.advance(1000);
  }
  const beforeRecovery = { ...counts };
  r.advance(3600000); at = r.time.now;
  for (let tick = 0; tick < 30; tick++) { await r.crawler.runOnce(); r.advance(1000); at = r.time.now; }
  const useful = r.db.prepare("SELECT host, COUNT(*) AS n FROM documents WHERE low_value=0 AND duplicate_of IS NULL AND host IN ('news.test','docs.test','recover.test') GROUP BY host").all();
  const metrics = { usefulDocuments: useful.reduce((a, row) => a + Number(row.n), 0), fetches: counts, indexedDocuments: r.documents.indexedCount(), lowYieldMisclassifiedAsUseful: Number(r.db.prepare("SELECT COUNT(*) AS n FROM documents WHERE host IN ('social.test','video.test') AND low_value=0 AND duplicate_of IS NULL").get()!.n), lowYieldFetches: (counts['social.test'] ?? 0) + (counts['video.test'] ?? 0), initialPending, peakPending, peakPendingGrowth: peakPending - initialPending, peakLowPending, pendingLowYield: Number(r.db.prepare("SELECT COUNT(*) AS n FROM urls WHERE state='PENDING' AND host IN ('social.test','video.test')").get()!.n), pending: r.frontier.stats().PENDING, concentration: r.frontier.concentration(at).pending, productiveDomains: useful.length, productiveDomainsReached: ['news.test', 'docs.test', 'recover.test'].filter(host => (counts[host] ?? 0) > 0).length, recoveredDocuments: Number(r.db.prepare("SELECT COUNT(*) AS n FROM documents WHERE host='recover.test' AND low_value=0 AND duplicate_of IS NULL").get()!.n), recoveryFetches: (counts['recover.test'] ?? 0) - (beforeRecovery['recover.test'] ?? 0) };
  r.db.close(); return metrics;
}
if (process.argv[1]?.endsWith('/low-yield.js')) console.log(JSON.stringify(await lowYieldSimulation()));

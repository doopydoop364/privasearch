import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { initSchema, inTransaction } from './db.js';
import { DocumentStore, queryTerms } from './documents.js';
import { discover, contextSource, frontierSource, linkSource, templateSource, urlSource } from './discovery.js';
import type { CandidateSource } from './discovery.js';
import { Frontier } from './frontier.js';
import { DEMAND_PRIORITY } from './policy.js';
import type { DiscoveryProvider } from './provider.js';
import type { SearchResult } from './ranking.js';
import { parseQuery, withinSite } from './query.js';
import { registrableDomain } from './domain.js';
import { parseCrawlUrl, urlKey } from './url.js';

/**
 * Demand crawling: when a search finds too little, schedule related crawling, at higher priority than background crawling, without blocking the
 * answer and without letting a repeated or abusive search become a crawl storm.
 *
 * THE "WEAK RESULTS" HEURISTIC. A result set is weak when fewer than `minStrong` (default 3) results are strong. A result is strong when it contains
 * every query term and scores at least STRONG_SCORE (25 of 100; see ranking.ts). So "no results", "only partial matches" and "a couple of marginal
 * pages" all trigger; three solid pages do not. Only the first page of a search counts (paging through results never triggers anything).
 *
 * WHAT HAPPENS WHEN IT IS WEAK, in this order, stopping at the first that applies:
 *   cooldown      this query (a salted hash of its normalised, order-insensitive terms) already scheduled crawling recently: do nothing. The cooldown
 *                 starts at 30 minutes and doubles for each completed round that yielded no relevant, unique pages or stronger results, up to 24 hours.
 *                 Productive rounds reset the wait; pending and in-flight work is never counted as a failure or rediscovered.
 *   busy          the demand queue already holds `maxPendingDemand` URLs: do nothing.
 *   rate_limited  `maxQueriesPerHour` distinct weak queries already scheduled crawling this hour: do nothing.
 *   no_candidates discovery named nothing new (a short cooldown applies so the lookup is not repeated on every search).
 *   scheduled     up to `maxCandidates` URLs are queued as DEMAND work (`triggered` is true when something new was queued, false when everything named
 *                 was already waiting as demand work: the crawl is in progress and nothing more is started).
 *
 * PRIVACY. A query is stored only as a salted hash with counters and timestamps (the `queries` table), never as text, and nothing about
 * who searched is known to this module. Candidate URL keys and per-domain success counters are attached to that hash; query terms exist in memory only.
 */
export type CrawlState = 'none' | 'scheduled' | 'cooldown' | 'busy' | 'rate_limited' | 'no_candidates' | 'disabled';
export interface CrawlInfo { triggered: boolean; state: CrawlState; candidates: number; retryAfterSec?: number }
export interface DemandOptions {
  clock?: () => number; minStrong?: number; cooldownMs?: number; maxCooldownMs?: number; maxCandidates?: number; maxPendingDemand?: number; maxQueriesPerHour?: number;
  priority?: number; templates?: string[]; sources?: CandidateSource[];
  /** Optional: names more URLs for a weak search from an operator-chosen endpoint (see provider.ts: the query leaves this process, so it is opt-in). At most `providerMaxPerHour` lookups per hour. */
  provider?: DiscoveryProvider; providerMaxPerHour?: number; onProvider?: (outcome: { ok: boolean; named: number; added: number }) => void;
}
const HOUR = 3600000;

export class DemandPlanner {
  private readonly o: Required<Omit<DemandOptions, 'sources' | 'templates' | 'provider' | 'providerMaxPerHour' | 'onProvider'>>; private readonly sources: CandidateSource[]; private readonly salt: string;
  private readonly provider: DiscoveryProvider | undefined; private readonly providerMaxPerHour: number; private readonly onProvider: DemandOptions['onProvider'];
  private providerCalls: number[] = [];
  constructor(private readonly db: DatabaseSync, private readonly frontier: Frontier, private readonly documents: DocumentStore, options: DemandOptions = {}) {
    initSchema(db);
    this.o = { clock: Date.now, minStrong: 3, cooldownMs: 30 * 60000, maxCooldownMs: 24 * HOUR, maxCandidates: 12, maxPendingDemand: 300, maxQueriesPerHour: 30, priority: DEMAND_PRIORITY, ...options } as Required<Omit<DemandOptions, 'sources' | 'templates' | 'provider' | 'providerMaxPerHour' | 'onProvider'>>;
    this.provider = options.provider; this.providerMaxPerHour = options.providerMaxPerHour ?? 20; this.onProvider = options.onProvider;
    this.sources = options.sources ?? [urlSource, frontierSource, contextSource, linkSource, templateSource(options.templates ?? [])];
    const stored = (db.prepare(`SELECT v FROM meta WHERE k='query_salt'`).get() as { v: string } | undefined)?.v;
    if (stored) this.salt = stored; else { this.salt = randomBytes(24).toString('hex'); db.prepare(`INSERT INTO meta (k,v) VALUES ('query_salt', ?)`).run(this.salt); }
  }

  /** How many strong results make a result set good enough (see the heuristic above). */
  get minStrong(): number { return this.o.minStrong; }

  /** The ledger key: order-insensitive, case- and diacritic-insensitive, salted per install. Never reversible to the query text without a guess. */
  queryKey(query: string): string {
    const parsed = parseQuery(query);
    const terms = [...new Set(queryTerms(parsed.text).map(t => t.normalize('NFD').replace(/\p{M}/gu, '')))].sort();
    return createHash('sha256').update(this.salt).update('\0').update(terms.join(' ')).update(parsed.site ? `\0site:${parsed.site}` : '').digest('hex');
  }

  /** Looks at one finished search (first page) and, if it was weak, schedules demand crawling. Cheap and synchronous: a few indexed queries. */
  consider(query: string, result: SearchResult): CrawlInfo {
    return inTransaction(this.db, () => this.considerWithin(query, result));
  }

  private considerWithin(query: string, result: SearchResult): CrawlInfo {
    if (result.terms === 0) return { triggered: false, state: 'none', candidates: 0 };
    const now = this.o.clock(); const key = this.queryKey(query);
    this.db.prepare(`INSERT INTO queries (qkey, first_seen, last_seen, times_seen, last_total, last_strong) VALUES (?,?,?,1,?,?)
      ON CONFLICT(qkey) DO UPDATE SET last_seen=excluded.last_seen, times_seen=times_seen+1, last_total=excluded.last_total, last_strong=excluded.last_strong`).run(key, now, now, result.total, result.strong);
    const parsedQuery = parseQuery(query);
    this.assess(key, parsedQuery.text, result.strong);
    if (result.strong >= this.o.minStrong) {
      this.db.prepare('UPDATE queries SET no_progress_rounds=0 WHERE qkey=?').run(key);
      return { triggered: false, state: 'none', candidates: 0 };
    }
    const row = this.db.prepare('SELECT last_crawl_at, no_progress_rounds FROM queries WHERE qkey=?').get(key) as { last_crawl_at: number | null; no_progress_rounds: number };

    const cooldown = Math.min(this.o.maxCooldownMs, this.o.cooldownMs * 2 ** Math.min(row.no_progress_rounds, 16));
    if (row?.last_crawl_at != null && now - row.last_crawl_at < cooldown) return { triggered: false, state: 'cooldown', candidates: 0, retryAfterSec: Math.ceil((cooldown - (now - row.last_crawl_at)) / 1000) };
    const active = Number((this.db.prepare('SELECT COUNT(*) AS n FROM demand_candidates WHERE qkey=? AND useful IS NULL').get(key) as { n: number }).n);
    if (active > 0) return { triggered: false, state: 'scheduled', candidates: active };
    if (this.frontier.pendingDemand() >= this.o.maxPendingDemand) return { triggered: false, state: 'busy', candidates: 0 };
    const recent = Number((this.db.prepare('SELECT COUNT(*) AS n FROM queries WHERE last_crawl_at > ?').get(now - HOUR) as { n: number }).n);
    if (recent >= this.o.maxQueriesPerHour) return { triggered: false, state: 'rate_limited', candidates: 0, retryAfterSec: 60 };

    const terms = [...new Set(queryTerms(parsedQuery.text).map(t => t.normalize('NFD').replace(/\p{M}/gu, '')))];
    // Ask for more names than will be queued: URLs already waiting as demand work are in progress, and the cap applies to NEW work so a query that stays weak moves on.
    const urls = discover(this.sources, { db: this.db, documents: this.documents, terms, hits: result.hits, limit: this.o.maxCandidates * 3, query, ...(parsedQuery.site ? { site: parsedQuery.site } : {}) });
    const history = new Map((this.db.prepare('SELECT domain, attempts, useful FROM demand_domain_outcomes WHERE qkey=?').all(key) as unknown as Array<{ domain: string; attempts: number; useful: number }>).map(r => [r.domain, r]));
    const domainOf = (url: string) => registrableDomain(new URL(url).hostname);
    // Reserve one fifth of each round for unexplored domains before preferring productive sources.
    const reserved = urls.filter(url => !history.has(domainOf(url))).slice(0, Math.max(1, Math.floor(this.o.maxCandidates / 5)));
    const quality = (url: string) => { const h = history.get(domainOf(url)); return h ? (h.useful + 1) / (h.attempts + 2) : 0.5; };
    const ordered = [...reserved, ...urls.filter(url => !reserved.includes(url)).map((url, index) => ({ url, index })).sort((a, b) => quality(b.url) - quality(a.url) || a.index - b.index).map(r => r.url)];
    let fresh = 0; let pending = 0; const pendingKeys = new Set<string>();
    for (const url of ordered) {
      const before = this.frontier.getByUrl(url);
      const isNew = !before || (before.state === 'PENDING' && before.queue === 'PUBLIC');
      if (isNew && (fresh >= this.o.maxCandidates || this.frontier.pendingDemand() >= this.o.maxPendingDemand)) continue;
      this.frontier.add(url, { queue: 'DEMAND', priority: this.o.priority, source: 'demand' }, now);
      const after = this.frontier.getByUrl(url);
      if (after?.state === 'PENDING' && after.queue === 'DEMAND' && !pendingKeys.has(after.url_key)) {
        pendingKeys.add(after.url_key);
        pending++; if (isNew) fresh++;
        this.track(key, url, now);
      }
    }
    this.askProvider(query, now, key);
    if (pending === 0) { this.db.prepare('UPDATE queries SET last_crawl_at=? WHERE qkey=?').run(now, key); return { triggered: false, state: 'no_candidates', candidates: 0 }; }
    // Everything named is already queued as demand work: crawling is in progress, nothing new was started, and the round does not count against the query.
    if (fresh === 0) { this.db.prepare('UPDATE queries SET last_crawl_at=? WHERE qkey=?').run(now, key); return { triggered: false, state: 'scheduled', candidates: pending }; }
    this.db.prepare('UPDATE queries SET last_crawl_at=?, crawl_rounds=crawl_rounds+1, round_strong=? WHERE qkey=?').run(now, result.strong, key);
    return { triggered: true, state: 'scheduled', candidates: pending };
  }

  /**
   * Fire-and-forget: the search that triggered this is never delayed or failed by a provider. The provider's names go through the same admission as local candidates (DEMAND
   * queue, so an explicit weak search outranks background work) and count against nothing but admission rules. Only a weak search that is actually being scheduled gets here.
   */
  private track(key: string, url: string, now: number): void {
    const parsed = parseCrawlUrl(url, undefined, this.frontier.policy.trackingParams); if (!parsed.ok) return;
    this.db.prepare(`INSERT OR IGNORE INTO demand_candidates (qkey,url_key,domain,scheduled_at) VALUES (?,?,?,?)`).run(key, urlKey(parsed.url), registrableDomain(parsed.host), now);
  }

  /** Judge a round after its work finishes; pending jobs never count as failures. */
  private assess(key: string, query: string, strong: number): void {
    const candidates = this.db.prepare(`SELECT c.url_key, c.domain, c.scheduled_at, u.state, u.fetched_at
      FROM demand_candidates c LEFT JOIN urls u ON u.url_key=c.url_key WHERE c.qkey=? AND c.useful IS NULL`).all(key) as unknown as
      Array<{ url_key: string; domain: string; scheduled_at: number; state: string | null; fetched_at: number | null }>;
    for (const c of candidates) {
      if (c.state === 'PENDING' || c.state === 'IN_FLIGHT') continue;
      const useful = c.state === 'DONE' && c.fetched_at !== null && c.fetched_at >= c.scheduled_at && this.documents.usefulMatch(c.url_key, query) ? 1 : 0;
      this.db.prepare('UPDATE demand_candidates SET useful=? WHERE qkey=? AND url_key=?').run(useful, key, c.url_key);
      const count = this.db.prepare(`INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=CAST(CAST(meta.v AS INTEGER)+CAST(excluded.v AS INTEGER) AS TEXT)`);
      count.run('demand_completed', '1'); count.run('demand_useful', String(useful));
      this.db.prepare(`INSERT INTO demand_domain_outcomes (qkey,domain,attempts,useful) VALUES (?,?,1,?)
        ON CONFLICT(qkey,domain) DO UPDATE SET attempts=attempts+1, useful=useful+excluded.useful`).run(key, c.domain, useful);
    }
    const counts = this.db.prepare(`SELECT COUNT(*) AS n, SUM(useful IS NULL) AS active, SUM(useful=1) AS useful FROM demand_candidates WHERE qkey=?`).get(key) as { n: number; active: number | null; useful: number | null };
    if (counts.n > 0 && counts.active === 0) {
      const baseline = Number((this.db.prepare('SELECT round_strong FROM queries WHERE qkey=?').get(key) as { round_strong: number }).round_strong);
      this.db.prepare('UPDATE queries SET no_progress_rounds=CASE WHEN ? THEN 0 ELSE no_progress_rounds+1 END WHERE qkey=?').run((counts.useful ?? 0) > 0 || strong > baseline ? 1 : 0, key);
      this.db.prepare('DELETE FROM demand_candidates WHERE qkey=?').run(key);
    }
    this.db.prepare(`DELETE FROM demand_domain_outcomes WHERE qkey=? AND domain NOT IN
      (SELECT domain FROM demand_domain_outcomes WHERE qkey=? ORDER BY attempts DESC, domain LIMIT 64)`).run(key, key);
  }

  private askProvider(query: string, now: number, key: string): void {
    const provider = this.provider; if (!provider) return;
    this.providerCalls = this.providerCalls.filter(t => now - t < HOUR); if (this.providerCalls.length >= this.providerMaxPerHour) return; this.providerCalls.push(now);
    void provider.discover(query, this.o.maxCandidates).then(urls => {
      let added = 0; const at = this.o.clock();
      if (!this.db.prepare('SELECT 1 FROM queries WHERE qkey=?').get(key)) return;
      const site = parseQuery(query).site;
      for (const url of urls) {
        if (this.frontier.pendingDemand() >= this.o.maxPendingDemand) break;
        const parsed = parseCrawlUrl(url); if (!parsed.ok || (site && !withinSite(parsed.host, site))) continue;
        const result = this.frontier.add(parsed.url, { queue: 'DEMAND', priority: this.o.priority, source: 'provider' }, at);
        if (result === 'ADDED') { added++; this.track(key, parsed.url, at); }
      }
      this.onProvider?.({ ok: true, named: urls.length, added });
    }).catch(() => this.onProvider?.({ ok: false, named: 0, added: 0 })); // the reason is not logged: it can echo the endpoint or the query
  }

  /**
   * Bounds the ledger: forgets queries not seen for `maxAgeMs` (default 90 days) and, if more than `maxRows` remain (default 500,000), the least recently seen
   * beyond that. Without this every distinct search ever made stays in the database for good. Forgetting a query only means it is treated as new next time.
   */
  prune(options: { maxAgeMs?: number; maxRows?: number } = {}): number {
    const now = this.o.clock(); const maxAge = options.maxAgeMs ?? 90 * 86400000; const maxRows = options.maxRows ?? 500000;
    let removed = Number(this.db.prepare('DELETE FROM queries WHERE last_seen < ?').run(now - maxAge).changes);
    const count = Number((this.db.prepare('SELECT COUNT(*) AS n FROM queries').get() as { n: number }).n);
    if (count > maxRows) removed += Number(this.db.prepare('DELETE FROM queries WHERE qkey IN (SELECT qkey FROM queries ORDER BY last_seen LIMIT ?)').run(count - maxRows).changes);
    return removed;
  }

  stats(): { queries: number; explored: number; completed: number; useful: number; usefulPer100: number } {
    const n = (sql: string) => Number((this.db.prepare(sql).get() as { n: number }).n);
    const counter = (key: string) => Number((this.db.prepare('SELECT v FROM meta WHERE k=?').get(key) as { v: string } | undefined)?.v ?? 0);
    const completed = counter('demand_completed'); const useful = counter('demand_useful');
    return { queries: n('SELECT COUNT(*) AS n FROM queries'), explored: n('SELECT COUNT(*) AS n FROM queries WHERE crawl_rounds > 0'), completed, useful, usefulPer100: completed === 0 ? 0 : Math.round(10000 * useful / completed) / 100 };
  }
}

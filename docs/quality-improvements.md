# Crawling and ranking quality improvements

The changes preserve the existing SQLite/FTS5 architecture and fetch every crawled page through PrivaNet. No new runtime dependency, query logging or user tracking is introduced.

## Behavior

- BM25 uses a per-pool median scale instead of a fixed constant that could erase common-term relevance. Existing feature weights and the strong-result threshold remain in place.
- Related subdomains share one result-diversity budget. `topic site:example.org` retrieves that hostname and its subdomains before the candidate limit and allows multiple same-site answers. A site-only query returns no results.
- Long pages with nearly identical titles and content become retained, unindexed copies. Approximate lookup reads at most 64 postings per fingerprint and verifies at most 64 pages; collisions alone never suppress content. Short pages and substantially different titles are preserved.
- Demand rounds are judged when that query is searched again. Pending work does not increase backoff. Relevant unique pages reset the wait; completed unproductive rounds double it up to the existing maximum. Domain history informs later candidate selection while keeping exploration capacity.
- Discovery uses topic matches in linking pages to find opaque target URLs, with existing URL admission, politeness, budgets, provider opt-in and site-scope constraints.
- Phrase matching respects individual fields, token boundaries and repeated query words. Snippets maximize distinct matched whole words within a bounded window and preserve original accents.

Anchor text and XML sitemaps remain outside the current `web.fetch.v1` contract. This change uses available linking-page context and does not add a direct-fetch fallback or modify Core.

## Upgrade

Schema version 5 adds fingerprint and demand-outcome tables, plus numeric progress fields on the existing hashed query ledger. Migration is transactional for v4 upgrades. Fingerprints for existing indexed documents are backfilled in resumable batches of 100 once per second; approximate suppression takes effect as pages are ingested or recrawled. Existing pages are not bulk-deleted or automatically reclassified during startup.

Use the existing database backup procedure before deploying. Restore the pre-upgrade backup when rolling back the binary, so older writers cannot leave quality metadata stale. This implementation was prepared in a local source checkout; the installed service and production database were not changed.

## Evaluation

`npm run evaluate` builds and evaluates nine hand-authored synthetic query cases. Metrics count a duplicate content group once. Compared with the upstream 0.5.0 ranker/store on the same fixtures:

| Metric | Upstream | Updated |
| --- | ---: | ---: |
| Mean NDCG@10 | 0.967757 | 1.000000 |
| Mean duplicate rate in returned top 10 | 0.037037 | 0.000000 |
| Mean irrelevant-result rate in returned top 10 | 0.148148 | 0.129630 |

These fixtures exercise regressions; they are not representative public-web measurements. The original weights were not trained on live judgments, and the updated scores should still be evaluated on a larger representative set before broad tuning.

`node dist/tests/sim/run.js 300` reports useful unique indexed pages per 100 fetches, duplicate counts and domain coverage in the existing four synthetic-web scenarios. This run produced 97.02–98.70 useful indexed pages per 100 fetches and reached all nine independent synthetic sites in each scenario. These are current-run metrics, not a claim of improved live crawl efficiency.

`/status.demand` additionally reports lifetime assessed candidate counts and useful outcomes per 100 assessed candidates. Assessment happens on subsequent searches, so these counters can lag crawl completion.

## Verification in this workspace

- Build and strict typecheck passed with Node 24.21.0 and the locally available TypeScript 5.9.3 compiler. The repository still declares TypeScript 6.0.3 for CI; its dependency versions were not changed.
- 163 tests passed, including ranking, crawl policy, migration/rollback, duplicate recovery, source preference, query privacy, synthetic evaluations and the search request handler. Five optional Core/live tests skipped because their external fixtures were unavailable.
- 28 existing socket/CLI integration tests were excluded from the successful local run after confirming this environment rejects listening sockets and child-process execution with `EPERM`. They still need to run in CI or an unrestricted staging environment. The tracked test script retains the complete suite.
- ESLint was unavailable in the local dependency cache; lint remains unverified. No deployment or production database migration was performed.

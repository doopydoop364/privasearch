# Low-yield crawler audit — 2026-10-03

Implemented against PrivaSearch `7ea432f` (package 0.5.0, schema 5) and Core `1d10348` (package 0.4.0-alpha.2). Only these two repositories changed; privaproxy was unnecessary. No applicable AGENTS.md files were found in either repository or their parent workspace. No production deployment or live database mutation was performed.

The reported live social/video backlogs are the operational evidence supplied by the operator. Fresh live telemetry could not be collected: public API access failed, DNS requests failed, production database reads were denied, and loopback listeners returned EPERM. These checks were retried after the access update, with the same results. The findings below are verified code paths and reproducible local measurements, not a claim of production recovery.

## Root causes and complete path

1. `driver.ingest` turns validated page links into `chooseLinks` candidates; `Frontier.add/evaluate` applies URL/trap/language checks and budgets. Those budgets previously allowed 3,000 pending URLs per registrable domain and 2,000 total URLs per host before establishing useful yield. Repeated references from productive sites could therefore replenish a low-yield domain even when its own fetches produced little.
2. URL insertion/state transitions update trigger-maintained pending/in-flight/done counters. The existing scheduler fairly leases domains, but fairness controls fetch share rather than backlog size. The minimum yield weight stayed positive; admission never consulted yield. Already admitted backlogs were not automatically reduced.
3. Exploration used `done < 5`. Robots denials return to PENDING, and retry exhaustion enters FAILED, so repeated failures could leave a domain permanently eligible for young-domain exploration. The 70/20/10 cycle now counts exploration eligibility using lease attempts; weighted fairness, class shares, recrawl quota and politeness remain.
4. `Frontier.complete` previously omitted robots denials/unavailability, blocked targets, rate limits and HTTP 429 from yield evidence. `Frontier.fail` omitted failed Core jobs/invalid-result failures. Driver noindex ingestion also omitted evidence. Those paths now contribute consistently; infrastructure submission outages still do not penalize domains.
5. Thin-page detection depended on having fewer than three links. Navigation-heavy login/video pages could be labelled useful merely because they had many links. Short access-gate detection and text-only thinness now prevent this; low-value, duplicate and noindex pages stop producing discovery work.
6. Public redirect targets previously bypassed pending budgets. They now share adaptive domain/family/global budgets and cooldowns. Registrable-domain grouping already combined `www`/other subdomains correctly; unrelated aliases are not assumed to have common ownership.
7. Demand refresh of DONE URLs previously changed the due time without promoting queue/state, leaving it subject to public suppression. Eligible completed pages now become demand work after the existing recrawl floor. Safety blocks, host backoff/Retry-After and concurrency remain enforced.
8. Suppressed recrawls must be filtered before candidate LIMIT, not merely skipped afterward: otherwise they can hide productive recrawls. Public exhausted URLs under suppression become eligible on the bounded recovery window. A useful held document confirmed by 304 clears suppression; a 304 with no useful document does not.
9. Core's public aggregation fetched large recent-document/error lists and exposed raw upstream exceptions. The new summary fetches one dashboard snapshot, includes bounded allowlisted fields, and uses fixed upstream error codes. Full detail reporting remains available.

## Behaviour and schema

New domains start with 64 pending public discovery/sitemap/redirect URLs and earn eight more per useful outcome, subject to the existing ceiling. Eight consecutive bad evaluated outcomes, or recent success below 15% after sixteen outcomes, starts a one-hour cooldown. Failed recovery doubles this up to 24 hours. One public probe is reserved across all subdomains; useful recovery clears suppression. Explicit demand bypasses domain suppression and admission budgets, including promotion of completed pages after the recrawl floor.

Suppression trims never-fetched public discovery/sitemap backlog to eight rows; it preserves demand, seeds, redirects, previously fetched URLs, documents and links. Per-host robots/backoff and blocked-target rules remain, so a domain deadline does not override a longer safety/robots delay. There is no domain-name blocklist.

Schema 6 atomically adds `domain_health`, bounded `crawl_error_buckets`, an admission trigger and an exploration index. Migration keeps old documents/URLs/counters, seeds cumulative admissions from retained rows, and invents no historical success/failure evidence. Schema-3 fixture migration, schema-5 rollback/idempotence and read-only compatibility, restart persistence and trigger-counter rebuilding are tested. Back up before upgrade; legacy suppression requires new outcomes. No Core wire/fetch protocol or Core SQLite schema changed.

PrivaSearch adds authenticated `/summary` and bounded domain diagnostics to `/status` and domain tooling. Core adds `/crawling/api/summary` plus aliases. Each domain list is limited to 20 rows; no URLs, document bodies, credentials, headers, private addresses or raw errors are copied into compact output. Deployment must also route the new public summary path to the aggregation service and ensure the dashboard retains the updated status fields. Older snapshots explicitly report unavailable domain metrics rather than pretending to have measured zero errors.

## Reproducible crawl-quality results

`tests/sim/low-yield.ts` uses a fixed clock, five seeds and sixteen initial recovery URLs. It runs 600 one-second passes, advances one hour for recovery, then runs 30 more passes. Social pages have 90 navigation links and short login text, with every third request returning 403; video pages have 90 links and almost no text. News/docs pages contain independent useful text. The recovery domain returns 503 for five simulated minutes. Run the identical workload on parent and changed code:

```sh
npm run build
node dist/tests/sim/low-yield.js
node dist/tests/sim/run.js 600
node dist/tests/bench/scale.js 100000
```

For the parent baseline, extract `7ea432f` into an isolated directory, copy only `tests/sim/low-yield.ts`, provide the same installed dependencies, and build/run there. Benchmark both revisions with lifted host/pending budgets and an assertion that all requested rows were admitted. Raw before/after JSON and JSONL files are retained in `tests/sim/`.

| Metric | Before | After |
| --- | ---: | ---: |
| Useful documents indexed (fixture ground truth) | 1,260 | 1,290 |
| Low-yield-domain fetches | 1,260 | 18 |
| Low-yield pages incorrectly labelled useful | 1,050 | 0 |
| Peak low-yield pending queue | 3,774 | 2 |
| Final low-yield pending queue | 2,740 | 0 |
| Peak total pending queue | 7,548 | 3,579 |
| Peak queue growth from 21 initial rows | 7,527 | 3,558 |
| Final pending queue | 5,480 | 3,044 |
| News/docs fetches, each | 630 | 630 |
| Productive domains reached by fetch | 3 | 3 |
| Domains producing useful documents | 2 | 3 |
| Useful recovery documents | 0 | 30 |
| Recovery fetches after the one-hour advance | 0 | 30 |
| Total indexed rows, including low-value documents | 2,310 | 1,305 |
| Final pending top-domain share | 25% | 45.01% |
| Final pending HHI | 0.25 | 0.4151 |

Removing unproductive queues increases the remaining frontier's numeric concentration around productive news/docs; it does not signify low-yield monopolization. Total indexed rows fall because the old workload mislabelled low-value pages. Useful ground-truth documents rise by 30 while low-yield fetch expenditure falls 98.6%. This is a fixed simulated-time workload, not an equal-total-fetch budget experiment.

The existing four 600-fetch scheduling scenarios still reach all nine independent domains, with first independent fetch at 2/2/3/3 and first-100 giant shares unchanged at 18%/18%/29%/34%. Useful indexed documents change A/B: 545→530, C: 570→555, D: 561→569. Suppression and stopping duplicate fanout can sacrifice some discovery through duplicate-heavy sites; these results do not establish a universal recall improvement. Raw scheduling JSONL is authoritative and records the small batch/pipeline overshoot beyond 600 requests.

## Validation and limitations

- Both repositories: build, lint and typecheck pass. Python aggregation syntax and all four reporting regressions pass.
- PrivaSearch: all 20 new regression tests pass, including shared probation budgets, legacy backlog trimming/protected rows, one-failure tolerance, blocked/challenge accounting, noindex/duplicate fanout, infrastructure distinction, demand refresh, cooldown escalation, exhausted-URL recovery, 304 recovery, restart persistence, schema migration failure/rollback/idempotence/old-reader compatibility and preservation of historical failure rankings, summary authentication/privacy/bounds, recrawl candidate starvation, exploration eligibility and the 70/20/10 cycle. Existing crawl diversity, driver, policy, ranking, schema and scale suites pass. Five offline frontier-tool tests also pass separately.
- Full PrivaSearch run: 26 of 32 test files pass. Six files fail on denied socket/process operations (API, discovery provider, CLI, search, service, transport). Direct runs confirm EPERM; no environmental tests were silently skipped or loosened. Socket-free API handler tests cover the new summary route.
- Core: all 29 unit tests pass; full suite was run (24 of 47 files pass), and integration/process tests were attempted but blocked by this environment. Fresh end-to-end Core/search transport verification and public reverse-proxy routing remain unverified.
- The scale harness now raises rather than silently timing a frontier smaller than requested; it lifts the host budget as well as domain/global budgets. This corrects the old benchmark's incomplete admission. The final 100,000-row figures below use verified actual row counts.
- The compact Core endpoint depends on updated PrivaSearch fields surviving the dashboard cache; old dashboards return `domain_metrics_available: false`. Final live confirmation needs deployment plus fresh telemetry access.
- Short-page/access-gate heuristics can suppress legitimate short pages; bounded probes and explicit demand provide recovery. Unrelated ownership aliases remain separate evidence domains. Public redirects are budgeted but neutral for yield, and sitemap probes are neutral. Pre-upgrade admission history lost to prior pruning cannot be reconstructed.
- These measurements support bounded low-yield consumption in the synthetic workload. They do not justify claiming the live crawler is fully fixed.

## Files changed

PrivaSearch: `src/{db,driver,frontier,inspect,language,policy-options,server,service-config}.ts`; `tests/low-yield.test.ts`; `tests/sim/low-yield.ts` and six measured JSON/JSONL artifacts; `tests/bench/scale.ts`; existing fixture adjustments in `tests/{analyze,crawl-policy,driver,frontier-tools}.test.ts`; `deploy/env/privasearch.env.example`; `CHANGELOG.md`; `docs/{crawl-quality,search-api,low-yield-audit}.md`.

Core: `deploy/bin/privanet-roundup-api`; `tests/roundup-summary.py`; `CHANGELOG.md`; `docs/PRIVASEARCH_INTEGRATION.md`. Privaproxy and unrelated repositories are unchanged.

## Verified 100,000-row frontier benchmark

File-backed SQLite in this container; 100,000 actual pending rows, 300 batches of eight leases and their completions. Both runs assert the requested population, with host/domain/family/global budgets lifted identically. Timings are single runs, not production guarantees. Hot admission statements are reused to offset the new evidence lookup and cumulative counter.

| Metric | Before | After |
| --- | ---: | ---: |
| Actual pending rows | 100000 | 100000 |
| Admission rows/second | 3897 | 6996 |
| Lease batch p50, ms | 5.57 | 6.13 |
| Lease batch p99, ms | 19.86 | 17.96 |
| Completion + useful evidence mean, ms | 0.33 | 0.37 |
| Stats/detail, ms | 0.51 | 0.55 |
| Concentration, ms | 0.86 | 0.86 |
| Database size, MiB | 41.4 | 41.5 |

The new three-list domain summary plus recent aggregates took 2.03 ms. Admission improves; median lease/completion costs rise modestly while p99 lease time falls. No million-row claim is made. Raw measurements: `tests/sim/frontier-scale-before.json` and `tests/sim/frontier-scale-after.json`.

import { DocumentStore, queryTerms } from './documents.js';
import type { Candidate } from './documents.js';
import { registrableDomain } from './domain.js';
import { parseQuery } from './query.js';

/**
 * First-generation ranking for a small, growing independent index. It is deterministic (the same index and the same query always give the
 * same order; ties break on URL) and every signal is visible in the response, so a result can be explained.
 *
 *   base  = 0.45 relevance + 0.20 title coverage + 0.10 URL coverage + 0.05 description coverage + 0.05 exact phrase + 0.15 term coverage
 *   score = 100 x base x coverage^2 x (1 + 0.10 freshness) x (1 + 0.15 authority)
 *
 * relevance  : positive BM25 magnitude squashed by x / (x + median positive magnitude), separately for AND and OR pools
 * coverage   : the share of the query's terms the page contains (1 for a page matching every term; below 1 for a partial match, which
 *              is only used to fill out thin results and is penalised twice)
 * title/URL/description coverage: the share of query terms found in the title, the host and path, and the description
 * phrase     : 1 when two or more terms occur next to each other, in order
 * freshness  : exp(-days since the content last changed / 180), worth at most +10 %
 * authority  : min(1, log2(1 + number of other hosts linking to the page) / 4), worth at most +15 %
 *
 * Results that are the same page (a canonical variant, http versus https, www versus bare host, a trailing slash) are shown once. Within the
 * ranked list the n-th result from one registrable domain is multiplied by 0.85^(n-1), except for an explicit site: search.
 */
export interface Relevance { matchedTerms: number; totalTerms: number; titleMatch: boolean; urlMatch: boolean; phraseMatch: boolean; relevance: number; freshness: number; inboundHosts: number }
export interface RankedHit { url: string; title: string; snippet: string; host: string; score: number; fetchedAt: number; lastChangedAt: number; signals: Relevance }
export interface SearchResult {
  /** Terms used, after normalisation; 0 means the query had nothing searchable. */
  terms: number;
  /** Results in the whole ranked list (at most MAX_RESULTS), and the requested page of them. */
  total: number; offset: number; limit: number; hits: RankedHit[];
  /** Results that contain every term and score at least STRONG_SCORE; the demand-crawl policy reads this. */
  strong: number; best: number;
}
export const MAX_RESULTS = 300;
export const STRONG_SCORE = 25;
const POOL = 300;
const DAY = 86400000;

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const tokens = (text: string): Set<string> => new Set(fold(text).match(/[\p{L}\p{N}]+/gu) ?? []);
const squash = (text: string): string => fold(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const round = (n: number): number => Math.round(n * 1000) / 1000;

/** The same page under trivially different URLs shares this key: scheme ignored, a leading www. dropped, a trailing slash dropped. */
export function variantKey(url: string): string {
  try { const u = new URL(url); const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : ''; return `${u.hostname.replace(/^www\./, '')}${path}${u.search}`; } catch { return url; }
}

function snippetFor(candidate: Candidate, terms: string[]): string {
  const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(); // eslint-disable-line no-control-regex
  const text = clean(candidate.text); const wanted = new Set(terms);
  const matches = [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].flatMap(m => wanted.has(fold(m[0])) ? [{ at: m.index, end: m.index + m[0].length, term: fold(m[0]) }] : []);
  if (matches.length === 0) return clean(candidate.description).slice(0, 220) || text.slice(0, 220);
  let start = 0; let best = -1; let right = 0;
  const counts = new Map<string, number>(); let left = 0;
  for (const match of matches) {
    const from = Math.max(0, match.at - 70); const to = from + 220;
    while (right < matches.length && matches[right]!.end <= to) { const t = matches[right++]!.term; counts.set(t, (counts.get(t) ?? 0) + 1); }
    while (left < right && matches[left]!.at < from) { const t = matches[left++]!.term; const n = counts.get(t)! - 1; if (n === 0) counts.delete(t); else counts.set(t, n); }
    if (counts.size > best) { best = counts.size; start = from; }
  }
  const end = Math.min(text.length, start + 220);
  let window = text.slice(start, end);
  if (start > 0) window = window.replace(/^\S*\s/, ''); if (end < text.length) window = window.replace(/\s\S*$/, '');
  return `${start > 0 ? '… ' : ''}${window}${end < text.length ? ' …' : ''}`;
}

/** A fixed constant overwhelms tiny FTS5 values for common terms. A robust per-pool scale preserves their ordering and weight. */
export function relevanceScale(candidates: Array<{ ftsScore: number }>): number {
  const positive = candidates.map(c => Math.max(0, -c.ftsScore)).filter(x => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (positive.length === 0) return 1;
  const mid = Math.floor(positive.length / 2);
  return positive.length % 2 ? positive[mid]! : (positive[mid - 1]! + positive[mid]!) / 2;
}

export class Searcher {
  constructor(private readonly documents: DocumentStore, private readonly clock: () => number = Date.now) {}

  search(query: string, options: { limit?: number; offset?: number } = {}): SearchResult {
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 10)), 50); const offset = Math.min(Math.max(0, Math.trunc(options.offset ?? 0)), MAX_RESULTS);
    const parsed = parseQuery(query); const orderedTerms = queryTerms(parsed.text).map(fold);
    const terms = [...new Set(orderedTerms)];
    if (terms.length === 0) return { terms: 0, total: 0, offset, limit, hits: [], strong: 0, best: 0 };
    const all = this.documents.candidates(parsed.text, 'AND', POOL, parsed.site); const everyTerm = new Set(all.map(c => c.urlKey));
    const partial = terms.length > 1 && all.length < 100 ? this.documents.candidates(parsed.text, 'OR', POOL, parsed.site).filter(c => !everyTerm.has(c.urlKey)) : [];
    const allScale = relevanceScale(all); const partialScale = relevanceScale(partial);
    const inbound = this.documents.inboundHosts([...all, ...partial].map(c => c.urlKey));
    const now = this.clock(); const phrase = ` ${orderedTerms.join(' ')} `;
    const scored: Array<{ hit: RankedHit; group: string; https: boolean }> = [];
    for (const [candidate, isAll] of [...all.map(c => [c, true] as const), ...partial.map(c => [c, false] as const)]) {
      let host = candidate.host; let path = '';
      try { const u = new URL(candidate.url); host = u.hostname; path = decodeURIComponent(u.pathname); } catch { /* keep the stored host */ }
      const titleTokens = tokens(candidate.title); const urlTokens = tokens(`${host} ${path}`); const descTokens = tokens(candidate.description);
      const bodyTokens = isAll ? undefined : tokens(candidate.text);
      const matched = isAll ? terms.length : terms.filter(t => titleTokens.has(t) || urlTokens.has(t) || descTokens.has(t) || bodyTokens?.has(t)).length;
      if (matched === 0) continue;
      const share = (set: Set<string>) => terms.filter(t => set.has(t)).length / terms.length;
      const titleCov = share(titleTokens); const urlCov = share(urlTokens); const descCov = share(descTokens);
      const phraseMatch = orderedTerms.length > 1 && [candidate.title, candidate.description, candidate.text].some(field => ` ${squash(field)} `.includes(phrase));
      const x = Math.max(0, -candidate.ftsScore); const relevance = x / (x + (isAll ? allScale : partialScale));
      const coverage = matched / terms.length;
      const freshness = Math.exp(-Math.max(0, now - candidate.lastChangedAt) / DAY / 180);
      const links = inbound.get(candidate.urlKey) ?? 0; const authority = Math.min(1, Math.log2(1 + links) / 4);
      const base = 0.45 * relevance + 0.20 * titleCov + 0.10 * urlCov + 0.05 * descCov + 0.05 * (phraseMatch ? 1 : 0) + 0.15 * coverage;
      const score = round(100 * base * coverage * coverage * (1 + 0.10 * freshness) * (1 + 0.15 * authority) * (candidate.lowValue ? 0.3 : 1));
      let title = candidate.title.trim(); if (title === '') title = `${host}${path === '/' ? '' : path}`;
      scored.push({
        group: candidate.canonicalKey ?? variantKey(candidate.url), https: candidate.url.startsWith('https:'),
        hit: { url: candidate.url, title, snippet: snippetFor(candidate, terms), host, score, fetchedAt: candidate.fetchedAt, lastChangedAt: candidate.lastChangedAt,
          signals: { matchedTerms: matched, totalTerms: terms.length, titleMatch: titleCov > 0, urlMatch: urlCov > 0, phraseMatch, relevance: round(relevance), freshness: round(freshness), inboundHosts: links } },
      });
    }
    // One entry per page: the best-scoring variant (https first on a tie).
    scored.sort((a, b) => b.hit.score - a.hit.score || Number(b.https) - Number(a.https) || (a.hit.url < b.hit.url ? -1 : 1));
    const seen = new Set<string>(); const unique = scored.filter(s => { if (seen.has(s.group)) return false; seen.add(s.group); return true; });
    // Private suffixes keep independent hosted blogs separate; related subdomains share a diversity budget.
    const perDomain = new Map<string, number>(); const diversified: RankedHit[] = [];
    for (const { hit } of unique) {
      const domain = registrableDomain(hit.host); const n = perDomain.get(domain) ?? 0; perDomain.set(domain, n + 1);
      diversified.push(n === 0 || parsed.site ? hit : { ...hit, score: round(hit.score * 0.85 ** n) });
    }
    diversified.sort((a, b) => b.score - a.score || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
    const ranked = diversified.slice(0, MAX_RESULTS);
    const strong = ranked.filter(h => h.signals.matchedTerms === h.signals.totalTerms && h.score >= STRONG_SCORE).length;
    return { terms: terms.length, total: ranked.length, offset, limit, hits: ranked.slice(offset, offset + limit), strong, best: ranked[0]?.score ?? 0 };
  }
}

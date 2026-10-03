import { registrableDomain } from '../../src/domain.js';
import type { RankedHit } from '../../src/ranking.js';
import type { JudgedQuery } from './fixtures.js';

export interface QualityMetrics { ndcg10: number; mrr10: number; recall10: number; distinctDomains10: number; duplicateRate10: number; irrelevantRate10: number }
/** A content group earns relevance credit once; repeated copies do not improve recall. */
export function metrics(hits: Array<Pick<RankedHit, 'url' | 'host'>>, judged: JudgedQuery): QualityMetrics {
  const top = hits.slice(0, 10); const group = (url: string) => judged.groups?.[url] ?? url;
  const ideals = new Map<string, number>();
  for (const [url, grade] of Object.entries(judged.grades)) ideals.set(group(url), Math.max(ideals.get(group(url)) ?? 0, grade));
  const seen = new Set<string>(); const found = new Set<string>(); let dcg = 0; let mrr = 0; let duplicates = 0;
  for (const [i, hit] of top.entries()) {
    const key = group(hit.url); if (seen.has(key)) { duplicates++; continue; } seen.add(key);
    const grade = judged.grades[hit.url] ?? 0;
    dcg += (2 ** grade - 1) / Math.log2(i + 2);
    if (grade > 0) { found.add(key); if (mrr === 0) mrr = 1 / (i + 1); }
  }
  const ideal = [...ideals.values()].sort((a, b) => b - a).slice(0, 10).reduce((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0);
  const relevant = [...ideals.values()].filter(g => g > 0).length;
  return { ndcg10: ideal === 0 ? (top.length === 0 ? 1 : 0) : dcg / ideal, mrr10: relevant === 0 ? (top.length === 0 ? 1 : 0) : mrr,
    recall10: relevant === 0 ? (top.length === 0 ? 1 : 0) : found.size / relevant,
    distinctDomains10: new Set(top.map(h => registrableDomain(h.host))).size, duplicateRate10: top.length === 0 ? 0 : duplicates / top.length,
    irrelevantRate10: top.length === 0 ? 0 : top.filter(h => (judged.grades[h.url] ?? 0) === 0).length / top.length };
}

export function average(rows: QualityMetrics[]): QualityMetrics {
  const sum: QualityMetrics = { ndcg10: 0, mrr10: 0, recall10: 0, distinctDomains10: 0, duplicateRate10: 0, irrelevantRate10: 0 };
  for (const row of rows) for (const key of Object.keys(sum) as Array<keyof QualityMetrics>) sum[key] += row[key];
  if (rows.length > 0) for (const key of Object.keys(sum) as Array<keyof QualityMetrics>) sum[key] = Math.round(sum[key] / rows.length * 1e6) / 1e6;
  return sum;
}

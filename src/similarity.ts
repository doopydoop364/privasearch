/** Bounded five-word shingles; keep numbers so different editions and factual changes are not erased. */
function shingles(text: string): Set<string> {
  const words = (text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 4096);
  const out = new Set<string>();
  if (words.length < 80) return out;
  for (let i = 0; i <= words.length - 5; i++) out.add(words.slice(i, i + 5).join(' '));
  return out.size >= 64 ? out : new Set();
}

const hash = (s: string): number => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

/** Bottom-k fingerprints locate candidates; actual text verifies similarity, never hash equality alone. */
export function fingerprint(text: string): number[] {
  return [...new Set([...shingles(text)].map(hash))].sort((a, b) => a - b).slice(0, 16);
}

export function nearDuplicate(a: { title: string; text: string }, b: { title: string; text: string }): boolean {
  const titles = (s: string) => new Set(s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const ta = titles(a.title); const tb = titles(b.title);
  if (ta.size === 0 || tb.size === 0) return false;
  const overlap = <T>(p: Set<T>, q: Set<T>) => { let common = 0; for (const item of p) if (q.has(item)) common++; return common / (p.size + q.size - common); };
  if (overlap(ta, tb) < 0.8) return false;
  const x = shingles(a.text); const y = shingles(b.text);
  return x.size > 0 && y.size > 0 && Math.min(x.size, y.size) / Math.max(x.size, y.size) >= 0.94 && overlap(x, y) >= 0.94;
}

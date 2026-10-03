import { createHash } from 'node:crypto';
import type { DocumentInput } from '../../src/documents.js';
import { urlKey } from '../../src/url.js';

/** Hand-authored synthetic judgments, not user searches or a measurement of public-web relevance. */
export interface JudgedQuery { id: string; query: string; grades: Record<string, number>; groups?: Record<string, string>; documents?: DocumentInput[] }
export const NOW = 1_900_000_000_000;
const d = (url: string, title: string, text: string, description = ''): DocumentInput => ({
  urlKey: urlKey(url), url, finalUrl: url, title, text, description, canonicalUrl: null, language: 'en',
  contentSha256: createHash('sha256').update(title).update(text).update(description).digest('hex'), fetchedAt: NOW, httpStatus: 200,
});
const handbook = Array.from({ length: 180 }, (_, i) => `gardenword${i}`).join(' ');
export const documents: DocumentInput[] = [
  d('https://garden.org/tomato', 'Tomato growing guide', 'tomato soil seeds sunlight'),
  d('https://vegetables.net/notes', 'Plant notes', 'tomato tomato tomato tomato soil seeds sunlight'),
  d('https://misc.net/notes', 'Plant notes', 'tomato soil seeds sunlight'),
  d('https://rustlang.org/guide', 'Rust programming language', 'The rust programming language has a borrow checker.'),
  d('https://mixed.net/p', 'Rust', 'language background', 'programming'),
  d('https://metals.net/p', 'Rust', 'Rust is iron oxidation, unrelated to software.'),
  ...['a.big.org', 'b.big.org', 'c.big.org', 'd.big.org', 'paddle.net', 'rivers.net'].map((host, i) => d(`https://${host}/route`, 'Kayak routes', `kayak routes river trip number ${i}`)),
  d('https://coffee.org/guide', 'Café brewing guide', 'café brewing temperatures and water quality'),
  d('https://cafes.net/p', 'Café locations', 'A café in the town center'),
  d('https://original.org/handbook', 'Garden handbook', `${handbook} updated 2026 10 02`),
  d('https://copy.net/handbook', 'Garden handbook', `${handbook} updated 2026 10 03`),
  d('https://music.net/p', 'Garden songs', 'Songs inspired by gardens and flowers'),
  d('https://quotes.org/p', 'Quotes', 'to be or not to be'),
  d('https://incomplete.net/p', 'Quotes', 'to be or not'),
  d('https://filler.net/p', 'Context', Array.from({ length: 200 }, (_, i) => `background${i}`).join(' ')),
];

export const queries: JudgedQuery[] = [
  { id: 'common-term-frequency', query: 'tomato', documents: [d('https://a.net/p', 'Notes', 'tomato soil water seeds sunshine'), d('https://z.net/p', 'Notes', 'tomato tomato tomato soil water')], grades: { 'https://a.net/p': 1, 'https://z.net/p': 3 } },
  { id: 'title-and-frequency', query: 'tomato', grades: { 'https://garden.org/tomato': 3, 'https://vegetables.net/notes': 2, 'https://misc.net/notes': 1 } },
  { id: 'phrase-boundaries', query: 'rust programming language', grades: { 'https://rustlang.org/guide': 3, 'https://mixed.net/p': 1, 'https://metals.net/p': 0 } },
  { id: 'independent-sources', query: 'kayak routes', grades: Object.fromEntries(['a.big.org', 'b.big.org', 'c.big.org', 'd.big.org', 'paddle.net', 'rivers.net'].map(h => [`https://${h}/route`, 3])) },
  { id: 'diacritics-and-coverage', query: 'cafe brewing water', grades: { 'https://coffee.org/guide': 3, 'https://cafes.net/p': 1 } },
  { id: 'near-duplicates', query: 'garden handbook', grades: { 'https://original.org/handbook': 3, 'https://copy.net/handbook': 3, 'https://music.net/p': 0 }, groups: { 'https://original.org/handbook': 'handbook', 'https://copy.net/handbook': 'handbook' } },
  { id: 'repeated-phrase-terms', query: 'to be or not to be', grades: { 'https://quotes.org/p': 3, 'https://incomplete.net/p': 1 } },
  { id: 'explicit-site', query: 'kayak routes site:big.org', grades: Object.fromEntries(['a.big.org', 'b.big.org', 'c.big.org', 'd.big.org'].map(h => [`https://${h}/route`, 3])) },
  { id: 'no-relevant-documents', query: 'nonexistentterm', grades: {} },
];

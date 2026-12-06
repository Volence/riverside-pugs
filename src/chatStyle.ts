import type { DB } from './db.js';
import { resolveAlias } from './aliases.js';

/**
 * Chat style: how an account types, as a vector, so a new account's chat can
 * be ranked against everyone on record (src/chatStyleCheck.ts).
 *
 * Origin: 2026-12-06. Both of TRUTH's alts set off the press fingerprint as
 * shove, never as TRUTH; their chat named TRUTH every time. Measured on all
 * of match_chat that day (65k lines, 293 accounts), with this model:
 *   - one match of chat (36 lines) from TRUTH's third account ranked his
 *     second account #1 of ~154; TRUTH's own 9 lines ranked both #1 and #2;
 *     three of dethisa's accounts ranked a sibling #1;
 *   - split-half self-match, 40+ lines per account: #1 for 75%, top 5 83%;
 *   - an honest account's first 36 lines put a known evader's account at #1
 *     for 2.7% of accounts and in the top 3 for 4.5%.
 * So it is a sign, like the press fingerprint: "types like", never proof.
 *
 * The model, kept identical to the measurement (scikit-learn defaults):
 *   - two TF-IDF blocks over an account's lines joined by newlines:
 *     character 1-4 grams, case kept, whitespace runs folded to one space;
 *     word 1-2 grams, lower-cased, a token being a word or one punctuation
 *     mark;
 *   - tf is 1 + ln(count), idf ln((1 + n) / (1 + df)) + 1 over the accounts
 *     being compared, terms in fewer than 2 of them dropped;
 *   - each block L2-normalised, so the similarity of two accounts is the mean
 *     of the two blocks' cosines;
 *   - ranked by CSLS: 2 * sim(query, c) - hub(c), hub(c) being c's mean
 *     similarity to its 10 nearest others. Without it the chattiest regulars
 *     top every list (ego's own alt ranked 13th on raw cosine, 1st on CSLS).
 */

/** Lines that are not the player typing: plugin echoes ("[TS] ...",
 *  "(Infected) ..."), chat commands and console-style input. */
const NOT_TYPED = /^\s*(\[|\(Infected\)|\(Survivor\)|!|\/|\.)/;

export function typedLine(message: string): string | null {
  const m = message.trim();
  if (!m || NOT_TYPED.test(m)) return null;
  return m;
}

/** Every account's typed lines, oldest first, aliases folded into their
 *  canonical account. Bots and unsigned rows (not a SteamID64) are left out. */
export function allTypedLines(db: DB): Map<string, string[]> {
  const rows = db.prepare(
    "SELECT steamid, message FROM match_chat WHERE steamid LIKE '7656%' ORDER BY match_id, seq",
  ).iterate() as Iterable<{ steamid: string; message: string }>;
  const canon = new Map<string, string>();
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const line = typedLine(r.message);
    if (line === null) continue;
    let id = canon.get(r.steamid);
    if (id === undefined) { id = resolveAlias(db, r.steamid); canon.set(r.steamid, id); }
    const list = out.get(id);
    if (list) list.push(line); else out.set(id, [line]);
  }
  return out;
}

type Counts = Map<string, number>;

function charGrams(text: string): Counts {
  const t = text.replace(/\s+/g, ' ');
  const c: Counts = new Map();
  // Code points, not UTF-16 units, so an emoji is one character as in Python.
  const cp = Array.from(t);
  for (let n = 1; n <= 4; n++) {
    for (let i = 0; i + n <= cp.length; i++) {
      const g = cp.slice(i, i + n).join('');
      c.set(g, (c.get(g) ?? 0) + 1);
    }
  }
  return c;
}

const TOKEN = /[\p{L}\p{N}_]+|[^\p{L}\p{N}_\s]/gu;

export function wordTokens(text: string): string[] {
  return text.toLowerCase().match(TOKEN) ?? [];
}

function wordGrams(text: string): Counts {
  const toks = wordTokens(text);
  const c: Counts = new Map();
  for (let i = 0; i < toks.length; i++) {
    c.set(toks[i], (c.get(toks[i]) ?? 0) + 1);
    if (i + 1 < toks.length) {
      const b = `${toks[i]} ${toks[i + 1]}`;
      c.set(b, (c.get(b) ?? 0) + 1);
    }
  }
  return c;
}

/** One L2-normalised sparse vector. */
export type Vec = Map<string, number>;

function tfidf(docs: readonly Counts[]): Vec[] {
  const n = docs.length;
  const df = new Map<string, number>();
  for (const d of docs) for (const k of d.keys()) df.set(k, (df.get(k) ?? 0) + 1);
  return docs.map((d) => {
    const v: Vec = new Map();
    let sq = 0;
    for (const [k, tf] of d) {
      const f = df.get(k)!;
      if (f < 2) continue;
      const w = (1 + Math.log(tf)) * (Math.log((1 + n) / (1 + f)) + 1);
      v.set(k, w);
      sq += w * w;
    }
    const norm = Math.sqrt(sq);
    if (norm > 0) for (const [k, w] of v) v.set(k, w / norm);
    return v;
  });
}

/** A vector packed for fast dots: term indices ascending, weights beside. */
interface Packed { idx: Int32Array; w: Float64Array }

function pack(vecs: readonly Vec[]): Packed[] {
  const index = new Map<string, number>();
  return vecs.map((v) => {
    const pairs: [number, number][] = [];
    for (const [k, w] of v) {
      let i = index.get(k);
      if (i === undefined) { i = index.size; index.set(k, i); }
      pairs.push([i, w]);
    }
    pairs.sort((x, y) => x[0] - y[0]);
    return { idx: Int32Array.from(pairs, (p) => p[0]), w: Float64Array.from(pairs, (p) => p[1]) };
  });
}

function dot(a: Packed, b: Packed): number {
  let i = 0; let j = 0; let t = 0;
  const ai = a.idx; const bi = b.idx;
  while (i < ai.length && j < bi.length) {
    const x = ai[i]; const y = bi[j];
    if (x === y) { t += a.w[i] * b.w[j]; i++; j++; } else if (x < y) i++; else j++;
  }
  return t;
}

export interface StyleSpace {
  ids: string[];
  chars: Vec[];
  words: Vec[];
  /** Every pairwise similarity, row-major, filled on first use. */
  sims?: Float64Array;
}

/** One account's raw n-gram counts: the slow part, independent of who it is
 *  compared with, so callers comparing many sets can keep them. */
export interface StyleCounts { chars: Map<string, number>; words: Map<string, number> }

export function styleCounts(lines: readonly string[]): StyleCounts {
  const text = lines.join('\n');
  return { chars: charGrams(text), words: wordGrams(text) };
}

/** Fits the model over exactly these accounts (idf and min_df depend on the
 *  set, as in the measurement). */
export function styleSpace(docs: ReadonlyMap<string, StyleCounts>): StyleSpace {
  const ids = [...docs.keys()];
  const counts = ids.map((id) => docs.get(id)!);
  return { ids, chars: tfidf(counts.map((c) => c.chars)), words: tfidf(counts.map((c) => c.words)) };
}

/** The mean of the two blocks' cosines for every pair, computed once per
 *  space: n^2 / 2 merge dots (about 0.3 s for the 155-account field). */
function simMatrix(s: StyleSpace): Float64Array {
  if (s.sims) return s.sims;
  const n = s.ids.length;
  const chars = pack(s.chars);
  const words = pack(s.words);
  const m = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const v = (dot(chars[i], chars[j]) + dot(words[i], words[j])) / 2;
      m[i * n + j] = v; m[j * n + i] = v;
    }
  }
  s.sims = m;
  return m;
}

export function similarity(s: StyleSpace, i: number, j: number): number {
  return simMatrix(s)[i * s.ids.length + j];
}

export const HUB_K = 10;

export interface Ranked { id: string; sim: number; score: number }

/**
 * Every other account in the space ranked for `query` by CSLS, best first.
 * `query` must be one of s.ids; it takes no part in anyone's hub.
 */
export function rankFor(s: StyleSpace, query: string): Ranked[] {
  const q = s.ids.indexOf(query);
  if (q < 0) throw new Error('query is not in the style space');
  const n = s.ids.length;
  const m = simMatrix(s);
  const out: Ranked[] = [];
  for (let i = 0; i < n; i++) {
    if (i === q) continue;
    const near: number[] = [];
    for (let j = 0; j < n; j++) if (j !== i && j !== q) near.push(m[i * n + j]);
    near.sort((a, b) => b - a);
    const top = near.slice(0, HUB_K);
    const hub = top.length ? top.reduce((a, b) => a + b, 0) / top.length : 0;
    const sim = m[q * n + i];
    out.push({ id: s.ids[i], sim, score: 2 * sim - hub });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** The words both accounts use most distinctively (word block, unigrams of
 *  3+ characters), for a moderator to read why they were matched. */
export function sharedWords(s: StyleSpace, a: string, b: string, limit = 8): string[] {
  const va = s.words[s.ids.indexOf(a)];
  const vb = s.words[s.ids.indexOf(b)];
  if (!va || !vb) return [];
  const both: [string, number][] = [];
  for (const [k, w] of va) {
    if (k.includes(' ') || k.length < 3) continue;
    const o = vb.get(k);
    if (o !== undefined) both.push([k, w * o]);
  }
  return both.sort((x, y) => y[1] - x[1]).slice(0, limit).map(([k]) => k);
}

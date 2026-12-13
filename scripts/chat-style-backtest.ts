// Chat style backtest (src/chatStyle.ts): how well typed chat finds known
// alts, and how often it points an honest new account at a known evader.
// Read-only: opens the database with readonly, so a backup copy or a small
// extract (match_chat, player_aliases, evader_members, evader_people,
// players) both work.
//
//   npx tsx scripts/chat-style-backtest.ts --db /path/to/pug.db [--honest]
//
// Prints, per evader-person account with 8+ typed lines, the CSLS rank of its
// nearest sibling among every account with 30+ lines; with --honest, the
// share of non-evader accounts whose first 36 (and 80) lines put an evader's
// account at #1 / in the top 3. Measured 2026-12-06 (Python, same model):
// TRUTH, Su1C1D4L, ego, telltale, ai, sleepmark all #1; honest #1 2.7%,
// top 3 4.5% at 36 lines.
import Database from 'better-sqlite3';
import type { DB } from '../src/db.js';
import { allTypedLines, rankFor, styleCounts, styleSpace, type StyleCounts } from '../src/chatStyle.js';
import { CHAT_STYLE_FIELD_LINES, CHAT_STYLE_MIN_LINES, CHAT_STYLE_TOP } from '../src/chatStyleCheck.js';

const argv = process.argv.slice(2);
const dbAt = argv.indexOf('--db');
if (dbAt < 0 || !argv[dbAt + 1]) {
  console.error('usage: chat-style-backtest.ts --db <path> [--honest]');
  process.exit(2);
}
const db = new Database(argv[dbAt + 1], { readonly: true, fileMustExist: true }) as unknown as DB;
const honest = argv.includes('--honest');

const lines = allTypedLines(db);
const names = new Map((db.prepare('SELECT steamid, name FROM players').all() as { steamid: string; name: string }[]).map((r) => [r.steamid, r.name]));
const nameOf = (id: string) => (names.get(id) ?? id).slice(0, 18);
const counts = new Map<string, StyleCounts>();
const countsOf = (id: string) => { let c = counts.get(id); if (!c) { c = styleCounts(lines.get(id)!); counts.set(id, c); } return c; };
const field = [...lines.keys()].filter((id) => lines.get(id)!.length >= CHAT_STYLE_FIELD_LINES);

const people = new Map<number, string[]>();
for (const r of db.prepare("SELECT person_id, ident FROM evader_members WHERE kind = 'steam'").all() as { person_id: number; ident: string }[]) {
  people.set(r.person_id, [...(people.get(r.person_id) ?? []), r.ident]);
}
const evader = new Set([...people.values()].flat());

function rankAgainstField(queryId: string, query: StyleCounts, exclude: ReadonlySet<string>) {
  const docs = new Map<string, StyleCounts>([[queryId, query]]);
  for (const id of field) if (!exclude.has(id) && id !== queryId) docs.set(id, countsOf(id));
  return rankFor(styleSpace(docs), queryId);
}

console.log(`accounts with typed lines: ${lines.size}; field (${CHAT_STYLE_FIELD_LINES}+ lines): ${field.length}`);
console.log('== known alts: CSLS rank of the nearest sibling');
for (const [pid, accts] of people) {
  for (const q of accts) {
    const ql = lines.get(q) ?? [];
    const sibs = accts.filter((s) => s !== q && field.includes(s));
    if (ql.length < 8 || sibs.length === 0) continue;
    const ranked = rankAgainstField(`query:${q}`, styleCounts(ql), new Set([q]));
    const rank = Math.min(...sibs.map((s) => 1 + ranked.findIndex((r) => r.id === s)));
    console.log(`person ${pid} ${nameOf(q).padEnd(18)} ${String(ql.length).padStart(4)} lines  sibling rank ${rank}  top3: ${ranked.slice(0, 3).map((r) => nameOf(r.id)).join(', ')}`);
  }
}

if (honest) {
  for (const n of [CHAT_STYLE_MIN_LINES + 6, 80]) {
    let total = 0; let at1 = 0; let inTop = 0; const who: string[] = [];
    for (const [id, ls] of lines) {
      if (evader.has(id) || ls.length < n + 30) continue;
      total += 1;
      const ranked = rankAgainstField(`query:${id}`, styleCounts(ls.slice(0, n)), new Set([id]));
      if (evader.has(ranked[0].id)) { at1 += 1; who.push(`${nameOf(id)} -> ${nameOf(ranked[0].id)}`); }
      if (ranked.slice(0, CHAT_STYLE_TOP).some((r) => evader.has(r.id))) inTop += 1;
    }
    console.log(`== honest, first ${n} lines: ${total} accounts; evader #1 ${at1} (${(100 * at1 / total).toFixed(1)}%), top ${CHAT_STYLE_TOP} ${inTop} (${(100 * inTop / total).toFixed(1)}%)  ${who.join('; ')}`);
  }
}

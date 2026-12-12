import type { Dump } from './dumpParse.js';
import { framesNamed, type MapiFrame, type MapiRecord } from './mapiRecord.js';
import { projectStage5, stage5ReportSection, type Stage5ReportSection } from './mapiStage5Shadow.js';

/**
 * Shadow comparison of one decoded Mod API match record (src/mapiRecord.ts)
 * with what PUG already knows about the same map: the authoritative
 * sm_pug_dump (src/dumpParse.ts) and the balance inventory the plugin sends
 * at go-live (the "fingerprint list": BALANCE lines, keys c:/x:/p:/f:/d:/w:,
 * see plugin/README.md and src/balancePatches.ts).
 *
 * MOD-API-PLAYBOOK.md owner decision 4: the PUG dump stays the authority.
 * This module only REPORTS. It is pure (no database, no network, no writes),
 * it never mutates its inputs, and nothing in a report feeds a score, a
 * ranking, a result or any live state. A disagreement is a finding about the
 * record, never a correction to PUG.
 */

export type ShadowArea = 'identity' | 'map' | 'build' | 'half' | 'config' | 'numbers' | 'mods';

export interface ShadowItem {
  area: ShadowArea;
  key: string;
  /** What the record says, when it says anything. */
  record?: string;
  /** What PUG says, when it says anything. */
  pug?: string;
  note?: string;
}

export interface ShadowContext {
  /** PUG's match id: the authority's identity for this map. */
  matchId: number;
  /** What the record's header match_id should hold once the server writes it
   *  (the booking id); defaults to String(matchId). */
  expectedRecordMatchId?: string;
  /** The uploader's attempt counter for this match (a re-host is a new attempt). */
  attempt?: number;
  /** 0-based map ordinal within the match. */
  mapOrdinal: number;
  /** The half this comparison is for (1 or 2), or null for the whole map. */
  half?: 1 | 2 | null;
  /** PUG's map name for this ordinal (bookings / live view). */
  expectedMap?: string | null;
  /** The parsed sm_pug_dump, when the match has one. */
  dump?: Dump | null;
  /** The balance inventory reported for this half (key -> value). */
  inventory?: Readonly<Record<string, string>> | null;
  /** The build the box should be running (release sha), when known. */
  expectedBuild?: string | null;
  /** The match config PUG expects the server to have loaded, when known. */
  expectedMatchConfig?: { name?: string; sha256?: string } | null;
}

export interface ShadowReport {
  /** Always 'pug-dump': a reminder in every stored report of who decides. */
  authority: 'pug-dump';
  matchId: number;
  attempt: number | null;
  mapOrdinal: number;
  half: 1 | 2 | null;
  record: {
    status: MapiRecord['completeness']['status'];
    reasons: string[];
    /** record.end's reason name of a complete file (map_end, shutdown, record_stop); '' otherwise. */
    endReason: string;
    lastTick: number;
    truncated: boolean;
    undecoded: number;
    frames: number;
    schemaDigest: string;
    buildId: string | null;
    /** The identity the comparison used: the header's match id, else the first record.match_identity's. */
    matchId: string | null;
    /** Where `matchId` came from; null when the file names no match. */
    identitySource: 'header' | 'match_identity' | null;
    map: string | null;
    halvesSeen: number[];
  };
  matched: ShadowItem[];
  mismatched: ShadowItem[];
  /** PUG knows it and the record does not carry it (yet). */
  missingInRecord: ShadowItem[];
  /** The record carries it and PUG has nothing to compare it with. */
  recordOnly: ShadowItem[];
  /** Both sides have it but in forms that cannot be compared (different hashes). */
  notComparable: ShadowItem[];
  /** Plugins running per the inventory that are not Mod API mods in the record. */
  pugPluginsWithoutMod: string[];
  /** Partial-file and decode warnings. */
  warnings: string[];
  /** incomplete: the file does not read complete (partial, or unknown for a
   *  file from before API 0.8), so mismatches may be missing data; disagree:
   *  a complete file with at least one mismatch. */
  verdict: 'agree' | 'disagree' | 'incomplete';
  /** The Stage 5 stat stream of the record (API 1.1), projected: rounds,
   *  skill counts, rows, pins, usercmd sums and the stream's own findings.
   *  Absent for a record whose schema has no Stage 5 rows. It is kept beside
   *  the comparison and does not enter the verdict: PUG holds no per-slot
   *  skill numbers to compare it with (src/mapiStage5Parity.ts compares it
   *  with the legacy stat lines). */
  stage5?: Stage5ReportSection;
}

/** A build label that names a commit: 7 to 40 hex digits as a word. */
const COMMIT_RE = /(?:^|[^0-9a-f])([0-9a-f]{7,40})(?:$|[^0-9a-f])/i;
/** Delivery strings that are a cvar name (record.number_entry.delivery); "cell 15" is an internal cell. */
const CVAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The plugin prints floats as "1.000000"; the record writes "1". */
export function sameNumberText(a: string, b: string): boolean {
  if (a === b) return true;
  const num = /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i;
  return num.test(a) && num.test(b) && Number(a) === Number(b);
}

const lower = (s: string) => s.toLowerCase();
const stem = (file: string) => file.replace(/\.smx$/i, '');
const pluginFileOf = (key: string) => key.slice(2).split(/[\\/]/).pop() ?? '';

interface NumberView { name: string; value: string; delivery: string; setter: string }

/** The numbers in force at the end of the file: the last record.match_numbers
 *  snapshot, with any later record.number_set applied by name. */
export function numbersInForce(rec: Pick<MapiRecord, 'frames'>): Map<string, NumberView> {
  const out = new Map<string, NumberView>();
  const snaps = framesNamed(rec, 'record.match_numbers');
  const last: MapiFrame | undefined = snaps[snaps.length - 1];
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  if (last?.value && Array.isArray(last.value.numbers)) {
    for (const n of last.value.numbers) {
      if (typeof n !== 'object' || n === null || Array.isArray(n)) continue;
      const e = n as Record<string, unknown>;
      out.set(s(e.name), { name: s(e.name), value: s(e.value), delivery: s(e.delivery), setter: s(e.setter) });
    }
  }
  const after = last ? last.index : -1;
  for (const f of framesNamed(rec, 'record.number_set')) {
    if (f.index <= after || !f.value) continue;
    const v = f.value as Record<string, unknown>;
    out.set(s(v.name), { name: s(v.name), value: s(v.value), delivery: s(v.delivery), setter: s(v.setter) });
  }
  return out;
}

/** Halves (1-based) whose record.round_start the file holds; the record counts halves from 0. */
export function halvesSeen(rec: Pick<MapiRecord, 'frames'>): number[] {
  const seen = new Set<number>();
  for (const f of framesNamed(rec, 'record.round_start')) {
    const h = f.value?.half;
    if (typeof h === 'number') seen.add(h + 1);
  }
  return [...seen].sort((a, b) => a - b);
}

export interface RecordIdentity {
  matchId: string;
  /** Undefined for a header from before API 0.8 (no attempt field). */
  attempt: number | undefined;
  /** 1-based; 0: the map was already running when the id was named. Undefined before API 0.8. */
  mapOrdinal: number | undefined;
  source: 'header' | 'match_identity';
  /** The frame's tick for source 'match_identity'; null for the header. */
  tick: number | null;
  /** Later record.match_identity frames that name a different identity. */
  others: { matchId: string; attempt: number; mapOrdinal: number; tick: number | null }[];
}

/**
 * The match a record names. The header's match_id when it is set (the id was
 * named before the map began); otherwise the first decoded
 * record.match_identity frame with a match_id (API 0.8: the id was named
 * while the map was already running, e.g. mid ready-up, so the header was
 * written empty). Null when the file names no match. Later
 * record.match_identity frames that name anything else are listed in
 * `others`.
 */
export function recordIdentity(rec: Pick<MapiRecord, 'frames' | 'header'>): RecordIdentity | null {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const frames = framesNamed(rec, 'record.match_identity')
    .filter((f) => typeof f.value?.match_id === 'string' && f.value.match_id !== '')
    .map((f) => ({ matchId: f.value!.match_id as string, attempt: num(f.value!.attempt), mapOrdinal: num(f.value!.map_ordinal), tick: typeof f.value!.tick === 'number' ? f.value!.tick : null }));
  const h = rec.header;
  let base: Omit<RecordIdentity, 'others'>;
  if (h?.matchId) base = { matchId: h.matchId, attempt: h.attempt, mapOrdinal: h.mapOrdinal, source: 'header', tick: null };
  else if (frames.length) base = { ...frames[0], source: 'match_identity' };
  else return null;
  const others = frames.filter((f) => f.matchId !== base.matchId || (base.attempt !== undefined && f.attempt !== base.attempt) || (f.mapOrdinal !== base.mapOrdinal && !!base.mapOrdinal));
  return { ...base, others };
}

export function compareRecordWithPug(rec: MapiRecord, ctx: ShadowContext): ShadowReport {
  const h = rec.header;
  const matched: ShadowItem[] = [];
  const mismatched: ShadowItem[] = [];
  const missingInRecord: ShadowItem[] = [];
  const recordOnly: ShadowItem[] = [];
  const notComparable: ShadowItem[] = [];
  const warnings: string[] = [];
  const pair = (item: ShadowItem, equal: boolean) => (equal ? matched : mismatched).push(item);

  // --- the file itself
  if (rec.truncated) warnings.push(`partial file: ${rec.warning}`);
  else if (rec.completeness.status === 'partial') warnings.push(`partial file: ${rec.completeness.reasons.join('; ')}`);
  if (rec.completeness.status === 'unknown') warnings.push(`completeness unknown: ${rec.completeness.reasons.join('; ')}`);
  for (const n of rec.completeness.notes) if (!(rec.truncated && n === 'the file ends inside a frame')) warnings.push(`note: ${n}`);
  if (rec.undecoded > 0) warnings.push(`${rec.undecoded} frame(s) of a known row did not decode`);
  if (rec.valueBudgetHit) warnings.push('the value budget ran out: the file asks for more values than its size justifies');

  // --- identity: match id, attempt and map ordinal. The header's when it was
  // written with a match id; else the first record.match_identity frame (the
  // id named after the map started, e.g. mid ready-up), from the frame.
  const wantId = ctx.expectedRecordMatchId ?? String(ctx.matchId);
  const ident = recordIdentity(rec);
  const from = ident?.source === 'match_identity' ? `record.match_identity at tick ${ident.tick}` : undefined;
  if (!ident) {
    if (!h) missingInRecord.push({ area: 'identity', key: 'match_id', pug: wantId, note: 'the record has no header' });
    else missingInRecord.push({ area: 'identity', key: 'match_id', pug: wantId, note: 'record.header match_id is empty and no record.match_identity names one (no mapi_match_id was set on the server, or the file is from before API 0.8)' });
  } else {
    pair({ area: 'identity', key: 'match_id', record: ident.matchId, pug: wantId, note: from }, ident.matchId === wantId);
  }
  if (ctx.attempt !== undefined) {
    if (ident && ident.attempt !== undefined) {
      pair({ area: 'identity', key: 'attempt', record: String(ident.attempt), pug: String(ctx.attempt), note: from }, ident.attempt === ctx.attempt);
    } else if (h?.attempt === undefined) {
      missingInRecord.push({ area: 'identity', key: 'attempt', pug: String(ctx.attempt), note: 'record.header has no attempt field (a file from before API 0.8)' });
    } else {
      missingInRecord.push({ area: 'identity', key: 'attempt', pug: String(ctx.attempt), note: 'record.header attempt is 0 with no match id' });
    }
  }
  // The record counts maps from 1 (0: unbooked, or a map already running when the id was named); PUG's ordinal is 0-based.
  if (ident && ident.mapOrdinal !== undefined) {
    if (ident.mapOrdinal === 0) recordOnly.push({ area: 'identity', key: 'map_ordinal', record: '0', note: 'the map was already running when the match id was named: no ordinal to compare' });
    else pair({ area: 'identity', key: 'map_ordinal', record: String(ident.mapOrdinal), pug: String(ctx.mapOrdinal + 1), note: from ? `${from}; the record counts maps from 1, PUG from 0` : 'the record counts maps from 1, PUG from 0' }, ident.mapOrdinal === ctx.mapOrdinal + 1);
  }
  // Every later naming must agree with the one compared: a file naming two matches is a finding.
  for (const other of ident?.others ?? []) {
    mismatched.push({ area: 'identity', key: `match_identity (tick ${other.tick})`, record: `${other.matchId}/${other.attempt}/${other.mapOrdinal}`, pug: `${ident!.matchId}/${ident!.attempt}/${ident!.mapOrdinal}`, note: `the file names another identity than its ${ident!.source === 'header' ? 'header' : 'first record.match_identity'}` });
  }

  // --- map: the record's header against PUG's booking and the dump's map list
  const recMap = h?.map ?? null;
  const pugMaps: { key: string; value: string }[] = [];
  if (ctx.expectedMap) pugMaps.push({ key: 'map', value: ctx.expectedMap });
  const dumpMap = ctx.dump?.maps[ctx.mapOrdinal]?.map;
  if (dumpMap) pugMaps.push({ key: 'map (dump)', value: dumpMap });
  for (const m of pugMaps) {
    if (!recMap) missingInRecord.push({ area: 'map', key: m.key, pug: m.value });
    else pair({ area: 'map', key: m.key, record: recMap, pug: m.value }, lower(recMap) === lower(m.value));
  }
  if (recMap && pugMaps.length === 0) recordOnly.push({ area: 'map', key: 'map', record: recMap });

  // --- build
  const build = h?.buildId ?? null;
  const commit = build ? COMMIT_RE.exec(build)?.[1] ?? null : null;
  if (ctx.expectedBuild) {
    if (!commit) {
      missingInRecord.push({ area: 'build', key: 'build_id', record: build ?? undefined, pug: ctx.expectedBuild, note: 'the build label names no commit' });
    } else {
      const a = lower(commit), b = lower(ctx.expectedBuild);
      pair({ area: 'build', key: 'build_id', record: build ?? undefined, pug: ctx.expectedBuild }, a.startsWith(b) || b.startsWith(a));
    }
  } else if (build) {
    recordOnly.push({ area: 'build', key: 'build_id', record: build, note: commit ? undefined : 'names no commit' });
  }

  // --- half
  const halves = halvesSeen(rec);
  const half = ctx.half ?? null;
  if (half !== null) {
    if (halves.includes(half)) matched.push({ area: 'half', key: 'round_start', record: halves.join(','), pug: String(half) });
    else missingInRecord.push({ area: 'half', key: 'round_start', record: halves.join(',') || undefined, pug: String(half), note: 'no record.round_start for this half' });
  }

  // --- match config
  if (h) {
    const want = ctx.expectedMatchConfig;
    if (want?.name !== undefined) {
      if (!h.matchName) missingInRecord.push({ area: 'config', key: 'match_name', pug: want.name });
      else pair({ area: 'config', key: 'match_name', record: h.matchName, pug: want.name }, h.matchName === want.name);
    } else if (h.matchName) {
      recordOnly.push({ area: 'config', key: 'match_name', record: h.matchName });
    }
    if (want?.sha256 !== undefined) {
      if (!h.matchSha256) missingInRecord.push({ area: 'config', key: 'match_sha256', pug: want.sha256 });
      else pair({ area: 'config', key: 'match_sha256', record: h.matchSha256, pug: want.sha256 }, lower(h.matchSha256) === lower(want.sha256));
    } else if (h.matchSha256) {
      recordOnly.push({ area: 'config', key: 'match_sha256', record: h.matchSha256 });
    }
    for (const f of h.matchFiles ?? []) {
      const inv = ctx.inventory?.[`f:${f.path}`];
      if (inv === undefined) recordOnly.push({ area: 'config', key: `file ${f.path}`, record: f.sha256 });
      else if (inv === 'missing') mismatched.push({ area: 'config', key: `file ${f.path}`, record: f.sha256, pug: 'missing', note: 'the record loaded a file the inventory says is absent' });
      else notComparable.push({ area: 'config', key: `file ${f.path}`, record: `sha256 ${f.sha256}`, pug: inv, note: 'sha256 against size.fnv32: the hashes differ in kind' });
    }
  }

  // --- numbers against watched cvars
  const inv = ctx.inventory ?? null;
  const cvarsInv = new Map<string, { key: string; value: string }>();
  if (inv) for (const [k, v] of Object.entries(inv)) if (k.startsWith('c:') || k.startsWith('x:')) cvarsInv.set(lower(k.slice(2)), { key: k, value: v });
  const explained = new Set<string>();
  for (const n of numbersInForce(rec).values()) {
    if (!CVAR_RE.test(n.delivery)) {
      recordOnly.push({ area: 'numbers', key: n.name, record: n.value, note: `delivered as ${n.delivery || 'nothing'}, not a cvar` });
      continue;
    }
    if (!inv) { recordOnly.push({ area: 'numbers', key: n.name, record: n.value, note: `cvar ${n.delivery}; no inventory to compare` }); continue; }
    const got = cvarsInv.get(lower(n.delivery));
    explained.add(lower(n.delivery));
    if (!got) recordOnly.push({ area: 'numbers', key: `${n.name} (${n.delivery})`, record: n.value, note: 'cvar not on the balance watch list' });
    else if (got.key.startsWith('x:')) mismatched.push({ area: 'numbers', key: `${n.name} (${n.delivery})`, record: n.value, pug: 'missing', note: 'the inventory says this cvar does not exist' });
    else pair({ area: 'numbers', key: `${n.name} (${n.delivery})`, record: n.value, pug: got.value }, sameNumberText(n.value, got.value));
  }
  for (const [name, got] of cvarsInv) {
    if (!explained.has(name)) missingInRecord.push({ area: 'numbers', key: got.key, pug: got.value, note: 'watched cvar with no record number' });
  }

  // --- mods against running plugins
  const pluginKeys = inv ? Object.keys(inv).filter((k) => k.startsWith('p:')) : [];
  const pluginsByStem = new Map(pluginKeys.map((k) => [lower(stem(pluginFileOf(k))), k] as const));
  const modStems = new Set<string>();
  for (const m of h?.mods ?? []) {
    modStems.add(lower(m.name));
    if (m.host !== 1) { recordOnly.push({ area: 'mods', key: m.name, record: m.version, note: 'native mod: no SourceMod plugin to compare' }); continue; }
    if (!inv) { recordOnly.push({ area: 'mods', key: m.name, record: m.version }); continue; }
    const k = pluginsByStem.get(lower(m.name));
    if (k) notComparable.push({ area: 'mods', key: m.name, record: `${m.version} sha256 ${m.sha256}`, pug: `${k}=${inv[k]}`, note: 'running on both sides; version text against size.fnv32' });
    else mismatched.push({ area: 'mods', key: m.name, record: m.version, note: 'a loaded mod the inventory does not show running' });
  }
  const pugPluginsWithoutMod = pluginKeys.filter((k) => !modStems.has(lower(stem(pluginFileOf(k))))).map(pluginFileOf).sort();

  const verdict = rec.completeness.status !== 'complete' ? 'incomplete' : mismatched.length ? 'disagree' : 'agree';
  const stage5 = projectStage5(rec);
  return {
    authority: 'pug-dump',
    matchId: ctx.matchId,
    attempt: ctx.attempt ?? null,
    mapOrdinal: ctx.mapOrdinal,
    half,
    record: {
      status: rec.completeness.status,
      reasons: [...rec.completeness.reasons],
      endReason: rec.completeness.endReasonName,
      lastTick: rec.completeness.lastTick,
      truncated: rec.truncated,
      undecoded: rec.undecoded,
      frames: rec.frames.length,
      schemaDigest: rec.schemaDigest,
      buildId: build,
      matchId: ident?.matchId ?? h?.matchId ?? null,
      identitySource: ident?.source ?? null,
      map: recMap,
      halvesSeen: halves,
    },
    matched,
    mismatched,
    missingInRecord,
    recordOnly,
    notComparable,
    pugPluginsWithoutMod,
    warnings,
    verdict,
    ...(stage5.present ? { stage5: stage5ReportSection(stage5) } : {}),
  };
}

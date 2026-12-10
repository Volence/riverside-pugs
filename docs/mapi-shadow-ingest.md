# Mod API match record: TypeScript reader and shadow ingest

Status: reader and comparison built and tested; upload endpoint built, wired into `src/server.ts` behind a flag
that is OFF by default, with a durable store in a file of its own (with retention caps), a read-only PUG lookup and
optional HMAC-SHA256 signing. Proven end to end on the four real Match 1441 records. Not enabled anywhere.
Plan: `analysis/mod-api-roundtable-2026-12-05/MOD-API-PLAYBOOK.md`, owner decision 4 and "TypeScript reader and
shadow ingest". Rule that governs all of it: **the signed PUG feed and the sm_pug_dump stay the authority.** Nothing
here writes to `matches`, `match_rounds`, ratings or any live table, and nothing a report says is read by a result.

## Pieces

| File | What |
| --- | --- |
| `src/mapiRecord.ts` | Schema-driven `MAPIREC1` reader. Pure, no native code. |
| `src/mapiShadowCompare.ts` | Compares one decoded record with PUG's dump, booking and balance inventory. Pure. |
| `src/mapiShadowIngest.ts` | The upload route (`mapiShadowRoutes`), disabled by default. |
| `src/mapiShadowStore.ts` | `SqliteShadowStore`: the durable store, one table in a SQLite file of its own. |
| `src/mapiShadowPugContext.ts` | `makePugShadowContext`: the read-only lookup of what PUG knows for a slot. |
| `tests/mapiRecord*.test.ts`, `tests/mapiShadow*.test.ts` | Unit, negative and parity tests. |
| `tests/mapiShadow1441.real.test.ts` | The real Match 1441 proof: the four closed records and the match console, read from the analysis folder at run time (never copied into git; skipped when absent; `MAPI_1441_DIR` overrides the folder, `MAPI_1441_OUT` writes the reports as JSON), posted through the server wiring with signing on into a temp store, against a PUG database built from that console's dump, ROUND_END and BALANCE lines. |
| `tests/fixtures/mapiRecord/` | A real wave 3b record (API 0.6), mapi-tools' decoding of it (gzip JSON), and the Python and C++ normalisers the parity test runs. |
| `tests/fixtures/mapiRecord/rec1/` | l4d-source's `tests/fixtures/rec1` copied byte for byte: a closed API 0.8 record, the same cut between frames and inside a frame, a crash `.part`, a 0.7 file, and `expect.txt` (the C++ reader's judgement of each). |
| `docs/mapi-record-gap-report.md` | What PUG parses that the record does not emit. |

## Reader rules (same as l4d-source `mapi_record_reader.cpp`)

- Refused outright (`MapiRecordError`): bad magic, format other than 1, no schema frame, a schema frame that is cut,
  not first, or has a record line without a name or typed fields or a non 16-bit id, a file over `maxBytes`
  (64 MB default).
- Cut mid-frame: the frames before the cut, `truncated: true`, `warning: "truncated at byte X of Y"`.
- Unknown frame id: kept raw (`decoded: false`, `name: ''`), not counted as undecoded.
- Known id whose payload does not decode (corrupt length or count, a type this reader lacks, depth over 16, the value
  budget spent): kept raw, counted in `undecoded`; reading continues with the next frame.
- A frame shorter than its row: an older writer, trailing fields absent.
- Value budget: 8 values per file byte plus 4096, shared by the whole file, so a 100 byte file cannot ask for a
  million values.

### Complete, partial or unknown (API 0.8, FOR-PUG.md section 6)

`completeness.status` is the rule of the C++ reader (`RFile::completeness`) and of mapi-tools
(`RecordFile.completeness`), and nothing else decides it:

- `complete`: (1) the schema lists `record.end` (0x0C27), (2) the last frame is a whole, decoded `record.end`, and
  (3) its `frames` equals the number of frames before it (the schema and header frames count).
- `partial`: the schema lists `record.end` and (2) or (3) fails: a file cut between frames, cut inside a frame
  (`truncated` is then also true), anything after the end frame, a wrong count. `reasons` says which.
- `unknown`: the schema does not list `record.end`. The file was written before 0.8 and cannot say on its own
  whether it is whole. It is never treated as complete.

`endReason` / `endReasonName` (1 `map_end`, 2 `shutdown`, 3 `record_stop`) are set for a complete file only;
`lastTick` is the largest integer `tick` of a decoded frame. `mapiRecordState()` prints the C++ reader's one-line
state word for word. A round left open, frames dropped at the size limit (`record.overflow`) and a missing header no
longer decide the status: a level change mid-round closes a whole file. They are listed in `notes`.

Before this change the reader had its own rule (`truncated` / `partial` when a round was left open / else `complete`),
under which a file cut exactly between frames after a round end read complete. That rule is gone, for 0.7 files too:
they read `unknown`.

### API 0.8 rows

All decode through the schema with no reader change. Typed views: `header.attempt` and `header.mapOrdinal`
(undefined in a file from before 0.8), `playerIdentities()` and `identitiesAt(tick)` for `record.player_identity`
(SteamID64 as a decimal string: it is past the safe integer range), `roundStarts()` with `survivorSlot`.
`record.match_identity` and `record.end` are read with `framesNamed()`.

Parity: `tests/mapiRecord.parity.test.ts` decodes the same bytes with this reader, mapi-tools' Python reader and the
C++ reader (compiled from the read-only l4d-source checkout with g++), and requires identical normal forms field for
field and the same verdict (completeness, last tick, end reason, and the C++ state line), over the real records, the
five rec1 fixtures, synthetic files with every value type and every way to fail the `record.end` rule, the negative
controls and 24 random corruptions. Defaults: `MAPI_TOOLS_DIR=/home/volence/l4d/mapi-tools` (research/mapi-rec1
e2a20d7 or later) and `MAPI_SOURCE_DIR=/home/volence/l4d/source-mapi-post3b`; a checkout from before 0.8 fails the
run instead of passing quietly. Without those checkouts it still checks against the committed Python output and the
committed `expect.txt`.

One known difference, not new: a u64 at or above 2^63 keeps its unsigned value here and in Python and is an int64
bit pattern in the C++ reader. No real SteamID64 reaches it.

## Shadow compare

`compareRecordWithPug(record, context)` returns a report with `authority: 'pug-dump'` and items in five lists:

- `matched` / `mismatched`: both sides have the value. Map (booking and dump), match id, build commit, match config
  name and sha256, the half's `record.round_start`, and each record number delivered through a cvar against the
  inventory's `c:` value (numeric text compared as numbers, so `6000` equals `6000.000000`).
  From API 0.8 also the header's attempt, and its map ordinal (the record counts maps from 1, PUG from 0; ordinal 0
  with a match id means the map was already running when the id was named and is listed as record-only).
- Identity (`recordIdentity()`): the header's match id, attempt and map ordinal when the header has a match id; else
  the first `record.match_identity` frame with a match id. That is the case of a map already running when the id was
  named (Match 1441 map 1: the id was set mid ready-up, the header is empty and the frame at tick 14535 names
  `1441/1/1`); the items then carry the note `record.match_identity at tick N`. A later `record.match_identity`
  naming another match, attempt or ordinal is a `mismatched` item `match_identity (tick N)`. The report's
  `record.matchId` is the identity used and `record.identitySource` says where it came from (`header`,
  `match_identity` or null).
- `missingInRecord`: PUG knows it, the record does not carry it: match id (empty in the header and named by no
  `record.match_identity` frame: no `mapi_match_id` was set, or a file before 0.8), attempt (no field before 0.8), build commit (a label that names none), watched cvars no
  record number explains.
- `recordOnly`: rule values, numbers delivered to a cell, files and mods PUG has nothing to compare with.
- `notComparable`: both sides have it in different hash forms (record sha256 against inventory `size.fnv32`).
- `warnings`: partial or truncated file, completeness unknown (a file from before 0.8), the reader's notes (open
  round, dropped frames), undecoded frames, value budget.

`verdict` is `incomplete` for any file that does not read complete, partial or unknown (its mismatches may only be
missing data),
`disagree` for a complete file with a mismatch, else `agree`. A disagreement is a finding about the record. It never
changes PUG.

## Switching it on (off by default)

`src/server.ts` registers the route only when both hold:

| Variable | Value |
| --- | --- |
| `MAPI_SHADOW_INGEST` | exactly `1` (anything else, `true` and ` 1` included, is off) |
| `MAPI_SHADOW_TOKEN` | not empty after trimming |
| `MAPI_SHADOW_DB` | optional: the store's file. Default `mapi-shadow.db` beside the PUG database. |
| `MAPI_SHADOW_HMAC_SECRET` | optional: turns on record signing (below). Unset or blank: token only. |
| `MAPI_SHADOW_MAX_AGE_DAYS` | optional retention: default 30, `0` off, fractions allowed. |
| `MAPI_SHADOW_MAX_BYTES` | optional retention: default 536870912 (512 MiB), `0` off. |

A retention value that is not a plain non-negative number (`-1`, `1e9`, `lots`) keeps the default and is logged as a
warning; it does not stop the server.

With either missing nothing runs: no route (the path answers exactly what any unknown `/api` path answers), no store
file, no lookup. `tests/mapiShadowServer.test.ts` compares the off answer with a path that never existed, for nine
off settings, and checks no file is made. Switching the flag off again removes the route and keeps the file.

## Where uploads are kept: `SqliteShadowStore`

One table, `mapi_shadow_records`, in a SQLite file of its own: slot key (match, attempt, map ordinal, half), sha256,
size, final, received_at, verdict, the report as JSON and the bytes. One row per slot; a superseding upload replaces
its row.

The store never receives the PUG database handle, so no statement of it can reach `matches`, `match_rounds`,
ratings or any live table, and nothing in the PUG database refers to the file. Deleting the file deletes every
shadow upload and changes nothing else. It is created only when the ingest is on.

### Retention

`SqliteShadowStore(path, { maxAgeDays, maxBytes })`, from the two environment variables above. `prune(nowMs?, keep?)`
deletes, in one transaction and in this order:

1. age: every row whose `received_at` is more than `maxAgeDays` before `nowMs` (exactly `maxAgeDays` old stays);
2. bytes: while the sum of `size` (the record bytes only; the report JSON and SQLite overhead do not count) is over
   `maxBytes`, the oldest row, ordered by `received_at`, then match, attempt, map, half ascending.

`keep` is never deleted by either rule. Every `put()` runs `prune()` in the same transaction as the write, with
`nowMs` = the new row's `received_at` and `keep` = its slot. So the rule is relative to the newest upload (a clock
that jumps cannot empty the store), the row just written always survives its own put, even when it alone is over
`maxBytes`, and it goes at the next put that needs the room. Rows inside both caps are not touched. A cap of 0 is
off. `prune()` returns `{ expired, evicted }`; `totalBytes` is the sum it caps.

## What PUG knows for a slot: `makePugShadowContext`

The route's `pugContext`. Read-only, and checked: each of its six statements is prepared once at server start and
refused unless SQLite reports it read-only (`Statement.readonly`), so an edit that turns one into a write stops the
server before an upload is served. The tests also run every lookup with `PRAGMA query_only` on and compare the whole
database (row counts, `total_changes()`, `data_version`, `schema_version`) before and after.

| Field | Source, in order |
| --- | --- |
| `expectedMap` | `match_maps` (written at completion from the dump); `match_live_maps` (the feed's finished maps); the campaign's planned map list (the booking); `match_live.current_map` when the ordinal is the map in play. None: the lookup is null and the upload is a 404. |
| `dump` | A completed match only: the dump as PUG persisted it (`matches` winner and totals, `match_maps` scores, `match_players` roster and the five counters). The raw dump text is not kept, so skill rows are not rebuilt. |
| `inventory` | `match_rounds.sighted_patch_id` (else `patch_id`) to `balance_patches.inputs_json`. Unreadable JSON or no patch: none. |

Not known to PUG today and left out: the build a box should run (`expectedBuild`) and the match config it should
have loaded (`expectedMatchConfig`). PUG has no attempt counter; the uploader's attempt only names the slot.

## Upload endpoint contract

With the flag off or no token the route does not exist (404 like any unknown path).

`POST /api/mapi/shadow-record`, body = the record bytes, `content-type: application/octet-stream`, at most 16 MB.

| Header | Value |
| --- | --- |
| `x-mapi-shadow-token` | shared secret; checked before the body is read; wrong or missing = 404 |
| `x-mapi-match` | PUG match id, integer >= 1 |
| `x-mapi-attempt` | attempt counter, 1 to 1000 (a re-host of the match is a new attempt) |
| `x-mapi-map` | map ordinal within the match, 0 to 63 |
| `x-mapi-half` | 1 or 2: the half the upload is for |
| `x-mapi-final` | `complete` or `partial`: what the uploader believes |
| `x-mapi-sha256` | sha256 of the body, hex |
| `x-mapi-signature` | only with `MAPI_SHADOW_HMAC_SECRET`: `sha256=<64 hex>`, see Signing |

One slot per (match, attempt, map, half).

| Case | Answer |
| --- | --- |
| bad or missing headers, body digest differs | 400 |
| signing on, `x-mapi-signature` missing, malformed (not `sha256=` and 64 hex) or wrong | 401, before the body is read |
| bytes are not a record (magic, format, schema, size) | 422 with the reader's error code |
| claimed `complete`, file does not read complete by the `record.end` rule above (partial, or unknown for a file from before 0.8) | 422 with `status` and the reasons; never stored as complete |
| PUG does not know the match or map | 404 |
| the record names another match id (header, or any `record.match_identity` frame) or its header another map | 409 |
| same bytes as the slot holds | 200 `duplicate: true`, nothing changes |
| slot holds a partial file and the new bytes extend it (old bytes are a prefix) | 200 `superseded: true` |
| slot holds a complete file, or a partial one the new bytes do not extend | 409 |
| otherwise | 200, stored with its shadow report |

Answer body on 200: `{ ok, slot: "match:attempt:map:half", duplicate, superseded, final, verdict }`.

### Signing (optional)

With `MAPI_SHADOW_HMAC_SECRET` set (not empty after trimming), every upload carries

    x-mapi-signature: sha256=<hex of HMAC-SHA256(secret, S)>
    S = "mapi-shadow-v1\n" + match + "\n" + attempt + "\n" + map + "\n" + half + "\n" + final + "\n" + sha256

with the integers in plain decimal as they are in the headers, `final` as sent (`complete` or `partial`) and
`sha256` the body's digest in lowercase hex (the value of `x-mapi-sha256`). The key is the secret's UTF-8 text as
configured, trimmed; the hex digits of the signature may be either case. `shadowSigningString()` and
`shadowSignature()` in `src/mapiShadowIngest.ts` are the reference, and a test pins a vector.

The route checks the token (404), then the slot headers (400), then the signature with `crypto.timingSafeEqual`
(401), all before the body is read, decoded, or the store or PUG's lookup is touched. The body is then checked
against `x-mapi-sha256` (400), so one signature binds the slot, the final tag and the exact bytes: it cannot be
replayed into another match, attempt, map or half, flipped from `partial` to `complete`, or given other bytes. A
duplicate upload needs a valid signature too. The token stays a transport secret; the signature is what a box
holds the secret for. Signing the canonical string rather than the raw body lets an uploader sign without hashing
the file twice and is what binds the headers.

Unset: the route is exactly the token-only route it was.

The store is an interface (`ShadowStore`): `SqliteShadowStore` in the server, `MemoryShadowStore` for tests of the
route alone.

Open before it goes live:

- Signing is built (above) but its secret is not provisioned anywhere, and it is a separate secret from the log-line
  HMAC (`src/logAuth.ts`, HMAC-SHA1 truncated to 32 bits per server). Whether boxes get one shared secret or one per
  server (as the log lines do) is the owner's call when the uploader is built.
- Nothing uploads yet. The box side (who posts the `.mapirec` and `.part` files, and when) is not built.
- Match 1441 (the first live 8-human 0.8 canary) shows the match id named on every map: in the header on maps 2 to 4,
  and through `record.match_identity` on map 1, where it was set mid ready-up. A map whose id is never named still
  reads `missingInRecord`.
- Retention is in place (30 days, 512 MiB by default). The numbers are a guess: one 8-human map record is 0.3 to
  0.6 MB, so 512 MiB holds roughly a thousand maps.
- The compare still has a large expected gap: of the 467 inventory items of a Riverside half, 204 watched cvars have
  no record number (the record carries only numbers the Mod API delivers), and 231 running plugins are not Mod API
  mods. These are listed, not mismatched.
- No page reads the store. `SqliteShadowStore.list()` is there for an operator listing; no route serves it.

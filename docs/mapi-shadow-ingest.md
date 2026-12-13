# Mod API match record: TypeScript reader and shadow ingest

Status: reader and comparison built and tested; upload endpoint built, wired into `src/server.ts` behind a flag
that is OFF by default, with a durable store in a file of its own (with retention caps), a read-only PUG lookup and
optional HMAC-SHA256 signing (one secret per server box, Ruling 686 c). Proven end to end on the four real Match
1441 records. Since API 1.1: the Stage 5 stat stream (23 rows) is decoded and projected, a live feed takes a record
as it is written (0 s delay, Ruling 685 c2), and a comparator checks the stream against the legacy `SKILL` and
`LIVESTAT` lines. Not enabled anywhere.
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
| `src/mapiBoxKeys.ts` | `BoxKeyring`: one HMAC secret per server box, its configuration and the constant time check. |
| `src/mapiStage5.ts` | The 23 Stage 5 rows and 6 value lists (API 1.1), pinned from `api/record_stage5.toml`: typed decode, encode, schema check. |
| `src/mapiStage5Shadow.ts` | `projectStage5`: stat rounds, skill counts, player rows (departed ones included), totals, pin intervals, usercmd sums. |
| `src/mapiStage5Parity.ts` | `compareStage5Parity`: the stream against the legacy `SKILL` / `STAT` / `LIVESTAT` / `ROUND_STAT` lines. |
| `scripts/mapi-stage5-parity.ts` | The comparator from the command line. |
| `src/mapiLiveFeed.ts`, `src/mapiLiveIngest.ts` | The live feed of a growing record and its routes, disabled by default. |
| `tests/mapiStage5*.test.ts`, `tests/mapiBoxKeys.test.ts`, `tests/mapiLiveFeed.test.ts` | Their tests. |
| `tests/fixtures/mapiRecord/stage5/` | Two records written by the game's own `RecordWriter` (every Stage 5 row twice; one cut by `record.overflow`), their generator `gen_stage5.cpp`, and a byte copy of `api/record_stage5.toml`. |
| `tests/mapiRecord*.test.ts`, `tests/mapiShadow*.test.ts` | Unit, negative and parity tests. |
| `tests/mapiShadow1441.real.test.ts` | The real Match 1441 proof: the four closed records and the match console, read from the analysis folder at run time (never copied into git; skipped when absent; `MAPI_1441_DIR` overrides the folder, `MAPI_1441_OUT` writes the reports as JSON), posted through the server wiring with signing on into a temp store, against a PUG database built from that console's dump, ROUND_END and BALANCE lines. |
| `tests/fixtures/mapiRecord/` | A real wave 3b record (API 0.6), mapi-tools' decoding of it (gzip JSON), and the Python and C++ normalisers the parity test runs. |
| `tests/fixtures/mapiRecord/rec1/` | l4d-source's `tests/fixtures/rec1` copied byte for byte: a closed API 0.8 record, the same cut between frames and inside a frame, a crash `.part`, a 0.7 file, and `expect.txt` (the C++ reader's judgement of each). |
| `docs/mapi-record-gap-report.md` | What PUG parses that the record does not emit. |

## Reader rules (same as l4d-source `mapi_record_reader.cpp`)

- Refused outright (`MapiRecordError`): bad magic, format other than 1, no schema frame, a schema frame that is cut,
  not first, or has a record line without a name or typed fields or a non 16-bit id, a file over `maxBytes`
  (default 67174400: the server's 64 MiB record limit plus its 64 KiB slack, so a record cut at that limit, which
  is a few bytes longer than it, still reads).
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
| `MAPI_BOX_HMAC_SECRETS` | optional: record signing with one secret per server box (below): a JSON object of box id to secret. |
| `MAPI_BOX_HMAC_SECRETS_FILE` | optional: a file holding the same JSON object. Both may be set; they are merged. |
| `MAPI_SHADOW_HMAC_SECRET` | optional: the older single secret (below). None of the three set: token only. |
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

Answer body on 200: `{ ok, slot: "match:attempt:map:half", duplicate, superseded, final, verdict, box }` (`box`:
the server box whose own secret signed the upload, else null).

### Signing: one secret per server box (Ruling 686 c)

Each game server box signs with a secret of its own, so a secret that leaks from one box signs nothing for another
and a box is retired by removing its line. The site's map of box id to secret is configured as a JSON object:

    MAPI_BOX_HMAC_SECRETS='{"riverside-1":"<secret>","dallas-2":"<secret>"}'
    MAPI_BOX_HMAC_SECRETS_FILE=/etc/pug/mapi-box-secrets.json     (a file with the same object; mode 0600)

- A box id is 1 to 64 characters of `a-z 0-9 . _ -` and begins with a letter or digit.
- A secret is its UTF-8 text, trimmed. Shorter than 32 characters is accepted with a warning; so is one secret
  given to two boxes. Messages name the box, never the secret.
- Both variables may be set: the file is read first and the variable adds to it. A box named in both with
  different secrets is an error.
- An error (a file that cannot be read, not a JSON object, a bad box id, an empty secret) is fatal for the signed
  routes: the server logs it and registers neither the upload route nor the live feed. It never falls back to
  token only, or to the single secret.

With a box map, every upload carries

    x-mapi-server:    <box id>
    x-mapi-signature: sha256=<hex of HMAC-SHA256(that box's secret, S2)>
    S2 = "mapi-shadow-v2\n" + box + "\n" + match + "\n" + attempt + "\n" + map + "\n" + half + "\n" + final + "\n" + sha256

`shadowBoxSigningString()` and `shadowBoxSignature()` in `src/mapiShadowIngest.ts` are the reference. The box id is
inside the signed string, so a signature made as one box is no signature as another even if two boxes were given
the same secret, and no v1 signature is a v2 signature. The checks, before the body is read:

| Case | Answer |
| --- | --- |
| no `x-mapi-server` | 401, the message says the header is required |
| a box the map does not know, a wrong, missing or malformed signature, another box's secret, a changed slot, final tag or body digest | 401 `missing or invalid x-mapi-signature`, the same body for all of them |
| a valid signature, but the slot was first written by another box | 409 `this slot belongs to another server box` |
| a valid signature, but `expectedBox` names another box for the match | 403 |

The check is constant time (`BoxKeyring.verify`): one HMAC and one `timingSafeEqual` whatever the outcome, and a
box the map does not know is run through an HMAC with a throwaway key, so neither the answer nor its timing says
which boxes exist. The store keeps the box of each slot (a `box` column; an older store file gets the column when
it is opened). `expectedBox` is an option of the route (the box PUG booked the match on); `src/server.ts` does not
set it, because PUG's `servers` table has no box column yet.

Backwards compatibility:

- Only `MAPI_SHADOW_HMAC_SECRET` set (a test harness, or the fleet before it moves): the older v1 signing below,
  unchanged. `x-mapi-server` is not needed and not read.
- Both set (a fleet moving over): an upload that names its box is checked with that box's secret and never with
  the single secret. Only an upload that names no box (an uploader not yet updated) is checked the v1 way. The
  server logs a warning for as long as the single secret is still accepted; remove it once every box signs as
  itself.
- For the live feed (below) a single secret means every box is checked with the one secret; that is for a test
  harness only.

### Signing with a single secret (the older form)

With `MAPI_SHADOW_HMAC_SECRET` set (not empty after trimming) and no box map, every upload carries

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

- Signing is built (above) but no secret is provisioned anywhere, and it is a separate secret from the log-line
  HMAC (`src/logAuth.ts`, HMAC-SHA1 truncated to 32 bits per server). Ruling 686 c settled the form: one secret per
  server box. The box ids and their secrets still have to be made and put on the boxes and the site.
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

## Stage 5 stat stream (API 1.1)

The record carries 23 Stage 5 rows from API 1.1 (`api/record_stage5.toml` in l4d-source): the 18 skill events
(`0x2B01` to `0x2B12`), `record.player_round_stats` (`0x2C01`), `record.round_stats` (`0x2C02`), `record.pin_start`
(`0x2C10`), `record.pin_end` (`0x2C11`) and `record.usercmd_window` (`0x2C20`), with six value lists
(`record.skill_weapon`, `record.car_alarm_reason`, `record.pin_kind`, `record.pin_end_reason`, `record.stats_cause`,
`record.usercmd_window_flag`). Every field is a fixed width little-endian scalar; every row begins `tick:u32 seq:u32`.

`src/mapiStage5.ts` pins the rows and lists. The file's own schema still does the decoding (`src/mapiRecord.ts`);
the pinned table types the result and judges the schema:

- a row whose schema line equals the pinned one, or appends fields to it (a later API), is read;
- a row whose schema line disagrees (a field renamed, retyped, reordered or removed) is refused by name and its
  frames are not typed (`checkStage5Schema`, `stage5Frames`);
- a record from before API 1.1 simply has no Stage 5 rows (`present: false`).

The layout is proved against the writer, not against a second copy of the table: `tests/fixtures/mapiRecord/stage5/`
holds two records written by the game's own `RecordWriter` and generated row structs (`gen_stage5.cpp`), one with
every row twice (hashed values, then the extremes of every field) and one cut at its size limit. A test rebuilds
both from an l4d-source checkout when one is present (`MAPI_STAGE5_SOURCE_DIR`) and compares the bytes; another
compares the pinned tables with the IDL copy field by field.

`record.overflow` is a clean cut: the writer stops at its size limit, writes one `record.overflow`, then at the end a
second one with the dropped totals and `record.end`. Such a file reads `complete` (it is whole on disk) with a note,
and the projection marks it `cutoff` and not `whole`: a round or a hold that was open at the cut has no end in the
file, and that is no fault.

`MapiStreamReader` (`src/mapiRecord.ts`) reads a record as its bytes arrive, with the same frame decoder as the
whole-file reader; a test feeds a file one byte at a time and gets the same frames.

### The projection: `projectStage5`

`src/mapiStage5Shadow.ts` turns one record's Stage 5 frames into what PUG keeps today from `SKILL` and `LIVESTAT`
lines. It follows the writer's rules (`stage5_round_rules.h`, `mapi_stage5_stats.cpp`):

- **Stat rounds.** The stat book opens at the record's start and at every `record.round_start`, and closes at the
  round's end (player rows, then `record.round_stats`, then `record.round_end`) or at the record's stop (cause
  `record_stop`). A round restarted without an end is closed just after the new `record.round_start`, on the same
  tick. Between a close and the next start nothing is counted, but skill and pin frames are still written; they
  form an uncounted stretch.
- **Rows.** A later row of a player in a round replaces the earlier one (a checkpoint every 30 s, then the closing
  row), so a checkpoint is never added to the final numbers.
- **Departed players.** When a player leaves and another takes the client slot, the leaver's row is written once
  with cause `player_left`, and its counts stay in the round's totals. Rows are kept per entity handle and summed
  per SteamID, so the new player in the slot is a new handle (never double counted), and a person who reconnects
  has two handles whose rows add up.
- **Totals.** `record.round_stats` is checked against the rows in force: the row count and nine sums, saturating
  as the writer's do.
- **Skill counts** per person in the legacy stat keys, in three scopes: every frame (`all`), frames inside a stat
  round (`round`), frames while `record.match_phase_change` says live (`live`).
- **Pins.** Each `record.pin_start` is paired with its `record.pin_end` (by kind and victim), with the duration,
  the reason and who ended it. A body that changes hands is one hold in two intervals. A `pin_end` without a
  start, a start tick or length that does not fit, or (in a whole file) a start without an end is a fault.
- **The live boundary.** The writer since the canary hotfix counts a round only from the moment it went live
  (`stage5_round_rules.h`, promises 4 and 5); every frame is still written when its fact happens. A pounce or
  tongue hold keeps its whole interval in `record.pin_start` and `record.pin_end`. The round counts it as one pin
  when it is open at the live moment or begins after it, and gives both ends' rows the ticks from
  max(start, live tick) to its end: a hold from tick 1100 to 1220 with live at 1200 is one pin and 20 ticks, one
  from 1100 to 1150 is no pin and no ticks. A hand over's second interval counts with its first (one pin). Skill
  frames count in a row from the same moment. The live moment is the round's first `record.match_phase_change`
  into live, by its place in the file (a frame before it on the same tick is before live), and a pause moves
  nothing. The writer's phase poll runs a tick behind the game's flag, so a counted fact can find the round live
  first: the frame's tick or the one before are both taken, as long as one moment fits the whole round. Each round
  has `liveTick` and `pinsCounted` beside the raw `pinsBegun`; the pin intervals are never changed.
- **Records from before the hotfix** (canary matches 1479 and 1480) counted a round from its start. The hotfix
  changed no schema row and no API version, so they are told apart by the header's build id
  (`STAGE5_ROUND_RULE_BUILDS`), and a record of an unlisted build whose rows fit the old rule exactly and not the
  live one is read with the old rule too. `scope` says which rule was used and why (`build`, `option`, `rows`,
  `default`). One record has one rule: a round that fits only the live rule settles it for the others.
  `projectStage5(rec, { statRule: 'live' })` (or `'round'`) checks with one rule only.
- **Usercmd windows** summed per player: packets, commands, bursts, stalls, tick offsets, angle and button counts,
  net samples, flags. The short windows flushed when a player leaves and when the record stops are included
  (`partialWindows`).
- **`fake_loss` is a part of `dropped`.** The row says so ("of those, the part the sequence check found to be made
  up"), and the writer since the final review fixes of 13 December 2026 bounds it packet by packet. A window with
  `fake_loss` above `dropped` is a problem, one line each. The two images before the fix booked the sequence
  check's whole disparity (a client that sends packets with no new command runs its sequence number ahead with
  nothing dropped), so their records carry a few windows such as `fake_loss 11` beside `dropped 0`: the six windows
  of the soak of 13 December 2026, 36 units. Those builds are listed by commit in `STAGE5_RAW_FAKE_LOSS_BUILDS`
  (the first canary image `73d5728b3...`, with every build of `STAGE5_ROUND_RULE_BUILDS`, and the hotfix image
  `80bf72f86...`); in a record of one of them such a window is counted, not a problem. A header that names another
  commit, or none, is read as a fixed writer. `usercmdFakeLoss` (in the projection and in `report.stage5`) says
  the rule, what decided it (`build` or `default`) and the number of such windows (`overDropped`). The sums stay
  the file's own numbers under either rule: nothing is repaired. The game's own handling of the packets did not
  change; only the number in the window did.
- **A pop beside bile.** `record.skill_boomer_pop` means the boomer put bile on nobody, neither by vomit nor by
  his blast. The writer before the fixes took the game's `splashed` (`record.boomer_explode`, the count of every
  living survivor who wears bile when the boomer dies, whoever covered him), so a clean kill lost its pop while
  another boomer's bile was still about. The writer since the fixes asks what this boomer's own bile did, so a pop
  can now stand beside `splashed 1`. `stage5PopBesideBile` finds such a pop from the record itself (the
  `record.boomer_explode` just before it: same tick, same boomer, `splashed` not 0), and the skill counts carry it
  twice: in `boomer_pops`, and in `boomer_pops_beside_bile`, which is not a legacy key. A record of an older
  writer never has such a pair. `record.boomer_explode` itself and the game's `boomer_exploded` event are
  unchanged.
- **Problems.** Anything in the stream that disagrees with itself (rows against totals, pins against rows, skill
  frames against rows) is listed in `problems`; nothing is repaired.

The shadow upload stores the projection with its report: `report.stage5` (`stage5ReportSection`, plain JSON). It
is kept beside the comparison and does not enter the verdict.

### Stage 5 parity with the legacy lines

Before `l4d2_skill_detect`'s detectors and the four telemetry plugins are retired, the stream must be shown to say
what they say. `compareStage5Parity` (`src/mapiStage5Parity.ts`) compares the projection of one or more records
with legacy lines of the same span, per player and stat key:

    npx tsx scripts/mapi-stage5-parity.ts --record map1.mapirec --record map2.mapirec ... \
        --legacy match-console.log [--baseline lines-at-the-start.txt] [--round-stat <n>|all] [--record-round <k>] \
        [--scope live|round|all] [--no-skill-detect] [--json]

- `--legacy` is any text with the lines in it (a dump, a log, or both): `SKILL`, `STAT` and `LIVESTAT` lines are
  match totals (the latest value of each key wins), `ROUND_STAT` lines are one half's own counts, kept as blocks.
  Lines of another kind are skipped. The lines' HMAC is not checked here.
- The span must be the same on both sides. Match totals: give every record of the match, or subtract a
  `--baseline` taken where the records begin.
- One half: `--round-stat <n>` picks the n-th `ROUND_STAT` block, and on the record side ONLY the stat round of that
  block's half. A record is one map and holds both halves, so a block set against a whole record would set one half
  against two. When several rounds have the block's half (several maps' records, a restarted round), the blocks of
  that half pair with those rounds in order if there are as many of the one as of the other; otherwise name the
  round with `--record-round <k>` (the k-th counted round of the records in play order; the error lists them).
  `--round-stat all` adds every block up and compares with every counted round. The report's warnings name what
  was compared.
- Totals lines print every key they carry, a zero too. A key that no `SKILL`, `STAT` or `LIVESTAT` line of the
  source carries was not stated: it is not compared and is listed as `legacy not stated`. (The 10 second `LIVESTAT`
  line has a subset of the keys: no `clears`, `insta_clears`, `pounce_damage_high` or `tongue_clears`. The full set
  comes once at the map's end and in the dump, so the log of a map that was cut short has the subset only.)
  `ROUND_STAT` lines carry nonzero keys only; there a missing key is a zero.
- Scope: pug-match counts only while the match is live, the record writes a frame whenever the event happens. The
  default scope is `live` when every record has phase frames, else `round`. When a key differs but another scope
  equals the legacy number, the finding says so.
- Exit status: 0 parity, 1 mismatch, 2 incomplete or empty, 64 bad usage.

Three skill keys are read by pug-match's own rule, which is not the frame's plain reading (found on the first real
8 player records, canary matches 1479 and 1480):

- `pounce_damage_high` adds `floor(calc_damage)` of EVERY `record.skill_hunter_high_pounce`, whatever `high` says.
  That is the `actualDamage` skill detect hands to `OnHunterHighPounce` (the distance formula, floored), which
  pug-match adds for each forward. It is not the frame's `damage`: the game deals at least 1 for any landed pounce,
  the formula gives 0 below the minimum range, so a point blank pounce (`damage` 1, `calc_damage` 0) adds nothing.
  `dps_landed` counts the frames with `high` 1.
- `insta_clears` is `since_pin_ticks` over 0 and under 0.75 s (the landing of a pounce, the start of a CHOKE). The
  frame's `instant` is measured from the grab for a tongue and is not used. The time is a binary32 number, as the
  game holds it: `Math.fround(ticks * tick_interval) < 0.75`. At 100 Hz 74 ticks are an insta clear and 75 (0.75 s
  exactly as a float, 0.74999998 in double precision) are not; at 128 Hz 95 are and 96 are not.
- `tongue_clears` is a smoker's `record.skill_special_clear` with `since_pin_ticks` -1 whose `record.pin_end`
  (written right before it) has reason `cleared_by_kill`: pug-match credits the killer of the smoker, not whoever
  broke the tongue by a shove or by damage.

Keys are compared by class:

| Class | Keys | A difference is |
| --- | --- | --- |
| exact | the 23 skill keys counted from skill frames (`skeets`, `team_skeets`, `skeets_hurt`, `skeet_assists`, the three weapon keys, `deadstops`, `boomer_pops`, `crowns`, `draw_crowns`, `tongue_cuts`, `self_clears`, `rock_skeets`, `clears`, `insta_clears`, `dps_landed`, `pounce_damage_high`, `biles_landed`, `survivors_biled`, `tank_rocks_landed`, `times_skeeted`, `times_deadstopped`) and `sikill`, `ck`, `rev` from the rows | a mismatch |
| bounded | `sidmg` (legacy credits a kill with the health it last saw on the victim), `tank_damage` (legacy adds reported damage: the overkill of the hit that kills the tank), `ff` (legacy counts self damage), `damage_as_si` (legacy adds reported damage, the row applied damage; both include damage to an incapacitated survivor), `tongue_clears` (legacy also credits a kill within 2 s after the tongue let go for another reason) | a known difference when legacy is larger, a mismatch when the record is larger |
| loose | `boom_successes` (once per boomer life against once per vomit) | a known difference |
| absent | `boomed_vomit`, `boomed_proxy` (the row credits the survivor, legacy the boomer: only the sums are stated), `tank_punches`, `boomer_spawns`, `dmg_as_*`, `dmg_to_incapped`, `quad_caps`, `times_quadded`, and the per weapon keys of a `ROUND_STAT` line (`w_<weapon>_sidmg`, `_tankdmg`, `_sikill`, `_cikill`: listed as four sums, each checked against the legacy key it splits) | not comparable, listed |

Verdict: `mismatch` if any exact or bounded key is wrong; `incomplete` if nothing is wrong but a record is partial
or was cut by `record.overflow` (agreement then proves nothing); `empty` if nothing was compared; else `parity`.
The report also lists what only the record counts (`special_shoves`, `boomer_pop_stops`, `bhop_streaks`,
`car_alarms`, `boomer_pops_beside_bile`), record credit that has no SteamID (bots), players on one side only, and
the projection's own problems.

**`boomer_pops` can differ from `l4d2_skill_detect` by one per boomer kill, in two ways.** The legacy detector
gives a pop only while `boomer_exploded` says no survivor wears bile (`splashedbile`, the game's count of
everybody who is covered, another boomer's bile included) and no `player_now_it` named this boomer. The record's
writer since the final review fixes of 13 December 2026 asks what this boomer's own vomit and blast did.

| Case | Record | Legacy | In the comparison |
| --- | --- | --- | --- |
| A clean kill while another source's bile is still on a survivor | pop | no pop | The record marks it itself (the pop's own `record.boomer_explode` has `splashed 1`), so such pops are left out of the compared `boomer_pops` and listed as the record only key `boomer_pops_beside_bile`. The key stays exact, and the item carries a note when pops were left out. |
| His vomit landed only on survivors who were covered already (no new `player_now_it`), and their bile had run out when he died | no pop | pop | Rare. Nothing in the record marks it, so it shows as a `boomer_pops` mismatch of 1 to be read by hand. |

The rows' `boomer_pops` counter (`record.player_round_stats`) counts every pop the writer wrote, the ones beside
bile included: it follows the record's rule, not the legacy one. A record of a writer before the fixes has no pop
beside `splashed 1`, so nothing is left out there and the comparison is what it was.

## Live feed (off by default)

A record can be read while it is written. A sidecar on the game box sends the growing `.mapirec.part` in chunks;
the site decodes each chunk as it arrives and hands every whole frame to the viewers of the match as one JSON
event.

**Delay: 0 s** (Ruling 685 c2: no artificial server or feed delay). An event reaches its listeners inside the
request that brought its bytes; there is no timer and no queue. `MAPI_LIVE_DELAY_MS` may set a delay (whole ms, 0 to
600000); it is optional and 0 by default. With a delay a public event is released when its arrival time plus the
delay has passed and, while the file still grows, its tick is that far behind the newest tick received.

Switching it on:

| Variable | Value |
| --- | --- |
| `MAPI_LIVE_INGEST` | exactly `1` |
| `MAPI_LIVE_TOKEN` | not empty after trimming (the sidecar's transport secret) |
| `MAPI_BOX_HMAC_SECRETS` / `MAPI_BOX_HMAC_SECRETS_FILE` | the box secrets (above). A live chunk is always signed: with no secret configured the feed stays off. |
| `MAPI_LIVE_DELAY_MS` | optional, default `0`. A value that is not 0 to 600000 keeps the feed off. |

`POST /api/mapi/live-chunk` (protocol `mapi-live-v1`), body = the next bytes of the file, at most 256 KiB:

| Header | Value |
| --- | --- |
| `x-mapi-live-token` | the transport secret; wrong or missing is a 404 |
| `x-mapi-server` | the box id |
| `x-mapi-match`, `x-mapi-attempt`, `x-mapi-map`, `x-mapi-half` | the slot, as for the upload |
| `x-mapi-file-started` | the `<unix>` of the `.part` name (a restarted round is a new file) |
| `x-mapi-offset` | byte offset of this chunk in the file |
| `x-mapi-sha256` | sha256 of the body |
| `x-mapi-sent-ms` | the sender's wall clock, ms |
| `x-mapi-signature` | `sha256=` HMAC-SHA256(the box's secret, S) |

    S = "mapi-live-v1\n" + server + "\n" + match + "\n" + attempt + "\n" + map + "\n" + half + "\n" + file_started
        + "\n" + offset + "\n" + length + "\n" + sha256 + "\n" + sent_ms

Checks, in order: token (404), headers (400), size (413), signature with the box's own secret (401; an unknown
box gets the same answer), the sender's clock within 60 s of the site's (401), all before the body is read; then
the offset against the stored length (409 with `stored`, where the sidecar resumes; a chunk the site already has
is `200 duplicate: true`), the body against its sha256 (400), the decode (422: the first bytes must be a `MAPIREC1`
record with a schema frame), the identity (409: the record names another match or map; 404: PUG does not know the
match). One file a slot: a later `x-mapi-file-started` takes the slot over, an earlier one and another box are 409.
Nothing follows `record.end` (409). Answer on 200: `{ ok, duplicate, stored, frames, ended, feed }`.

Viewers (public audience only):

| Route | What |
| --- | --- |
| `GET /api/mapi/live` | the feeds being written: public id, match, map, files, cursor; and `delayMs` |
| `GET /api/mapi/live/:publicId/events?after=<cursor>` | the newest events as JSON |
| `GET /api/mapi/live/:publicId/stream` | Server-Sent Events as they arrive; resumes from `Last-Event-ID` |

An event is `{ n, attempt, mapOrdinal, half, fileStarted, index, id, name, tick, at, v, names }`: `n` is the cursor,
`v` the frame's fields (a 64 bit number is a decimal string), `names` the names of a Stage 5 row's enum fields. A
late joiner first gets the kept frames (header, round start, each player's identity) and the newest 4096 events.

With no delay the content rule is the only anti-ghosting control, so the public audience is an allow-list
(`LIVE_PUBLIC_ROWS`): round start and end, match phase, player identity, match identity, the 18 skill events, the
round stat rows and totals, pin start and end, `record.overflow`, `record.end`, and of `record.header` only the
API version, the map, the match id and the tick interval. A row the list does not name is not public, whatever a
later API adds. `record.usercmd_window` and every other row go to the `admin` audience, which is never delayed and
which no route serves: it belongs behind the site login.

The feed is memory only (at most 16 matches, a feed nothing feeds for 15 minutes is dropped). After a site restart
the sidecar's next chunk gets 409 with `stored: 0` and starts over. It writes nothing to PUG.

Open before it goes live:

- The sidecar (`mapi-live-push` in mapi-tools) is not built; nothing sends chunks.
- No page reads the feed, and the admin audience has no route.
- The box ids and secrets are not provisioned.
- The public allow-list was drawn for a feed with no delay. It should be read again by the owner before the first
  public match: a row is public only if both teams already see the event happen.

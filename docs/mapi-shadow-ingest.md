# Mod API match record: TypeScript reader and shadow ingest

Status: reader and comparison built and tested; upload endpoint stubbed, OFF, not wired into `src/server.ts`.
Plan: `analysis/mod-api-roundtable-2026-12-05/MOD-API-PLAYBOOK.md`, owner decision 4 and "TypeScript reader and
shadow ingest". Rule that governs all of it: **the signed PUG feed and the sm_pug_dump stay the authority.** Nothing
here writes to `matches`, `match_rounds`, ratings or any live table, and nothing a report says is read by a result.

## Pieces

| File | What |
| --- | --- |
| `src/mapiRecord.ts` | Schema-driven `MAPIREC1` reader. Pure, no native code. |
| `src/mapiShadowCompare.ts` | Compares one decoded record with PUG's dump, booking and balance inventory. Pure. |
| `src/mapiShadowIngest.ts` | The upload route (`mapiShadowRoutes`), disabled by default. |
| `tests/mapiRecord*.test.ts`, `tests/mapiShadow*.test.ts` | Unit, negative and parity tests. |
| `tests/fixtures/mapiRecord/` | A real wave 3b record, mapi-tools' decoding of it (gzip JSON), and the Python and C++ normalisers the parity test runs. |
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
- `completeness.status`: `truncated` (cut mid-frame), `partial` (no header, a round started and never ended, or
  `record.overflow` dropped frames), else `complete`. The format has no end-of-file frame (`endMarker: false`), so a
  cut exactly between frames after the last round end still reads complete; the gap report asks for one.

Parity: `tests/mapiRecord.parity.test.ts` decodes the same bytes with this reader, mapi-tools' Python reader and the
C++ reader (compiled from the read-only l4d-source checkout with g++), and requires identical normal forms field for
field, over the real record, a synthetic file with every value type, the negative controls and 12 random
corruptions. Without those checkouts it still checks against the committed Python output.

## Shadow compare

`compareRecordWithPug(record, context)` returns a report with `authority: 'pug-dump'` and items in five lists:

- `matched` / `mismatched`: both sides have the value. Map (booking and dump), match id, build commit, match config
  name and sha256, the half's `record.round_start`, and each record number delivered through a cvar against the
  inventory's `c:` value (numeric text compared as numbers, so `6000` equals `6000.000000`).
- `missingInRecord`: PUG knows it, the record does not carry it: match id (empty today), attempt (no field), build
  commit (generic label today), watched cvars no record number explains.
- `recordOnly`: rule values, numbers delivered to a cell, files and mods PUG has nothing to compare with.
- `notComparable`: both sides have it in different hash forms (record sha256 against inventory `size.fnv32`).
- `warnings`: partial or truncated file, undecoded frames, value budget, and the missing end marker.

`verdict` is `incomplete` for any file that is not complete (a partial file's mismatches may only be missing data),
`disagree` for a complete file with a mismatch, else `agree`. A disagreement is a finding about the record. It never
changes PUG.

## Upload endpoint contract (stub)

Not registered anywhere. To try it in a dev server, register it explicitly:

```ts
await app.register(mapiShadowRoutes, {
  enabled: process.env.MAPI_SHADOW_INGEST === '1',
  token: process.env.MAPI_SHADOW_TOKEN ?? null,
  pugContext: (k) => /* read-only lookup: booking map, dump, inventory for k */ null,
});
```

With `enabled` false or no token the route does not exist (404 like any unknown path).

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

One slot per (match, attempt, map, half).

| Case | Answer |
| --- | --- |
| bad or missing headers, body digest differs | 400 |
| bytes are not a record (magic, format, schema, size) | 422 with the reader's error code |
| claimed `complete`, file reads truncated or partial | 422 with the reasons; never stored as complete |
| PUG does not know the match or map | 404 |
| record header names another match id (once written) or another map | 409 |
| same bytes as the slot holds | 200 `duplicate: true`, nothing changes |
| slot holds a partial file and the new bytes extend it (old bytes are a prefix) | 200 `superseded: true` |
| slot holds a complete file, or a partial one the new bytes do not extend | 409 |
| otherwise | 200, stored with its shadow report |

Answer body on 200: `{ ok, slot: "match:attempt:map:half", duplicate, superseded, final, verdict }`.

The store is an interface (`ShadowStore`); the stub keeps uploads in memory. A durable store would be a table of its
own (slot key, sha256, size, final, received_at, report JSON, the bytes or an R2 key), never a column on an existing
match table.

Open before it goes live: the playbook also wants the record signed with the same HMAC as the log lines; the token
here is a transport secret, not a signature over the bytes.

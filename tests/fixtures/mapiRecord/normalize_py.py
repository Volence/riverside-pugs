"""Print mapi-tools' decoding of a MAPIREC1 file in the normal form of src/mapiRecord.ts (normalizeMapiRecord).

Usage: python3 -I -B normalize_py.py <mapi-tools dir> <file.mapirec>
Prints {"ok": true, "record": {...}, "judge": {...}} or {"ok": false, "error": "..."} as JSON. "judge" is the
reader's own verdict on the file (completeness, last_tick, end_reason: mapi-tools 3991e0b and later, API 0.8);
an older mapi-tools has none and the key is left out.
Read-only: it imports mapi_tools.record and reads one file.
"""
from __future__ import annotations

import hashlib
import json
import math
import sys

SAFE = 2**53 - 1


def norm(v):
    if isinstance(v, bool):
        return int(v)
    if isinstance(v, int):
        return v if -SAFE <= v <= SAFE else str(v)
    if isinstance(v, float):
        if math.isnan(v):
            return "nan"
        if math.isinf(v):
            return "inf" if v > 0 else "-inf"
        return v
    if isinstance(v, str):
        return v
    if isinstance(v, (list, tuple)):
        return [norm(x) for x in v]
    if isinstance(v, dict):
        return {k: norm(x) for k, x in v.items()}
    raise TypeError(type(v))


def main() -> int:
    sys.path.insert(0, sys.argv[1])
    from mapi_tools.record import RecordError, read_record_bytes

    data = open(sys.argv[2], "rb").read()
    try:
        r = read_record_bytes(data)
    except RecordError as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        return 0
    out = {
        "format": r.format,
        "size": r.size,
        "truncated": r.truncated,
        "undecoded": r.undecoded,
        "value_budget_hit": r.value_budget_hit,
        "warning": r.warning,
        "schema_sha256": hashlib.sha256(r.schema_text.encode("utf-8")).hexdigest(),
        "frames": [
            {
                "index": f.index,
                "id": f.id,
                "name": f.name,
                "decoded": f.decoded,
                "length": f.length,
                "value": norm(f.value) if f.decoded else None,
                "raw_hex": "" if f.decoded else f.raw_hex,
            }
            for f in r.frames
        ],
    }
    res = {"ok": True, "record": out}
    if hasattr(r, "completeness"):
        res["judge"] = {"completeness": r.completeness, "last_tick": r.last_tick, "end_reason": r.end_reason}
    print(json.dumps(res, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

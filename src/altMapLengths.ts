// Map length lookup for health-run scoring hr2. The table itself, its source
// and how to refresh it are in src/altMapLengthTable.ts. hr1 rows never
// carried a length, so a map missing there cannot be recalculated.
import { ALT_MAP_LENGTHS, ALT_MAP_LENGTH_BEFORE } from './altMapLengthTable.js';
import { mirrorOriginal } from './mapMultipliers.js';

export { ALT_MAP_LENGTHS, ALT_MAP_LENGTH_BEFORE };

const KNOWN: ReadonlySet<string> = new Set(Object.keys(ALT_MAP_LENGTHS));

/** The length of a map, or null for a map not in the table. A mirror
 *  (`l4d_vs_mX`) not in the table takes its original's. With `endedAt` (a
 *  match's `ended_at`, UTC `YYYY-MM-DD ...`), a map whose length changed gives
 *  the length it had then. */
export function altMapLength(map: string, endedAt: string | null = null): number | null {
  const key = map.toLowerCase();
  const own = ALT_MAP_LENGTHS[key] !== undefined ? key : mirrorOriginal(key, KNOWN);
  if (own === null) return null;
  const old = ALT_MAP_LENGTH_BEFORE[own];
  // A mirror not in the table falls back to its original, dated value included.
  if (old && endedAt !== null && endedAt.slice(0, 10) < old.before) return old.length;
  return ALT_MAP_LENGTHS[own];
}

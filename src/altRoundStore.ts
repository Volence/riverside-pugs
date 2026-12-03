// Shadow store for health-run scoring: one match_round_alt row per half and
// rule. Nothing here touches match_rounds or any real result.
import type { DB } from './db.js';
import type { AltRoundFields } from './logParse.js';

/** Write one half's alt score. The completion dump is authoritative: a 'dump'
 *  write always replaces, a 'udp' write never overwrites a 'dump' row (a late
 *  or duplicated datagram must not undo the dump). The health curve is stored
 *  as its 21 values comma separated (`curve`, as the plugin sends it) and the
 *  tank window as two columns; all three NULL for a line without them. hr2's
 *  map length, walking pool, tank damage share and points, and 0.3.54's hold
 *  ground (hold_units, hold_bad) and rule numbers (cfg, cfg_bad) are NULL when the line did not
 *  carry them. */
export function upsertAltRound(db: DB, matchId: number, ordinal: number, f: AltRoundFields, source: 'udp' | 'dump'): void {
  const r = f.raw;
  db.prepare(
    `INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
       ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source, curve, tank_open, tank_close,
       map_len, walk_pool, tank_dmg, tank_dmg_pts, hold_units, cfg, cfg_bad, hold_bad)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (match_id, ordinal, half, rule) DO UPDATE SET
       surv_team = excluded.surv_team, walk = excluded.walk, tank = excluded.tank, door = excluded.door,
       walk_mult = excluded.walk_mult, door_mult = excluded.door_mult,
       ws = excluded.ws, wt = excluded.wt, wr = excluded.wr, ts = excluded.ts, tt = excluded.tt, tr = excluded.tr,
       ds = excluded.ds, dt = excluded.dt, dr = excluded.dr,
       tank_pct = excluded.tank_pct, tank_by = excluded.tank_by, tanks = excluded.tanks,
       survivors_in = excluded.survivors_in, source = excluded.source,
       curve = excluded.curve, tank_open = excluded.tank_open, tank_close = excluded.tank_close,
       map_len = excluded.map_len, walk_pool = excluded.walk_pool, tank_dmg = excluded.tank_dmg,
       tank_dmg_pts = excluded.tank_dmg_pts, hold_units = excluded.hold_units, cfg = excluded.cfg,
       cfg_bad = excluded.cfg_bad, hold_bad = excluded.hold_bad
     WHERE excluded.source = 'dump' OR match_round_alt.source = 'udp'`,
  ).run(matchId, ordinal, f.half, f.rule, f.surv, f.walk, f.tank, f.door, f.walkMult, f.doorMult,
    r.ws, r.wt, r.wr, r.ts, r.tt, r.tr, r.ds, r.dt, r.dr, f.tankPct, f.tankBy, f.tanks, f.survivorsIn, source,
    f.curve ? f.curve.join(',') : null, f.tankOpen ?? null, f.tankClose ?? null,
    f.mapLen ?? null, f.walkPool ?? null, f.tankDmg ?? null, f.tankDmgPts ?? null,
    f.holdUnits ?? null, f.cfg ?? null, f.cfgBad ? 1 : null, f.holdBad ? 1 : null);
}

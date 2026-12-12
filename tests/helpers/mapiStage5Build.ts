/** Builds MAPIREC1 files that carry the Stage 5 stat stream, for tests. The Stage 5 frames are laid down by
 *  encodeStage5Frame (src/mapiStage5.ts), which tests/mapiStage5.test.ts proves byte-equal to the game's writer. */
import { HANDLE_NONE } from '../../src/mapiRecord.js';
import { encodeStage5Frame, stage5RowByName, stage5SchemaLines, type Stage5Fields, type Stage5Name } from '../../src/mapiStage5.js';
import { RecBytes, TEST_SCHEMA, countFrames, endFrame, fileHead, frame, headerPayload, type HeaderOpts } from './mapiRecordBuild.js';

export const PHASE_ROW = 'record 0x0D01 record.match_phase_change tick:u32 seq:u32 from:u8 to:u8 cause:u8';
/** The synthetic 0.8 schema plus the phase row and the Stage 5 rows and enum values of API 1.1. */
export const STAGE5_TEST_SCHEMA = [TEST_SCHEMA, PHASE_ROW, ...stage5SchemaLines()].join('\n');

let seq = 0;

/** One Stage 5 frame: the named fields, every other field 0 (a handle: none). seq counts up by itself. */
export function s5<N extends Stage5Name>(name: N, tick: number, fields: Partial<Stage5Fields<N>> = {}): Buffer {
  const row = stage5RowByName(name)!;
  const v: Record<string, number> = {};
  for (const [f, t] of row.fields) v[f] = t === 'handle' ? HANDLE_NONE : 0;
  Object.assign(v, fields, { tick });
  if ((fields as Record<string, number>).seq === undefined) v.seq = ++seq;
  return encodeStage5Frame(name, v as Stage5Fields<N>);
}

/** match.phase_kind: 2 ready_up, 4 live, 5 paused, 7 round_end. */
export const phase = (tick: number, to: number, from = 0) => frame(0x0d01, new RecBytes().u32(tick).u32(tick).u8(from).u8(to).u8(0).bytes());
export const overflow = (tick: number, o: { limit?: number; frames?: number; bytes?: number; final?: boolean } = {}) =>
  frame(0x0c18, new RecBytes().u32(tick).u32(tick).u32(o.limit ?? 4096).u32(o.frames ?? 0).u32(o.bytes ?? 0).u8(o.final ? 1 : 0).bytes());

export interface Stage5BuildOpts {
  header?: HeaderOpts;
  frames: Buffer[];
  /** false: no record.end (a file still being written). A number: the end reason (default 1 map_end). */
  end?: boolean | number;
  endTick?: number;
  schema?: string;
}

/** Schema, header, the given frames, then record.end. */
export function buildStage5Record(o: Stage5BuildOpts): Buffer {
  const body = Buffer.concat([
    frame(0x0c01, new RecBytes().str(o.schema ?? STAGE5_TEST_SCHEMA).bytes()),
    frame(0x0c02, headerPayload(o.header ?? { matchId: '5150' })),
    ...o.frames,
  ]);
  if (o.end === false) return Buffer.concat([fileHead(), body]);
  return Buffer.concat([fileHead(), body, endFrame(o.endTick ?? 99999, countFrames(body), typeof o.end === 'number' ? o.end : 1)]);
}

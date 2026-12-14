import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeServerCleaner, SPEC_FOLD_CVAR, type CleanerRcon } from '../src/serverCleaner.js';
import { subscribeAdminEvents, type AdminEvent } from '../src/adminFeed.js';
import type { ServerRow } from '../src/serverPool.js';

const SERVER = { id: 1, name: 'Dallas', host: '10.0.0.1', rcon_port: 27015, rcon_password: 'pw' } as unknown as ServerRow;

/** A scripted rcon: one entry per connection, in order. */
function fakeRcon(script: Array<Partial<CleanerRcon> & { log: string[] }>) {
  let n = 0;
  return (): CleanerRcon => {
    const me = script[n++];
    if (!me) throw new Error('more connections than scripted');
    return {
      connect: me.connect ?? (async () => { me.log.push('connect'); }),
      exec: me.exec ?? (async (cmd) => { me.log.push(`exec ${cmd}`); return ''; }),
      send: me.send ?? (async (cmd) => { me.log.push(`send ${cmd}`); }),
      waitClosed: me.waitClosed ?? (async (ms) => { me.log.push(`waitClosed ${ms}`); return true; }),
      close: me.close ?? (() => { me.log.push('close'); }),
    };
  };
}
const passwordReply = (v: string) => `"sv_password" = "${v}" ( def. "" )\n notify\n - Server password`;

const RELOAD = 'sm plugins load_unlock; sm plugins load l4d2_spec_stays_spec.smx; sm plugins load_lock; l4d_score_mode 0';
/** What a box says when asked for the cvar of the game's own spec_stays_spec
 *  fold. A Mod API server.so echoes it, in the two shapes srcds prints a
 *  cvar (at its default, and off it); every other server.so does not know it. */
const FOLD_ON = `"${SPEC_FOLD_CVAR}" = "1"\n - Stage 4 fold`;
const FOLD_OFF = `"${SPEC_FOLD_CVAR}" = "0" ( def. "1" )\n - Stage 4 fold`;
const FOLD_UNKNOWN = `Unknown command "${SPEC_FOLD_CVAR}"`;
/** One scripted first connection: answers the fold question with `fold` (or
 *  throws it) and every other command with nothing, logging all of them. */
function box(fold: string | Error) {
  const me = {
    log: [] as string[],
    exec: async (cmd: string) => {
      me.log.push(`exec ${cmd}`);
      if (cmd !== SPEC_FOLD_CVAR) return '';
      if (fold instanceof Error) throw fold;
      return fold;
    },
  };
  return me;
}
/** A read-back connection that finds the standing password in place. */
function readBack() {
  const me = { log: [] as string[], exec: async (cmd: string) => { me.log.push(`exec ${cmd}`); return passwordReply('njd'); } };
  return me;
}

let unsub: (() => void) | null = null;
afterEach(() => { unsub?.(); unsub = null; vi.restoreAllMocks(); });

describe('makeServerCleaner', () => {
  it('on a box without the fold: reloads the spec plugin, aborts the match, sends secrets.cfg without waiting for an answer, then reads the password back on a fresh connection', async () => {
    const first = box(FOLD_UNKNOWN);
    const second = readBack();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clean = makeServerCleaner({ rcon: fakeRcon([first, second]), resetMap: () => 'l4d_hospital01_apartment', dropWaitMs: 1500 });
    await clean(SERVER, 'tok', { teardown: false, restart: false, force: false } as any);
    expect(first.log).toEqual([
      'connect',
      `exec ${SPEC_FOLD_CVAR}`,
      `exec ${RELOAD}`,
      'exec sm_pug_abort tok',
      'send exec secrets.cfg',
      'waitClosed 1500',
      'close',
    ]);
    expect(second.log).toEqual(['connect', 'exec sv_password', 'close']);
    expect(errors).not.toHaveBeenCalled();
  });

  it.each([
    ['the fold on (the cvar at its default)', FOLD_ON],
    ['the fold switched off (the plugin file is gone all the same)', FOLD_OFF],
  ])('on a Mod API box with %s: no plugin load and no touch of the plugin lock, score mode still reset, abort and password restore as ever', async (_what, reply) => {
    const first = box(reply);
    const second = readBack();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clean = makeServerCleaner({ rcon: fakeRcon([first, second]), resetMap: () => 'l4d_hospital01_apartment', dropWaitMs: 1500 });
    await clean(SERVER, 'tok', { teardown: true, restart: false, force: false } as any);
    expect(first.log).toEqual([
      'connect',
      `exec ${SPEC_FOLD_CVAR}`,
      'exec l4d_score_mode 0',
      'exec sm_pug_abort tok teardown l4d_hospital01_apartment',
      'send exec secrets.cfg',
      'waitClosed 1500',
      'close',
    ]);
    expect(first.log.join('\n')).not.toMatch(/sm plugins|spec_stays_spec\.smx|load_unlock|load_lock/);
    expect(second.log).toEqual(['connect', 'exec sv_password', 'close']);
    expect(errors).not.toHaveBeenCalled();
  });

  it('on a Mod API box without a token: score mode reset and password restore, no abort', async () => {
    const first = box(FOLD_ON);
    const clean = makeServerCleaner({ rcon: fakeRcon([first, readBack()]), resetMap: () => 'm' });
    await clean(SERVER, null, { teardown: false, restart: false, force: false } as any);
    expect(first.log).toEqual(['connect', `exec ${SPEC_FOLD_CVAR}`, 'exec l4d_score_mode 0', 'send exec secrets.cfg', 'waitClosed 2000', 'close']);
  });

  it('on a Mod API box a failed score mode reset is logged and the abort and password restore still run', async () => {
    const first = {
      log: [] as string[],
      exec: async (cmd: string) => {
        first.log.push(`exec ${cmd}`);
        if (cmd === 'l4d_score_mode 0') throw new Error('rcon exec timeout: ' + cmd);
        return cmd === SPEC_FOLD_CVAR ? FOLD_ON : '';
      },
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clean = makeServerCleaner({ rcon: fakeRcon([first, readBack()]), resetMap: () => 'm' });
    await clean(SERVER, 'tok', { teardown: false, restart: false, force: false } as any);
    expect(first.log).toEqual(['connect', `exec ${SPEC_FOLD_CVAR}`, 'exec l4d_score_mode 0', 'exec sm_pug_abort tok', 'send exec secrets.cfg', 'waitClosed 2000', 'close']);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('score mode reset failed on Dallas');
  });

  it.each([
    ['an empty reply', ''],
    ['the echo of another cvar', '"mapi_record" = "2" ( def. "0" )'],
    ['the name without a value', `${SPEC_FOLD_CVAR}: server console only`],
  ])('an answer that is not the echo of the fold cvar (%s) is read as a box that still has the plugin', async (_what, reply) => {
    const first = box(reply);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clean = makeServerCleaner({ rcon: fakeRcon([first, readBack()]), resetMap: () => 'm' });
    await clean(SERVER, 'tok', { teardown: false, restart: false, force: false } as any);
    expect(first.log).toEqual(['connect', `exec ${SPEC_FOLD_CVAR}`, `exec ${RELOAD}`, 'exec sm_pug_abort tok', 'send exec secrets.cfg', 'waitClosed 2000', 'close']);
    expect(errors).not.toHaveBeenCalled();
  });

  it('a fold question that fails or times out is logged, not thrown: the full reload line (with the score mode reset) still runs, then the abort and the password restore', async () => {
    const first = box(new Error(`rcon exec timeout: ${SPEC_FOLD_CVAR}`));
    const second = readBack();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clean = makeServerCleaner({ rcon: fakeRcon([first, second]), resetMap: () => 'm' });
    await expect(clean(SERVER, 'tok', { teardown: true, restart: false, force: false } as any)).resolves.toBeUndefined();
    expect(first.log).toEqual([
      'connect',
      `exec ${SPEC_FOLD_CVAR}`,
      `exec ${RELOAD}`,
      'exec sm_pug_abort tok teardown m',
      'send exec secrets.cfg',
      'waitClosed 2000',
      'close',
    ]);
    expect(second.log).toEqual(['connect', 'exec sv_password', 'close']);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain(`could not ask Dallas for ${SPEC_FOLD_CVAR}`);
  });

  it.each([
    ['a box without the fold', FOLD_UNKNOWN],
    ['a Mod API box', FOLD_ON],
  ])('abortOnly (a refused release on a Saferoom box) on %s sends sm_pug_abort and nothing else: no fold question, no reload, no score mode line', async (_what, reply) => {
    const first = box(reply);
    const clean = makeServerCleaner({ rcon: fakeRcon([first]), resetMap: () => 'm' });
    await clean(SERVER, 'tok', { teardown: false, restart: false, abortOnly: true });
    expect(first.log).toEqual(['connect', 'exec sm_pug_abort tok', 'close']);
  });

  it('abortOnly without a token opens no connection at all', async () => {
    const first = box(FOLD_ON);
    const clean = makeServerCleaner({ rcon: fakeRcon([first]), resetMap: () => 'm' });
    await clean(SERVER, null, { teardown: false, restart: false, abortOnly: true });
    expect(first.log).toEqual([]);
  });

  it('skips the abort without a token and still restores and checks the password', async () => {
    const first = { log: [] as string[] };
    const second = { log: [] as string[], exec: async () => passwordReply('x') };
    const clean = makeServerCleaner({ rcon: fakeRcon([first, second]), resetMap: () => 'm' });
    await clean(SERVER, null, { teardown: false, restart: false, force: false } as any);
    expect(first.log).toEqual([
      'connect',
      `exec ${SPEC_FOLD_CVAR}`,
      `exec ${RELOAD}`,
      'send exec secrets.cfg',
      'waitClosed 2000',
      'close',
    ]);
  });

  it('raises an admin problem when the password reads back empty, and only logs when it cannot be read', async () => {
    const events: AdminEvent[] = [];
    unsub = subscribeAdminEvents((e) => { events.push(e); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clean = makeServerCleaner({
      rcon: fakeRcon([{ log: [] }, { log: [], exec: async () => passwordReply('') }, { log: [] }, { log: [], exec: async () => 'Unknown command' }]),
      resetMap: () => 'm',
    });
    await clean(SERVER, null, { teardown: false, restart: false, force: false } as any);
    expect(events).toEqual([{ kind: 'problem', text: expect.stringContaining('Dallas has no server password') }]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('EMPTY');

    await clean(SERVER, null, { teardown: false, restart: false, force: false } as any);
    expect(events).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(2);
    expect(String(errors.mock.calls[1][0])).toContain('could not read sv_password back');
  });

  it('a failed fold question, reload or abort is logged and does not stop the password restore; a failed connect propagates and skips the read-back', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = {
      log: [] as string[],
      exec: async (cmd: string) => { first.log.push(`exec ${cmd}`); throw new Error('rcon exec timeout: ' + cmd); },
    };
    const second = { log: [] as string[], exec: async () => passwordReply('x') };
    const clean = makeServerCleaner({ rcon: fakeRcon([first, second]), resetMap: () => 'm' });
    await clean(SERVER, 'tok', { teardown: true, restart: false, force: false } as any);
    expect(first.log).toEqual([
      'connect',
      `exec ${SPEC_FOLD_CVAR}`,
      `exec ${RELOAD}`,
      'exec sm_pug_abort tok teardown m',
      'send exec secrets.cfg',
      'waitClosed 2000',
      'close',
    ]);
    expect(errors).toHaveBeenCalledTimes(3);

    const down = { log: [] as string[], connect: async () => { throw new Error('ECONNREFUSED'); } };
    const never = { log: [] as string[] };
    const clean2 = makeServerCleaner({ rcon: fakeRcon([down, never]), resetMap: () => 'm' });
    await expect(clean2(SERVER, null, { teardown: false, restart: false, force: false } as any)).rejects.toThrow('ECONNREFUSED');
    expect(down.log).toEqual(['close']);
    expect(never.log).toEqual([]);
  });

  it('a read-back that cannot connect is logged, never thrown: the release already happened', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clean = makeServerCleaner({
      rcon: fakeRcon([{ log: [] }, { log: [], connect: async () => { throw new Error('box restarting'); } }]),
      resetMap: () => 'm',
    });
    await expect(clean(SERVER, null, { teardown: false, restart: false, force: false } as any)).resolves.toBeUndefined();
    expect(String(errors.mock.calls[0][0])).toContain('could not confirm sv_password');
  });
});

import { describe, expect, it } from 'vitest';
import { fetchSteamAliases } from '../src/steamAliases.js';

const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 });

describe('fetchSteamAliases', () => {
  it('reads the names, newest first, trimmed and capped', async () => {
    const body = [{ newname: ' Su1C1D4L 4Ng3L ', timechanged: 'x' }, { newname: '' }, { nope: 1 }, ...Array.from({ length: 12 }, (_, i) => ({ newname: `n${i}` }))];
    const names = await fetchSteamAliases('76561198000000001', ok(body));
    expect(names?.[0]).toBe('Su1C1D4L 4Ng3L');
    expect(names).toHaveLength(8);
  });

  it('gives [] for no history and null for anything else', async () => {
    expect(await fetchSteamAliases('76561198000000001', ok([]))).toEqual([]);
    expect(await fetchSteamAliases('76561198000000001', ok({ error: 1 }))).toBeNull();
    expect(await fetchSteamAliases('76561198000000001', async () => new Response('<html>', { status: 200 }))).toBeNull();
    expect(await fetchSteamAliases('76561198000000001', async () => new Response('', { status: 429 }))).toBeNull();
    expect(await fetchSteamAliases('76561198000000001', async () => { throw new Error('down'); })).toBeNull();
    expect(await fetchSteamAliases('not-an-id', ok([]))).toBeNull();
  });
});

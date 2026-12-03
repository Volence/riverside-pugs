import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DB } from '../src/db.js';
import { insertDraft, publishCampaign, deleteCampaign } from '../src/customCampaigns.js';
import { upsertPlayer } from '../src/players.js';
import { ME, OTHER, seedMatch } from './playerStats.test.js';
import {
  campaignRegistry, resolveCampaignForMap, invalidateCampaignCache, firstMapOf, stockChaptersOf,
  setMissionsDirs, poolableCampaigns, hasPlayedDownloadedCampaign, downloadMarks,
} from '../src/campaignRegistry.js';
import { addServer, setHasDlc4, serversMissingDlc4 } from '../src/serverPool.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
  invalidateCampaignCache();
});

const publish = (slug = 'dbd') => {
  insertDraft(db, {
    slug, name: 'Dead Before Dawn', vpkFilename: `${slug}.vpk`,
    sizeBytes: 1, sha256: 'a'.repeat(64), uploadedBy: null,
  }, [
    { map: 'dbd1_alley', display: 'Alley', isFinale: false },
    { map: 'dbd2_mall', display: 'Mall', isFinale: true },
  ]);
  publishCampaign(db, slug, 'Dead Before Dawn');
  invalidateCampaignCache();
};

describe('campaignRegistry', () => {
  it('lists every mirrored campaign with its maps, original and category', () => {
    const mirrors = [...campaignRegistry(db).values()].filter((c) => c.category === 'mirror');
    expect(mirrors.map((c) => c.slug)).toEqual([
      'no_mercy_mirror', 'death_toll_mirror', 'dead_air_mirror', 'blood_harvest_mirror',
      'dead_center_mirror', 'crash_center_mirror', 'dark_carnival_mirror', 'swamp_fever_mirror', 'hard_rain_mirror',
      'the_parish_mirror', 'the_passing_mirror', 'cold_stream_mirror', 'the_last_stand_mirror',
    ]);
    // 43 flipped maps across the thirteen (each keeps its unflipped finale);
    // Dead Center's mirror reuses Crash Center's mirror's first three.
    const flipped = mirrors.flatMap((c) => c.maps).filter((m) => /^(mc|l4d_(vs_)?m)/.test(m));
    expect(flipped).toHaveLength(46);
    expect(new Set(flipped).size).toBe(43);
    expect(campaignRegistry(db).get('dead_center_mirror')).toMatchObject({
      name: 'Retnec Daed', mirrorOf: 'dead_center', firstMap: 'mc1m1_hotel', requiresDlc4: true,
      maps: ['mc1m1_hotel', 'mc1m2_streets', 'mc1m3_mall', 'c1m4_atrium'],
    });
    const nm = campaignRegistry(db).get('no_mercy_mirror')!;
    expect(nm).toMatchObject({
      name: 'Ycrem On', mirrorOf: 'no_mercy', firstMap: 'l4d_vs_mhospital01_apartment',
      custom: false, requiresDlc4: false, practiceOnly: false,
    });
    expect(nm.maps).toHaveLength(5);
    expect(campaignRegistry(db).get('crash_center_mirror')).toMatchObject({
      firstMap: 'mc1m1_hotel', requiresDlc4: true, mirrorOf: 'crash_center',
    });
    for (const c of mirrors) expect(campaignRegistry(db).has(c.mirrorOf!)).toBe(true);
  });

  it('puts every campaign in a ballot category', () => {
    publish();
    const cat = (slug: string) => campaignRegistry(db).get(slug)!.category;
    expect(['no_mercy', 'death_toll', 'dead_air', 'blood_harvest'].map(cat)).toEqual(['l4d1', 'l4d1', 'l4d1', 'l4d1']);
    expect(['the_passing', 'the_parish', 'dark_carnival', 'hard_rain', 'dead_center', 'crash_center', 'swamp_fever'].map(cat))
      .toEqual(Array(7).fill('l4d2'));
    expect(cat('dbd')).toBe('custom');
    expect(cat('dead_air_mirror')).toBe('mirror');
  });

  it('resolves a mirrored map to its mirror, an unflipped finale to the original', () => {
    expect(resolveCampaignForMap(db, 'l4d_vs_mhospital03_sewers')).toBe('no_mercy_mirror');
    expect(resolveCampaignForMap(db, 'l4d_vs_hospital05_rooftop')).toBe('no_mercy');
    expect(resolveCampaignForMap(db, 'mc1m2_streets')).toBe('crash_center_mirror');
    expect(resolveCampaignForMap(db, 'l4d_mgarage01_alleys')).toBe('crash_center_mirror');
    expect(resolveCampaignForMap(db, 'l4d_mriver02_barge')).toBe('the_passing_mirror');
    expect(firstMapOf(db, 'the_last_stand_mirror')).toBe('mc14m1_junkyard');
  });

  it('lets a mirror into the pool like its original: L4D1 always, L4D2 with the pack everywhere', () => {
    const id = addServer(db, { name: 's1', host: 'h', port: 1, rconPort: 2, rconPassword: 'p', status: 'idle' });
    const slugs = () => poolableCampaigns(db).map((c) => c.slug);
    expect(slugs()).toContain('dead_air_mirror');
    expect(slugs()).not.toContain('hard_rain_mirror');
    setHasDlc4(db, id, true);
    expect(slugs()).toContain('hard_rain_mirror');
  });

  it('contains the thirteen stock campaigns, then the twelve mirrors, with no custom ones present', () => {
    expect([...campaignRegistry(db).keys()].filter((k) => !k.endsWith('_mirror')))
      .toEqual([
        'no_mercy',
        'death_toll',
        'dead_air',
        'blood_harvest',
        'dead_center',
        'dark_carnival',
        'swamp_fever',
        'hard_rain',
        'the_parish',
        'the_passing',
        'cold_stream',
        'the_last_stand',
        'crash_center',
      ]);
  });

  it('merges a published custom campaign in', () => {
    publish();
    expect(campaignRegistry(db).get('dbd')!.name).toBe('Dead Before Dawn');
  });

  // A draft is a half-finished upload. It must not be votable.
  it('leaves drafts out', () => {
    insertDraft(db, {
      slug: 'wip', name: 'WIP', vpkFilename: 'wip.vpk',
      sizeBytes: 1, sha256: 'b'.repeat(64), uploadedBy: null,
    }, [{ map: 'wip1', display: null, isFinale: true }]);
    invalidateCampaignCache();
    expect(campaignRegistry(db).has('wip')).toBe(false);
  });

  it('reports a custom campaign first map from its chapters', () => {
    publish();
    expect(firstMapOf(db, 'dbd')).toBe('dbd1_alley');
  });

  it('still reports the stock first maps as versus BSPs', () => {
    for (const slug of ['no_mercy', 'death_toll', 'dead_air', 'blood_harvest']) {
      expect(firstMapOf(db, slug)).toMatch(/^l4d_vs_/);
    }
  });
});

describe('resolveCampaignForMap', () => {
  it('resolves stock maps by prefix, with no DB lookup needed', () => {
    expect(resolveCampaignForMap(db, 'l4d_vs_farm01_hilltop')).toBe('blood_harvest');
  });

  it('resolves a custom map through its chapters', () => {
    publish();
    expect(resolveCampaignForMap(db, 'dbd2_mall')).toBe('dbd');
  });

  // Guessing is what campaignForMap was written to avoid: an unknown map must
  // stay unattributed rather than land under someone else's campaign.
  it('returns null for a map nothing claims', () => {
    expect(resolveCampaignForMap(db, 'some_random_map')).toBeNull();
  });

  // A custom campaign shipping L4D2-style c<N>m<N> map names (nothing stops
  // an uploader naming chapters that way) must resolve to itself, not to
  // whichever stock dlc4 campaign the pattern happens to guess. Before dlc4
  // existed this map name fell through to byMap with nothing to shadow it.
  it('prefers a registered custom chapter over a dlc4 pattern guess', () => {
    insertDraft(db, {
      slug: 'custom_dlc4_lookalike', name: 'Lookalike', vpkFilename: 'x.vpk',
      sizeBytes: 1, sha256: 'c'.repeat(64), uploadedBy: null,
    }, [{ map: 'c1m1_myplace', display: null, isFinale: true }]);
    publishCampaign(db, 'custom_dlc4_lookalike', 'Lookalike');
    invalidateCampaignCache();

    expect(resolveCampaignForMap(db, 'c1m1_myplace')).toBe('custom_dlc4_lookalike');
  });

  // The parser is called per round by the log listener, so the lookup is
  // cached. A campaign removed after the cache warmed must stop resolving.
  it('stops resolving a deleted campaign once the cache is invalidated', () => {
    publish();
    expect(resolveCampaignForMap(db, 'dbd1_alley')).toBe('dbd');
    deleteCampaign(db, 'dbd');
    invalidateCampaignCache();
    expect(resolveCampaignForMap(db, 'dbd1_alley')).toBeNull();
  });
});

describe('stats attribute custom maps', () => {
  it('gives mapIndex a campaign for a custom map', async () => {
    publish();
    const { mapIndex } = await import('../src/playerStats.js');
    // Record one completed match on a custom map, following the fixture
    // pattern in tests/playerStats.test.ts, then assert the row is attributed.
    upsertPlayer(db, { steamid: ME, name: 'me', avatar: null }, []);
    upsertPlayer(db, { steamid: OTHER, name: 'them', avatar: null }, []);
    seedMatch(db, 1, [{ map: 'dbd1_alley', a: 1, b: 0 }], {});
    const row = mapIndex(db).find((r) => r.map === 'dbd1_alley');
    expect(row?.campaign).toBe('dbd');
  });
});

describe('campaignDisplayName', () => {
  it('gives a stock campaign its name', async () => {
    const { campaignDisplayName } = await import('../src/campaignRegistry.js');
    expect(campaignDisplayName(db, 'dead_air')).toBe('Dead Air');
  });

  // The bug this guards: every display site used to write
  // `CAMPAIGNS[slug]?.name ?? slug` inline, so a custom campaign printed its
  // raw slug. A Discord message announcing a live match read "city17_v2_8".
  it('gives a custom campaign its real name, not its slug', async () => {
    const { campaignDisplayName } = await import('../src/campaignRegistry.js');
    publish();
    expect(campaignDisplayName(db, 'dbd')).toBe('Dead Before Dawn');
  });

  it('falls back to the slug for a campaign nothing knows about', async () => {
    const { campaignDisplayName } = await import('../src/campaignRegistry.js');
    expect(campaignDisplayName(db, 'never_heard_of_it')).toBe('never_heard_of_it');
  });
});

describe('campaignVoteName', () => {
  // The night campaigns vote under their plain names since 2026-10-05
  // (owner): first the glitch marks came off, then the "???".
  it.each([
    ['the_parish', 'The Parish'],
    ['dead_center', 'Dead Center'],
    ['dark_carnival', 'Dark Carnival'],
    ['hard_rain', 'Hard Rain'],
    ['swamp_fever', 'Swamp Fever'],
    ['the_passing', 'Passifice'],
  ])('votes %s under its plain name', async (slug, plain) => {
    const { campaignVoteName } = await import('../src/campaignRegistry.js');
    expect(campaignVoteName(db, slug)).toBe(plain);
  });

  it('is the display name for every other campaign', async () => {
    const { campaignVoteName } = await import('../src/campaignRegistry.js');
    publish();
    expect(campaignVoteName(db, 'dead_air')).toBe('Dead Air');
    expect(campaignVoteName(db, 'dbd')).toBe('Dead Before Dawn');
  });
});

describe('stock chapter lists', () => {
  const AIRPORT = `"mission"
{
  "Name" "airport"
  "DisplayTitle" "Dead Air"
  "modes"
  {
    "versus"
    {
      "1" { "Map" "l4d_vs_airport01_greenhouse" "DisplayName" "The Greenhouse" }
      "2" { "Map" "l4d_vs_airport02_offices" "DisplayName" "The Crane" }
      "3" { "Map" "l4d_vs_airport03_garage" "DisplayName" "The Garage" }
      "4" { "Map" "l4d_vs_airport04_terminal" "DisplayName" "The Terminal" }
      "5" { "Map" "l4d_vs_airport05_runway" "DisplayName" "The Runway" }
    }
  }
}
`;

  afterEach(async () => {
    // A directory left set on one test's missions dir would otherwise leak
    // into the next test's registry cache.
    const { setMissionsDirs } = await import('../src/campaignRegistry.js');
    setMissionsDirs([]);
  });

  it('is empty when no missions directory is configured', async () => {
    const { setMissionsDirs, campaignRegistry } = await import('../src/campaignRegistry.js');
    setMissionsDirs([]);
    expect(campaignRegistry(db).get('dead_air')!.maps).toEqual([]);
  });

  it('reads the stock chapter list once a missions directory is configured', async () => {
    const { setMissionsDirs, campaignRegistry } = await import('../src/campaignRegistry.js');
    const dir = mkdtempSync(join(tmpdir(), 'missions-'));
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'airport.txt'), AIRPORT);
      setMissionsDirs([dir]);
      expect(campaignRegistry(db).get('dead_air')!.maps).toHaveLength(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // stockChaptersOf is the admin panel's only source for a stock campaign's
  // chapter display names: CampaignEntry.maps stays plain map names on
  // purpose, since stopAfterMap and the orchestrator only ever need those.
  it('carries chapter display names for the admin panel', async () => {
    const { setMissionsDirs } = await import('../src/campaignRegistry.js');
    const dir = mkdtempSync(join(tmpdir(), 'missions-'));
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'airport.txt'), AIRPORT);
      setMissionsDirs([dir]);
      const chapters = stockChaptersOf(db, 'dead_air');
      expect(chapters.map((c) => c.display)).toEqual([
        'The Greenhouse', 'The Crane', 'The Garage', 'The Terminal', 'The Runway',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is empty for stockChaptersOf when no missions directory is configured', async () => {
    const { setMissionsDirs } = await import('../src/campaignRegistry.js');
    setMissionsDirs([]);
    expect(stockChaptersOf(db, 'dead_air')).toEqual([]);
  });
});

describe('dlc4 campaigns in the registry', () => {
  it('lists all thirteen campaigns (and the thirteen mirrors) with no missions directory configured', () => {
    setMissionsDirs([]);
    invalidateCampaignCache();
    const reg = campaignRegistry(db);
    expect(reg.size).toBe(13 + 13);
    // Chapter lists come from mission files, so they are empty here. The
    // campaign still exists, which is what makes the pool gate meaningful
    // even when the paths are unset.
    expect(reg.get('dead_center')?.maps).toEqual([]);
  });

  it('marks exactly the dlc4 campaigns as requiring dlc4', () => {
    setMissionsDirs([]);
    invalidateCampaignCache();
    const reg = campaignRegistry(db);
    expect(reg.get('dead_center')?.requiresDlc4).toBe(true);
    expect(reg.get('the_last_stand')?.requiresDlc4).toBe(true);
    expect(reg.get('no_mercy')?.requiresDlc4).toBe(false);
  });

  it('gives a dlc4 campaign its own first map, with no vs_ infix', () => {
    setMissionsDirs([]);
    invalidateCampaignCache();
    expect(firstMapOf(db, 'dead_center')).toBe('c1m1_hotel');
    expect(firstMapOf(db, 'the_parish')).toBe('c5m1_waterfront');
    expect(firstMapOf(db, 'no_mercy')).toBe('l4d_vs_hospital01_apartment');
  });

  it('resolves a dlc4 map to its campaign', () => {
    setMissionsDirs([]);
    invalidateCampaignCache();
    expect(resolveCampaignForMap(db, 'c2m3_coaster')).toBe('dark_carnival');
  });

  // A published custom campaign must never be marked as needing dlc4: it has
  // its own VPK and its own install rows, and conflating the two gates would
  // make every custom campaign unpoolable the moment one server lacked dlc4.
  it('never marks a custom campaign as requiring dlc4', () => {
    publish();
    setMissionsDirs([]);
    invalidateCampaignCache();
    expect(campaignRegistry(db).get('dbd')?.requiresDlc4).toBe(false);
  });
});

describe('poolableCampaigns and dlc4', () => {
  // Goes through the real addServer because `servers` has NOT NULL rcon_port
  // and rcon_password with no defaults, then sets the two flags the base
  // insert does not take. `enabled` and `has_dlc4` are both ensureColumn
  // additions and so carry their own defaults (1 and 0).
  const seedServer = (name: string, enabled = 1, hasDlc4 = 0): number => {
    const id = addServer(db, {
      name, host: '127.0.0.1', port: 27015, rconPort: 27015, rconPassword: 'x',
    });
    db.prepare('UPDATE servers SET enabled = ?, has_dlc4 = ? WHERE id = ?')
      .run(enabled, hasDlc4, id);
    return id;
  };

  beforeEach(() => { setMissionsDirs([]); invalidateCampaignCache(); });

  it('offers the base four but no dlc4 campaign when a server lacks the pack', () => {
    seedServer('Dallas', 1, 1);
    seedServer('Chicago', 1, 0);
    const slugs = poolableCampaigns(db).map((c) => c.slug);
    expect(slugs).toContain('no_mercy');
    expect(slugs).not.toContain('dead_center');
  });

  it('offers dlc4 campaigns once every enabled server has the pack', () => {
    seedServer('Dallas', 1, 1);
    seedServer('Chicago', 1, 1);
    const slugs = poolableCampaigns(db).map((c) => c.slug);
    expect(slugs).toContain('dead_center');
    expect(slugs).toContain('the_last_stand');
  });

  // A disabled server is not going to host a match, so it must not hold the
  // pool hostage. Same rule isInstalledEverywhere already uses.
  it('ignores a disabled server without the pack', () => {
    seedServer('Dallas', 1, 1);
    seedServer('Old box', 0, 0);
    expect(poolableCampaigns(db).map((c) => c.slug)).toContain('dead_center');
  });

  // Same reason alsoAllow exists for custom campaigns: a campaign already in
  // the pool must not make the settings page unsavable when a server loses it.
  it('keeps offering a dlc4 campaign already in the pool via alsoAllow', () => {
    seedServer('Dallas', 1, 1);
    seedServer('Chicago', 1, 0);
    const slugs = poolableCampaigns(db, { alsoAllow: ['dead_center'] }).map((c) => c.slug);
    expect(slugs).toContain('dead_center');
  });

  it('names the servers that are missing the pack', () => {
    seedServer('Dallas', 1, 1);
    seedServer('Chicago', 1, 0);
    seedServer('Riverside #3', 1, 0);
    seedServer('Retired', 0, 0);
    expect(serversMissingDlc4(db)).toEqual(['Chicago', 'Riverside #3']);
  });

  it('setHasDlc4 records the probe result', () => {
    const id = seedServer('Dallas', 1, 0);
    setHasDlc4(db, id, true);
    expect(serversMissingDlc4(db)).toEqual([]);
    setHasDlc4(db, id, false);
    expect(serversMissingDlc4(db)).toEqual(['Dallas']);
  });
});

describe('practice-only campaigns', () => {
  it('are never offered for the pool, even when the saved pool already has them', () => {
    publish('hunter_training');
    expect(poolableCampaigns(db).map((c) => c.slug)).toContain('hunter_training');
    db.prepare("UPDATE custom_campaigns SET practice_only = 1 WHERE slug = 'hunter_training'").run();
    invalidateCampaignCache();
    expect(poolableCampaigns(db).map((c) => c.slug)).not.toContain('hunter_training');
    expect(poolableCampaigns(db, { alsoAllow: ['hunter_training'] }).map((c) => c.slug)).not.toContain('hunter_training');
    // Still a known campaign: its maps resolve and it has a name.
    expect(campaignRegistry(db).get('hunter_training')?.practiceOnly).toBe(true);
  });
});

describe('hasPlayedDownloadedCampaign', () => {
  const played = (id: number, campaign: string, state = 'completed') => {
    db.prepare("INSERT INTO matches (id, season_id, state, campaign) VALUES (?, 1, ?, ?)").run(id, state, campaign);
    db.prepare("INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, 'a')").run(id, ME);
  };
  beforeEach(() => { upsertPlayer(db, { steamid: ME, name: 'me', avatar: null }, []); });

  it('is false with only stock base-game matches', () => {
    played(1, 'no_mercy');
    expect(hasPlayedDownloadedCampaign(db, ME)).toBe(false);
  });

  it('is true after a completed L4D2 or custom campaign match', () => {
    played(1, 'dead_center');
    expect(hasPlayedDownloadedCampaign(db, ME)).toBe(true);
    publish();
    played(2, 'dbd');
    expect(hasPlayedDownloadedCampaign(db, OTHER)).toBe(false);
  });

  it('does not count an aborted match, which is what a missing download looks like', () => {
    publish();
    played(1, 'dbd', 'aborted');
    expect(hasPlayedDownloadedCampaign(db, ME)).toBe(false);
  });
});

describe('downloadMarks', () => {
  const played = (campaign: string, state = 'completed') => {
    upsertPlayer(db, { steamid: ME, name: 'me', avatar: null }, []);
    const id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign) VALUES (1, ?, ?)").run(state, campaign).lastInsertRowid);
    db.prepare("INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, 'a')").run(id, ME);
  };
  const OPTS = ['no_mercy', 'the_parish', 'no_mercy_mirror', 'hard_rain_mirror', 'dbd'];

  it('marks everything that needs a download for a player who has played only stock L4D1', () => {
    publish();
    played('dead_air');
    expect(downloadMarks(db, ME, OPTS)).toEqual(['the_parish', 'no_mercy_mirror', 'hard_rain_mirror', 'dbd']);
  });

  it('counts any finished L4D2 campaign for the L4D2 pack and any mirror for the mirror pack', () => {
    publish();
    played('dark_carnival');
    expect(downloadMarks(db, ME, OPTS)).toEqual(['no_mercy_mirror', 'hard_rain_mirror', 'dbd']);
    played('dead_air_mirror');
    expect(downloadMarks(db, ME, OPTS)).toEqual(['dbd']);
    played('dbd', 'aborted');
    expect(downloadMarks(db, ME, OPTS)).toEqual(['dbd']);
    played('dbd');
    expect(downloadMarks(db, ME, OPTS)).toEqual([]);
  });

  it('needs both packs for an L4D2 mirror', () => {
    played('dead_air_mirror');
    expect(downloadMarks(db, ME, ['no_mercy_mirror', 'hard_rain_mirror'])).toEqual(['hard_rain_mirror']);
  });
});

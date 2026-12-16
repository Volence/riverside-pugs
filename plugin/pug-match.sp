#pragma semicolon 1
#pragma newdecls required

#include <sourcemod>
#include <sdktools>
#include <left4dhooks>
// Optional, and feature-checked before every call in EmitClientNet: the
// extension needs a GeoLite2 database beside it and is simply absent on a box
// that has not been given one. REQUIRE_EXTENSIONS off means the plugin still
// loads there; without this it would refuse to start at all.
#undef REQUIRE_EXTENSIONS
#include <geoip>
// Optional too, for SourceTV_GetRecordingTick: the demo's own tick counter,
// which keeps counting through a pause when GetGameTickCount does not. Every
// server loads it for l4d_tvwatch, but a box without it still loads this
// plugin and falls back to engine time (DemoTickNow).
#include <sourcetvmanager>
#define REQUIRE_EXTENSIONS
#undef REQUIRE_PLUGIN
#include <readyup>
#define REQUIRE_PLUGIN
// Rotoblin's l4dscores.smx: its own campaign tally for the given game team
// (2 survivors, 3 infected). Optional, marked in AskPluginLoad2.
native int Score_GetTeamCampaignScore(int team);
// l4d_boss_percent (Riverside fork): this map's tank and witch flow %, in true
// survivor flow. Optional, marked in AskPluginLoad2; read only by LIVEHUD.
native int GetTankPercent();
native int GetWitchPercent();
// l4dscores.smx 8.5.9-riverside8: the numbers !health prints (distance, bonus,
// alive, map multiplier, HB % and pills %, wipe-now and make-it-now scores, and
// in round 2 the campaign gap). Returns 0 while the round ends, else the round.
// Optional, marked in AskPluginLoad2; read only by LIVEHUD.
native int Score_GetLiveScores(int &distance, int &bonus, int &alive, float &mult, float &hbPct, float &pillsPct, int &wiped, int &made, int &gap);
// l4dscores health-run scoring (rule hr1, shadow only): the half that just
// ended. False when alt scoring is off, or no finished half is held. Valid from
// the round_end Pre hook until the next round_start. raw = ws wt wr ts tt tr ds
// dt dr. tankBy: 0 none (tankPct -1), 1 survivor kill, 2 other death, 3 gone.
// Optional, marked in AskPluginLoad2; read only by pug-altscore.inc.
native bool Score_GetAltHalf(int &walk, int &tank, int &door, float raw[9], int &walkMultX100, int &doorMultX100, int &tankPct, int &tankBy, int &tanks, int &survivorsIn);
// The same held half's health curve: curve[k] = team health % (0..100) when the
// map covered first reached 5 x k %, -1 for a point never reached; tankOpen and
// tankClose = the covered figure (0..100) where the half's first tank window
// opened and where the paying (or last) one closed, -1 when none. False when no
// finished half is held. Newer than Score_GetAltHalf: optional, marked in
// AskPluginLoad2 and feature-checked on its own, read only by pug-altscore.inc.
native bool Score_GetAltCurve(int curve[21], int &tankOpen, int &tankClose);
// The same held half under rule hr2 (l4dscores riverside11): walk, tank and
// door are the hr2 integers (tank includes tankDmgPts), mapLength the map's
// max flow distance (0 when the game gave no valid one), walkPool the walking
// pool from it, damageShare (0..1) how much of the tanks' health was removed.
// Score_GetAltHalf keeps returning the hr1 numbers. False when no finished half
// is held. Optional, marked in AskPluginLoad2 and feature-checked on its own,
// read only by pug-altscore.inc.
native bool Score_GetAltHalf2(int &walk, int &tank, int &door, int &tankDmgPts, float &mapLength, float &walkPool, float &damageShare);
// l4dscores riverside12, health-run scoring as the real score (l4d_score_mode).
// All optional, marked in AskPluginLoad2 and feature-checked, read only by
// pug-realscore.inc. The effective mode for the current map, 0 stock or 1
// health-run (latched per map):
native int Score_GetScoreMode();
// In mode 1, the stock score the engine computed for the held half. False in
// stock mode or with no held half.
native bool Score_GetStockHalf(int &score);
// In mode 1, the live half under hr2: the parts so far, banked, the total if
// they finish now, and the score to beat. False in stock mode.
native bool Score_GetLiveHealthRun(int &walk, int &tank, int &door, int &banked, int &ifFinish, int &toBeat);
// The most a survivor half on the current map can score in the effective
// mode: round(walkPool) + 800 in mode 1, -1 in stock mode.
native int Score_GetHalfCeiling();
// l4dscores riverside12 (later build), all optional, marked in AskPluginLoad2
// and feature-checked. The engine's own stock breakdown of the current half in
// either mode (in mode 1 the health bonus netprop may hold the team health %):
native bool Score_GetStockParts(int &completion, int &distance, int &healthBonus, int &survivors);
// The held half's hold finale horde ground: sections, holdUnits (the part of
// Score_GetAltHalf2's mapLength that is horde ground) and sections covered.
native bool Score_GetAltHold(int &sections, float &holdUnits, float &covered);
// hr2's rule numbers (the held half's set while one is held) and the same 11
// values as the wire's cfg= token.
native bool Score_GetHrConfig(float values[11], char[] token, int maxlen);

#define PLUGIN_VERSION "0.3.60"

// 12, not 8, since 2026-09-15: late joiners and subs are rostered at go-live
// (RosterLateJoiners), so a night with two subs needs room past the eight who
// started. The replay format still draws RPL_SLOTS (8) players; slots past
// that are scored and rated but not drawn on the map.
#define MAX_ROSTER 12
#define MAX_MAPS 8
#define TEAM_SPEC 1
#define TEAM_SURVIVOR 2
#define TEAM_INFECTED 3
#define ZC_SMOKER 1
#define ZC_BOOMER 2
#define ZC_HUNTER 3
#define ZC_TANK 5
#define LOCK_ATTEMPT_CAP 6
/** First attempt at the end-of-match kick, and the gap between retries. */
#define END_KICK_DELAY 8.0
/** How many passes the kick gets before it gives up. The finale path fires
 *  EndMatchNow from OnMapStart, so pass 1 lands mid map load with most clients
 *  not yet in game; at 8 s a pass this covers roughly 40 s, which is a slow
 *  L4D1 map load and then some. Bounded so a client that never finishes
 *  loading cannot leave a timer running for the rest of the night. */
#define END_KICK_TRIES 5

// ---------- teardown: a cancelled backend match empties the box ----------
// sm_pug_abort <token> teardown <map>. The backend sends it from the release
// path when a match ends badly (abandon, no-show, admin abort). Everything
// runs on engine time, which keeps moving while the game is paused; the
// spike on 2026-09-19 proved SourceMod timers fire during a pause.
#define TEARDOWN_TICK 0.5
#define TEARDOWN_UNPAUSE_TICKS 20   // 10 s for Rotoblin's cooperative unpause to land
#define TEARDOWN_KICK_TICKS 10      // then up to 5 s for the kicks to land before the map changes

/** Longest chat message emitted. Long enough for anything anyone types in a
 *  PUG, short enough that a message cannot push a log line into truncation. */
#define CHAT_MAX_BYTES 128

// Replay file layout. Every number here also exists in src/replayFormat.ts.
// Changing one without changing the other produces a file that parses into
// plausible nonsense rather than an error, which is why the in-game
// verification at the end of this plan reads a real file back.
#define RPL_VERSION        3
#define RPL_HEADER_BYTES   160
#define RPL_SLOTS          8
#define RPL_PLAYER_RECORD  20
#define RPL_PLAYER_BLOCK   160
#define RPL_FRAME_HEADER   8
#define RPL_ENTITY_RECORD  12
#define RPL_INDEX_RECORD   8
// A keyframe every 10 seconds, so a 6 minute round indexes in 36 entries.
#define RPL_KEYFRAME_MS    10000
// Hard ceiling on entities in one frame. Commons run 20 to 30 in a versus
// round; this is headroom, and overflow drops the excess rather than writing
// past the buffer.
#define RPL_MAX_ENTITIES   128
#define RPL_FRAME_MAX      (RPL_FRAME_HEADER + RPL_PLAYER_BLOCK + RPL_MAX_ENTITIES * RPL_ENTITY_RECORD)

// Entity kinds. Everything that is not one of the eight rostered players.
#define RPL_K_COMMON       1
#define RPL_K_WITCH        2
#define RPL_K_TANK_ROCK    3
#define RPL_K_TANK_AI      4
#define RPL_K_SURVIVOR_BOT 5
#define RPL_K_SMOKER_AI    6
#define RPL_K_BOOMER_AI    7
#define RPL_K_HUNTER_AI    8

// State bits, shared by player and entity records.
#define RPL_S_PRESENT      (1 << 0)
#define RPL_S_ALIVE        (1 << 1)
#define RPL_S_INCAP        (1 << 2)
#define RPL_S_LEDGED       (1 << 3)
#define RPL_S_PINNED       (1 << 4)
#define RPL_S_BILED        (1 << 5)
#define RPL_S_BURNING      (1 << 6)
#define RPL_S_GHOST        (1 << 7)

enum MatchState
{
	MS_None = 0,   // no match configured
	MS_Pending,    // sm_pug_match received, waiting for first round to go live
	MS_Live,       // match running
	MS_Ended       // finale reached; frozen, awaiting sm_pug_dump / sm_pug_abort
}

MatchState g_State = MS_None;
int g_iMatchId;
char g_sToken[65];
char g_sCampaign[64];
char g_sStopAfterMap[64];               // backend-supplied last scored map; empty = use NextMapIsFinale
char g_sEndResult[192];

// The end-of-match kick, held in its OWN state rather than reading the match
// state or g_sEndResult.
//
// It used to key off g_sEndResult, which ResetMatchState blanks. The backend's
// routine sm_pug_abort right after a successful report calls ResetMatchState,
// and on a healthy box that whole round trip is a few hundred milliseconds
// against an 8 second timer, so the kick was cancelled long before it fired
// and only ever ran when REPORTING FAILED. Exactly backwards: the box was left
// full after every good match and emptied only after a bad one.
//
// So the reason lives here, survives ResetMatchState, and is cleared only by
// CancelEndKick, which the three new-match entry points call deliberately.
Handle g_hEndKick = null;
char g_sEndKickReason[192];
int g_iEndKickTries;

Handle g_hTeardown = null;
int g_iTeardownTicks;
bool g_bTeardownKicked;
char g_sTeardownMap[64];
char g_sTeardownReason[128];
char g_sTeardownToken[65];

// Roster: fixed slots, parallel arrays, keyed by SteamID64.
char g_sRosterId[MAX_ROSTER][32];
int g_iRosterTeam[MAX_ROSTER];          // 1 = a, 2 = b
int g_iRosterJoinedMap[MAX_ROSTER];     // map ordinal the slot was rostered on; 0 = from the start
int g_iRosterTankSlot[MAX_ROSTER];      // pug-tankplan.inc: SR rank in its team, 0 = none
char g_sTankOrder[MAX_ROSTER + 1];      // pug-tankplan.inc: slot per map ordinal, "" = no plan
int g_iRosterCount;

// In-game names, captured at roster time. Only populated for self-started
// matches (!load_4v4p): the backend needs a display name for SteamID64s the
// site has never seen, and taking it from the game avoids depending on a Steam
// Web API key. Backend-driven matches leave these empty; the site already knows
// those players.
char g_sRosterName[MAX_ROSTER][64];

/** True when this match was started in-game by !load_4v4p or adopted by
 *  auto-track, rather than driven by the backend over rcon.
 *
 *  Two behavioural differences. The match id is 0 until the backend assigns one
 *  via sm_pug_setid. And the end-of-match kick is never armed (see
 *  EndMatchNow), because a campaign change is how an in-game night moves on and
 *  emptying the box at every one of them is not what anybody asked for.
 *
 *  No match, self-started or not, kicks a non-rostered player; the rostered
 *  eight are placed by Timer_TeamLock and anyone else may spectate. */
bool g_bSelfStarted;
// l4d2_spec_stays_spec was not running when the last map ended; see OnMapStart.
bool g_bSpecStaysWasOff;

// Crash recovery (site plan 5): a match the backend rebuilt after srcds
// restarted. g_iResumeFirst is the pug team (1 = a, 2 = b) that survives
// first on the replayed map, applied once by SeedNewMapSides at the next map
// start and then cleared.
bool g_bResumed;
// Plan T6: game 1's totals (pug-team order) that game 2 of a best of 2 starts
// with, from sm_pug_carry. Added to every l4dscores seed and to the side-order
// totals. g_iCarrySeedMaps is g_iMapCount at this instance's first go-live
// (-1 before it): half-1 go-lives on that chapter re-seed l4dscores.
int g_iCarryA;
int g_iCarryB;
int g_iCarrySeedMaps = -1;
int g_iResumeFirst;
// 0.3.49: game 2+ of a total-score series, from sm_pug_series (display only,
// never in any score): the game's number, the earlier games' totals in this
// game's pug-team order, and the two teams' names in that order.
int g_iSeriesGame;
int g_iSeriesPrevA;
int g_iSeriesPrevB;
char g_sSeriesNameA[48];
char g_sSeriesNameB[48];
// FinalizeMap has filed this map's score (so the running total must not add
// g_iHalfScoreA/B again); cleared at every map start.
bool g_bCurMapFiled;
// 0.3.49: unrostered clients kept off the teams (UnrosteredMustSpectate).
// Engine time before which the roster is still arriving (the burst's
// sm_pug_roster lines), so a half-sent roster never reads a rostered player
// as a watcher; the last notice per client, for the rate limit.
float g_fRosterQuietAt;
float g_fSpecNoticeAt[MAXPLAYERS + 1];
#define ROSTER_QUIET_SECS 1.5
#define SPEC_NOTICE_SECS 15.0
#define UNROSTERED_CHECK_SECS 0.3

/** Monotonic per-match counter stamped on every EVENT line. UDP can deliver
 *  the same datagram twice, and an event feed that double-counts a deadly
 *  pounce is worse than no feed, so the backend keys on (match, seq) and an
 *  arriving duplicate is simply an upsert over itself. */
int g_iEventSeq;

// Per-player stats (parallel to roster slots). These survive reconnects and map changes.
int g_iStatSiDmg[MAX_ROSTER];
int g_iStatSiKill[MAX_ROSTER];
int g_iStatCk[MAX_ROSTER];
int g_iStatFf[MAX_ROSTER];
int g_iStatRev[MAX_ROSTER];

// Per-map results. These survive map changes.
char g_sMapName[MAX_MAPS][64];
int g_iMapScoreA[MAX_MAPS];
int g_iMapScoreB[MAX_MAPS];
int g_iMapCount;

// Current-map bookkeeping (reset each OnMapStart).
char g_sCurrentMap[64];
int g_iHalfScoreA;
int g_iHalfScoreB;
int g_iRound1Logical;                    // logical team (1|2) that played survivors in half 1; 0 = unknown
int g_iRound1SurvPug;                    // pug team (1|2) that played survivors in half 1; 0 = unknown
// The engine's logical team index (what L4D_GetTeamScore is keyed by) is stable
// for a whole match, so once one round's survivor vote is decisive we know which
// logical team is pug A and can attribute a later tied or unobserved round from
// it. Match 18 (2026-09-14) lost two rounds, 1244 and 726, to a 1:1 tie when a
// stale roster left only one rostered player per side on the survivors. Survives
// OnMapStart on purpose; reset only with the match.
int g_iLogicalOfPugA;                    // logical team (1|2) that is pug team a; 0 = not yet learned
// Roster-versus-sides watchdog (task A3): consecutive live halves a rostered
// player has started on the OTHER pug team's side. Two in a row means the
// roster is wrong (a !mix after the snapshot, match 13 and 18), and the
// players are told once so someone can fix it while it still matters.
int g_iMismatchHalves[MAXPLAYERS + 1];
bool g_bMismatchWarned;
bool g_bMatchDemoOpen;                   // a tv_record we started for this match is running
float g_fDemoEngineAt;                   // engine time the open match demo's tv_record was issued
int g_iDemoDelayTicks;                   // tv_delay in ticks when it was, see StartMatchDemo
int g_iRoundDemoTick = -1;               // demo tick at which this half went live; -1 = unknown
// This half's pauses as seen by the demo (see DemoShiftTick): at round time
// g_iDemoShiftT[i] ms the demo went on g_iDemoShiftTicks[i] ticks further
// than the round clock did. Cleared at every go-live.
#define MAX_DEMO_SHIFTS 16
int g_iDemoShiftT[MAX_DEMO_SHIFTS];
int g_iDemoShiftTicks[MAX_DEMO_SHIFTS];
int g_iDemoShiftCount;
int g_iDemoShiftSum;                     // sum of g_iDemoShiftTicks, plus any shift past the array
int g_iDemoShiftPauseT = -1;             // round ms frozen at the pause in progress; -1 = none seen
float g_fDemoShiftLastGame;              // GetGameTime at the previous DemoShiftTick
int g_iLastSurvLogical;                  // logical team whose score TryReadRoundScore last resolved; 0 = none
int g_iHalf;                             // 1 or 2 within the current map, DERIVED from
                                          // m_bInSecondHalfOfRound at go-live, never counted;
                                          // 0 only before the first half of a match goes live
float g_fRoundLiveAt;                    // GetGameTime() when this half went live; 0 = not live
bool g_bRoundEnded;                      // round_end latch (round_end can fire more than once)
bool g_bHalfWasLive;                     // set by OnRoundIsLive; guards ready-up restarts
bool g_bScoreReadPending;               // Timer_ReadScore chain in flight: a half has ended but its score is not credited yet
bool g_bPendingFinalize;                 // set when 2nd-half round_end fires; cleared by FinalizeMap.
                                          // OnMapStart failsafe: if still set at changelevel, finalize
                                          // with whatever half scores were accumulated so far so the
                                          // map can never silently vanish from the record.

// Enforcement.
int g_iPugSide[3];                       // [1] = game team of pug team a, [2] = of pug b (0 = unknown)
int g_iClientRoster[MAXPLAYERS + 1];     // client -> roster slot, -1 = not rostered
int g_iLockAttempts[MAXPLAYERS + 1];
// New-map side seed (SeedNewMapSides). While g_bSeedHold is set the orientation
// vote may not overturn the seeded mapping; the hold ends SEED_HOLD_SECS after
// the first rostered player lands on a side (g_fSeedHoldUntil, 0 = not yet).
#define SEED_HOLD_SECS 20.0
bool g_bSeedHold;
float g_fSeedHoldUntil;
int g_iNextFirstL4ds;                    // pug team l4dscores will send out first next map; 0 = unknown
// 0.3.50 SCORE_CHECK: l4dscores' campaign pair in pug-team order, as
// CaptureNextMapOrder read it at the half-2 round_end, sent by FinalizeMap once
// this plugin's own totals include the map. g_sScoreCheckMap names the map the
// pair belongs to ("" = nothing captured), so a FinalizeMap for any other map
// (the OnMapStart failsafe runs after the changelevel) sends nothing.
char g_sScoreCheckMap[64];
int g_iScoreCheckL4dsA;
int g_iScoreCheckL4dsB;
int g_iLastHealth[MAXPLAYERS + 1];       // for SI overkill remainder

// Staff chat (pug-staffchat.inc). Declared here, not there, because
// EmitConductSay below reads g_bSayTeam and pug-modcall.inc's
// OnClientSayCommand sets it, and both appear ahead of that include in this
// file; SourcePawn resolves a forward function call but not a forward global.
float g_fStaffLast[MAXPLAYERS + 1];
bool g_bSayTeam[MAXPLAYERS + 1];         // the say this client is typing right now went to team chat

/** Friendly fire damage accumulated per attacker/victim pair, not yet emitted
 *  as an event. See FlushFriendlyFire. The g_iStatFf counter is credited per
 *  hit exactly as before and is unaffected by any of this; only the EVENT is
 *  coalesced. */
int g_iFfPending[MAXPLAYERS + 1][MAXPLAYERS + 1];

/** How often pending friendly fire is swept out as events. One second is long
 *  enough that a whole SMG burst or shotgun blast lands inside a single flush,
 *  and short enough that the live feed still reads as live. */
#define FF_FLUSH_INTERVAL 1.0

/** Emit immediately once a pair reaches this much pending damage, so a burst
 *  big enough to matter is not held back for up to a second. Roughly a
 *  quarter of a survivor's health. */
#define FF_FLUSH_DAMAGE 50

// Who currently has each survivor pinned, as a client index; 0 = free.
// Needed because a "cleared" event has to name the survivor who did the
// clearing, which is not carried by any release event.
int g_iPinnedBy[MAXPLAYERS + 1];
// A quad cap candidate: all four held, waiting on the round to say whether it
// stood. See CheckQuadCap for why it cannot be credited when it lands.
bool g_bQuadPending;
int g_iQuadPinners[4];
int g_iQuadVictims[4];
Handle g_hQuadTimer = null;

// The smoker a survivor was released from, and when, in game time.
//
// tongue_release fires BEFORE player_death when a smoker is shot off someone:
// measured at 0 to 1 seconds ahead of it on this engine, 2026-09-11. Hard
// zeroing the link there meant the death handler always found nothing to credit
// and every smoker clear was silently lost, which is why the match on
// 2026-09-11 recorded skill_detect clears=5 against 2 captured events.
//
// So the release records rather than erases, and the death handler accepts a
// link released within the grace window below. A release with no death after it
// simply expires. tongue_pull_stopped would have been the clean signal (it
// names who stopped the pull) but it does not fire at all on L4D1: verified
// across a whole session of grabs, chokes, kills and incaps.
int g_iPinReleasedFrom[MAXPLAYERS + 1];
float g_fPinReleasedAt[MAXPLAYERS + 1];

// Generous against the 0-1s gap observed, but far shorter than the time needed
// to find and kill a smoker that genuinely let go on its own.
#define PIN_RELEASE_GRACE 2.0

// Which kind of pin a survivor is in, and whether the smoker has started
// choking them yet. Together these define a tongue clear: freeing someone from
// a tongue BEFORE choke_start, so they never got strung up at all.
//
// choke_start is the right boundary rather than a time threshold because drag
// time scales with how far away the smoker was, so a fixed "cleared within N
// seconds" would punish handling a long-range grab well. Measured 1 to 2
// seconds after the grab on this engine, 2026-09-11.
bool g_bPinIsTongue[MAXPLAYERS + 1];
bool g_bChokeStarted[MAXPLAYERS + 1];

bool g_bReadyUpAvailable;

/** Boomer attribution, mirroring l4dcompstats.sp so the numbers on the site
 *  match the ones already printed in console and nobody has to reconcile two
 *  slightly different definitions of "boomer success".
 *
 *  g_iBoomerClient is the HUMAN who spawned the current boomer, kept even if
 *  that boomer later goes AI, because the boom is their doing. g_bHasBoomLanded
 *  makes a success once-per-life rather than once-per-survivor, which is what
 *  makes successes/attempts a meaningful ratio. */
int g_iBoomerClient;
bool g_bHasBoomLanded;

// Included here, after MAX_ROSTER and the roster globals above are declared:
// pug-stats.inc consumes them directly (array sizes and global-variable
// references are resolved by textual/declaration order, unlike function
// calls), so the include must sit below them.
#include "pug-logauth.inc"
#include "pug-stats.inc"
#include "pug-balance.inc"
#include "pug-roundstats.inc"

// ---------- replay recording ----------
ConVar g_cvReplayHz;                     // 0 = off. Instant rcon kill switch, no reload.
ConVar g_cvReplayEntityHz;               // world entity sample rate; <= player rate
ConVar g_cvReplayDir;                    // directory, relative to the game dir
ConVar g_cvReplayMaxMb;                  // per-round byte cap, a runaway bound
ConVar g_cvReplayAfterEnd;               // 1 = keep recording after the finale ends the match
ConVar g_cvReplayStandalone;             // 1 = record rounds with no tracked match at all (!mix nights)
ConVar g_cvReplayLos;                    // 1 = record survivor-to-infected line of sight in frame bytes 6-7
/** Whether the last standalone round we recorded was on a campaign's first map.
 *  Used to notice the transition INTO a new campaign exactly once, rather than
 *  on both halves of that campaign's opening map. */
bool g_bRplFirstMapSeen;

File g_hReplay;                          // null when not recording
Handle g_hReplayTimer;
int g_iReplayFrames;
int g_iReplayBytes;
/** Latched for the rest of the MATCH on any write failure. A replay problem
 *  must never turn into a match problem, so the recorder gives up completely
 *  rather than retrying every round. */
bool g_bReplayFailed;
/** Entity refs for world entities only: commons, the witch, the rock. Players
 *  are iterated instead, because MaxClients is small and because bots and AI
 *  specials are not visible any other way. */
ArrayList g_hRplEnts;
ArrayList g_hRplIndexT;                  // keyframe t_ms
ArrayList g_hRplIndexOff;                // keyframe byte offset
int g_iRplLastKeyMs;
/** Re-entry latch for the sampler. Set for the duration of one Timer_RplFrame
 *  body and cleared at every exit from it, so finding it still set on entry
 *  means the previous invocation was unwound by a native error. SourcePawn
 *  cannot catch one, and the timer repeats, so without this a single bad
 *  netprop read would fill the log ten times a second for the whole match. */
bool g_bRplSampling;
// Line of sight, fixed per round at replay open (the header flag must match
// every frame). Rank of each slot on its side, the numbering frame bytes 6-7
// use; -1 for none. See src/replayFormat.ts sideRanks, which must agree.
bool g_bRplLos;
int g_iRplSurvRank[RPL_SLOTS];
int g_iRplInfRank[RPL_SLOTS];
/** Whether m_survivorCharacter exists on this build's send table, resolved
 *  once against a real client rather than assumed.
 *
 *  Netprop names are runtime strings, so compiling proves nothing about them.
 *  An absent prop makes GetEntProp throw, which unwinds the sampler, trips
 *  the latch above and calls RplFail, and replay recording is then off for
 *  the whole match. A wrong guess about this prop should cost one wrong
 *  portrait, not a match's recording, so it is checked with HasEntProp and
 *  falls back to writing 0, which is exactly what version 1 files carry. */
bool g_bRplHasSurvChar;
bool g_bRplSurvCharChecked;              // false until a REAL client was available to ask
// Which replay slot each roster entry was given for the round being
// recorded, or -1 for one that did not fit. The replay format carries
// RPL_SLOTS (8) players and the roster holds up to MAX_ROSTER (12), so on an
// over-full roster somebody has to be left out of the file. Fixed when the
// header is written and used unchanged for every frame after it, because the
// header's slot list is what a reader maps frames onto.
int g_iRplSlotOf[MAX_ROSTER];
int g_iRplEntityEveryN;                  // sample world entities 1 frame in N
int g_iRplFrameNo;
/** Map counter used ONLY for replay filenames. g_iMapCount stops at MAX_MAPS,
 *  which is correct for the score table but would make every map after the 8th
 *  reuse ordinal 8 and silently overwrite that map's replay files. This one
 *  never stops, so an all-night session keeps every file. Below the cap it
 *  tracks g_iMapCount exactly, so a replay still lines up with the map the
 *  backend recorded. */
int g_iRplMapSeq;
int g_iRplBuf[RPL_FRAME_MAX];            // one byte per cell, written in one call
/** The live push's identity for the open file (LivePushOpen's answer), or 0
 *  when the file has none yet. RplClose hands it to LivePushClose. */
int g_iRplPushRound;

// Live push of the round being recorded. Below the replay globals because it
// reads g_State; see the include for why everything in it is optional.
#include "pug-livepush.inc"
// Health-run scoring, shadow only: ALT_ROUND lines and the dump's ALT lines.
#include "pug-altscore.inc"
#include "pug-realscore.inc"

// Staging knobs. Both default to production behaviour; they exist so the plugin
// can be exercised on a test instance without eight people in the server.
ConVar g_cvMinOrient;                    // rostered players needed to move the orientation mapping
ConVar g_cvDebug;                        // 1 = verbose state logging to the SourceMod log
ConVar g_cvPugConfig;                    // config !load_4v4p execs
ConVar g_cvTeamLock;                     // 0 = Timer_TeamLock never moves anyone (testing)
ConVar g_cvRosterAtLive;                 // 1 = !load_4v4p records the roster at first go-live, not at the command
ConVar g_cvAutoTrack;                    // 1 = track any campaign that goes live with enough humans, no command needed
ConVar g_cvAutoMinPlayers;               // humans on teams needed for auto-track to start a match
ConVar g_cvRecordDemos;                  // 1 = record a named demo per map during a match
ConVar g_cvEndKick;                      // 0 = no kick after a backend match ends (a tournament box, 0.3.24)
ConVar g_cvTournament;                   // 1 = a tournament box: !sub, !admin and the staff freeze (pug-tourney.inc)

public Plugin myinfo =
{
	name = "PUG Match",
	author = "volence",
	description = "Ranked PUG match enforcement and reporting (counterpart of pug-web)",
	version = PLUGIN_VERSION,
	url = ""
};

public void OnPluginStart()
{
	// First, so every line this plugin ever logs can be signed; see the include.
	PugLogAuth_Init();
	RegServerCmd("sm_pug_match", Cmd_Match, "sm_pug_match <matchid> <token> <campaign> [stopaftermap]");
	RegServerCmd("sm_pug_roster", Cmd_Roster, "sm_pug_roster <steamid64>:<a|b>");
	RegServerCmd("sm_pug_abort", Cmd_Abort, "sm_pug_abort <token>");
	RegServerCmd("sm_pug_dump", Cmd_Dump, "sm_pug_dump <token> [nonce]");
	RegServerCmd("sm_pug_status", Cmd_Status, "sm_pug_status - current plugin state, for debugging");
	RegServerCmd("sm_pug_campaigncheck", Cmd_CampaignCheck, "sm_pug_campaigncheck <mapA> <mapB> - do two maps count as one campaign, and by which rule");
	RegAdminCmd("sm_pug_los", Cmd_Los, ADMFLAG_ROOT, "sm_pug_los <viewer> <target> - line of sight per point, bots allowed; for testing");
	RegAdminCmd("sm_pug_los_bench", Cmd_LosBench, ADMFLAG_ROOT, "sm_pug_los_bench <count> - time RplCanSee between the first survivor and infected found");
	RegServerCmd("sm_pug_setid", Cmd_SetId, "sm_pug_setid <token> <matchid> - backend assigns the match id for a self-started match");
	RegServerCmd("sm_pug_resume", Cmd_Resume, "sm_pug_resume <matchid> <token> <firstmap> <a|b> <nextseq> - rebuild a match after a server restart");
	RegServerCmd("sm_pug_resume_map", Cmd_ResumeMap, "sm_pug_resume_map <map> <a> <b> - a map the resumed match already finished");
	RegServerCmd("sm_pug_carry", Cmd_Carry, "sm_pug_carry <matchid> <a> <b> - plan T6: game 1's totals that game 2 of a best of 2 starts with (tournament box)");
	RegServerCmd("sm_pug_series", Cmd_Series, "sm_pug_series <matchid> <game> <prev a> <prev b> [\"<name a>\" \"<name b>\"] - 0.3.49: the earlier games of a total-score series, for the chat line and !series");
	RegConsoleCmd("sm_series", Cmd_SeriesSay, "Show the series score: the earlier games, this game so far, and the total");
	RegServerCmd("sm_pug_resume_commit", Cmd_ResumeCommit, "sm_pug_resume_commit - the resumed match is complete; seed sides at the next map start");
	RegServerCmd("sm_pug_leave", Cmd_Leave, "sm_pug_leave <token> <steamid64> hold|release|add <seconds>|end");
	RegServerCmd("sm_pug_endkick_now", Cmd_EndKickNow, "sm_pug_endkick_now - run the end-of-match kick now, before the backend restarts the box");

	// The in-game entry point. RegAdminCmd, not RegServerCmd: this one is meant
	// to be typed as !load_4v4p in chat, which server commands cannot be.
	RegAdminCmd("sm_load_4v4p", Cmd_LoadPug, ADMFLAG_CHANGEMAP,
		"Start a PUG match from in-game: snapshot whoever is connected, load the pug ruleset, record a demo.");
	RegAdminCmd("sm_endpug", Cmd_EndPug, ADMFLAG_CHANGEMAP,
		"End the running match now and report it, without playing the finale.");

	// 0.3.53: the version the site reads over rcon to decide what it may send
	// (health-run real mode needs 0.3.53). Read only; reset on every load.
	// No FCVAR_NOTIFY: kept out of the public server rules; rcon still reads it.
	CreateConVar("sm_pug_version", PLUGIN_VERSION, "pug-match version (read by the site).",
		FCVAR_DONTRECORD).SetString(PLUGIN_VERSION);
	g_cvMinOrient = CreateConVar("sm_pug_min_orient", "3",
		"Rostered players that must agree before the pug-team<->side mapping moves. \
Production value is 3. Set to 1 on a test instance to drive a match solo.",
		FCVAR_NOTIFY, true, 1.0, true, 8.0);
	g_cvDebug = CreateConVar("sm_pug_debug", "0",
		"1 = log orientation flips, team-lock moves, score reads and state changes to the SourceMod log.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	g_cvPugConfig = CreateConVar("sm_pug_config", "pug_match.cfg",
		"Config !load_4v4p execs. pug_match.cfg is the full ranked setup: it execs the pinned \
ruleset (rotoblin_pug_4v4.cfg), loads skill_detect as a data source, and restores the production \
orientation threshold. Changing this changes the rules under every rating earned from here on.",
		FCVAR_NOTIFY);
	g_cvRecordDemos = CreateConVar("sm_pug_record_demos", "1",
		"1 = stop autorecord and record a named pug_<token>_<ordinal>_<map> demo for each map of a match.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	g_cvEndKick = CreateConVar("sm_pug_end_kick", "1",
		"1 = kick everyone a few seconds after a backend match ends (a queue PUG). 0 = keep everyone on: \
a tournament box plays its next game on the same server, and the site pushes 0 there.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	g_cvTeamLock = CreateConVar("sm_pug_team_lock", "1",
		"1 = move rostered players back to their team's side every two seconds. 0 lets people \
swap sides freely; the orientation vote still runs so scoring attribution keeps working. Testing only.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	// Default 1 since 2026-09-14: with 0, a !mix after !load_4v4p left the pre-mix
	// roster in place (matches 13 and 18), and the rcon-set 1 was lost on every
	// server restart. Recording at go-live is the behaviour that matches how the
	// command is actually used: load, mix, ready up.
	g_cvRosterAtLive = CreateConVar("sm_pug_roster_at_live", "1",
		"!load_4v4p roster timing. 0 = record whoever is on a side the moment the command runs. \
1 = create the match now but record whoever is on a side when the first round goes live, so a \
!mix after the load still lands in the roster.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	g_cvAutoTrack = CreateConVar("sm_pug_auto_track", "0",
		"1 = no command needed: when a round goes live with no match and at least sm_pug_auto_min_players \
humans on teams, a match starts for this campaign with whoever is on each side as the roster. It ends \
after the fourth map or the moment a different campaign loads, and the next campaign starts a new one. \
No config exec and no restart: it tracks the game already being played. Implies no team lock.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	g_cvAutoMinPlayers = CreateConVar("sm_pug_auto_min_players", "8",
		"Humans on survivor or infected needed for sm_pug_auto_track to start a match at go-live.",
		FCVAR_NOTIFY, true, 2.0, true, 8.0);

	g_cvReplayHz = CreateConVar("sm_pug_replay_hz", "10",
		"Replay sample rate in Hz. 0 disables recording. Takes effect at the next round.",
		FCVAR_NOTIFY, true, 0.0, true, 20.0);
	g_cvReplayEntityHz = CreateConVar("sm_pug_replay_entity_hz", "10",
		"World entity sample rate in Hz. Clamped to the player rate.",
		FCVAR_NOTIFY, true, 0.0, true, 20.0);
	g_cvReplayDir = CreateConVar("sm_pug_replay_dir", "replays",
		"Directory for replay files, relative to the game dir. Empty disables recording.",
		FCVAR_NOTIFY);
	g_cvReplayStandalone = CreateConVar("sm_pug_replay_standalone", "1",
		"1 = record any round that goes live even with no tracked PUG match, e.g. a !mix night. Recording only; emits nothing to the backend.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	g_cvReplayLos = CreateConVar("sm_pug_replay_los", "1",
		"1 = record which spawned infected each survivor could see, in every replay frame. Read at round start.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	g_cvReplayAfterEnd = CreateConVar("sm_pug_replay_after_end", "1",
		"1 = keep recording replays after the finale has ended the match. Recording only; no ROUND_START, no scoring.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	g_cvReplayMaxMb = CreateConVar("sm_pug_replay_max_mb", "64",
		"Per-round replay size cap in MB. A runaway bound, not a budget: a full round is 10 to 15 MB.",
		FCVAR_NOTIFY, true, 1.0, true, 512.0);
	LivePushInit();

	g_hRplEnts = new ArrayList();
	g_hRplIndexT = new ArrayList();
	g_hRplIndexOff = new ArrayList();

	HookEvent("round_start", Event_RoundStart);
	HookEvent("round_end", Event_RoundEnd);
	HookEvent("player_hurt", Event_PlayerHurt);
	HookEvent("player_death", Event_PlayerDeath);
	HookEvent("infected_death", Event_InfectedDeath);
	HookEvent("revive_success", Event_ReviveSuccess);
	LeaveInit();
	TankPlanInit();
	RatesInit();
	PauseInit();
	ModCall_Init();
	StaffChat_Init();
	Gg_Init();
	Tourney_Init();
	Book_Init();
	DataFeeds_Init();
	EndNote_Init();
	HookEvent("player_spawn", Event_PlayerSpawn);
	// 0.3.49: an unrostered client taking a side in a rostered match.
	HookEventEx("player_team", Event_PugPlayerTeam);
	HookEvent("player_now_it", Event_PlayerBoomed);

	// Names verified against l4d2_skill_detect.sp and the Rotoblin-AZMod
	// plugins, both proven running on L4D1 in this deployment. Note
	// player_incapacitated_START: the bare player_incapacitated does not
	// fire on this engine.
	//
	// These use HookEventEx, not HookEvent, on purpose. L4D1 defines some
	// events partly inside VPK archives, so we cannot fully confirm from the
	// filesystem alone that every name below exists on this engine (see, for
	// example, triggered_car_alarm, which l4d2_skill_detect.sp itself only
	// hooks behind an L4D2 version check). HookEvent raises a native error
	// for an unknown event, and inside OnPluginStart that error aborts the
	// whole plugin load, taking roster enforcement, scoring and reporting
	// down with it for one missing telemetry stream. HookEventEx instead
	// returns false, so a missing event costs only that one capture feed.
	// The block above this one hooks events already proven live in
	// production and stays on plain HookEvent; do not move those down here.
	if (!HookEventEx("lunge_pounce", Event_Pounce))
		LogMessage("pug-match: event 'lunge_pounce' does not exist on this engine; pinned/cleared capture for pounces will be silently absent.");
	if (!HookEventEx("tongue_grab", Event_TongueGrab))
		LogMessage("pug-match: event 'tongue_grab' does not exist on this engine; pinned capture for tongue grabs will be silently absent.");
	if (!HookEventEx("tongue_release", Event_TongueRelease))
		LogMessage("pug-match: event 'tongue_release' does not exist on this engine; pin-clear capture for tongue releases will be silently absent.");
	if (!HookEventEx("player_incapacitated_start", Event_Incap))
		LogMessage("pug-match: event 'player_incapacitated_start' does not exist on this engine; incap capture will be silently absent.");
	if (!HookEventEx("witch_harasser_set", Event_WitchAggro))
		LogMessage("pug-match: event 'witch_harasser_set' does not exist on this engine; witch_aggro capture will be silently absent.");
	if (!HookEventEx("witch_killed", Event_WitchKilled))
		LogMessage("pug-match: event 'witch_killed' does not exist on this engine; witch_killed capture will be silently absent.");
	if (!HookEventEx("triggered_car_alarm", Event_CarAlarm))
		LogMessage("pug-match: event 'triggered_car_alarm' does not exist on this engine; car_alarm capture will be silently absent.");
	if (!HookEventEx("tank_spawn", Event_TankSpawn))
		LogMessage("pug-match: event 'tank_spawn' does not exist on this engine; tank_spawn capture will be silently absent.");
	// Witch recap (caster studio). infected_hurt is a "local" event (not
	// networked) but still raised server side; l4d2_skill_detect hooks it the
	// same way for crowns.
	if (!HookEventEx("witch_spawn", Event_WitchSpawn))
		LogMessage("pug-match: event 'witch_spawn' does not exist on this engine; the witch recap will be silently absent.");
	if (!HookEventEx("infected_hurt", Event_InfectedHurt))
		LogMessage("pug-match: event 'infected_hurt' does not exist on this engine; the witch recap will have no damage.");
	// Tank control passing goes through a bot swap on this engine: a human
	// losing the tank fires player_bot_replace, a human taking over a bot
	// tank fires bot_player_replace. Verified against l4d_tank_pass.sp and
	// l4dscores.sp; there is no bare "player_replace" event on this engine.
	if (!HookEventEx("player_bot_replace", Event_PlayerBotReplace))
		LogMessage("pug-match: event 'player_bot_replace' does not exist on this engine; tank_give capture (human giving up tank) will be silently absent.");
	if (!HookEventEx("bot_player_replace", Event_BotPlayerReplace))
		LogMessage("pug-match: event 'bot_player_replace' does not exist on this engine; tank_take capture (human taking tank) will be silently absent.");

	// pounce_stopped names the survivor who ended a pounce, and fires for a
	// shove clear as well as a kill, so it is the only signal that catches both.
	// Measured 2026-09-11: it fires once per real pin end, carrying the stopper
	// and the victim, with our link still intact.
	//
	// Its neighbours are deliberately NOT hooked. pounce_end fires on every
	// pounce that merely ends, dozens of times a round with victim=0, so
	// crediting from it would invent clears for pounces that never landed.
	// tongue_pull_stopped does not fire at all on this engine, verified across a
	// session of grabs, chokes, kills and incaps, which is why the smoker case
	// has to go through the release grace window instead.
	if (!HookEventEx("pounce_stopped", Event_PounceStopped))
		LogMessage("pug-match: event 'pounce_stopped' does not exist on this engine; shove clears will not be captured.");
	if (!HookEventEx("choke_start", Event_ChokeStart))
		LogMessage("pug-match: event 'choke_start' does not exist on this engine; tongue_clears cannot be distinguished and will not be counted.");
	if (!HookEventEx("player_say", Event_PlayerSay))
		LogError("pug: player_say not hooked; chat will not be captured");
	if (!HookEventEx("player_changename", Event_PlayerChangeName))
		LogError("pug: player_changename not hooked; renames will not reach the conduct alerts");
	if (!HookEventEx("create_panic_event", Event_PanicMark))
		LogMessage("[pug] create_panic_event not on this engine; no panic markers");
	if (!HookEventEx("finale_start", Event_FinaleStartMark))
		LogMessage("[pug] finale_start not on this engine");
	if (!HookEventEx("finale_radio_start", Event_FinaleRadioMark))
		LogMessage("[pug] finale_radio_start not on this engine");

	// Persistent repeating timers (no TIMER_FLAG_NO_MAPCHANGE, since they must survive changelevel).
	CreateTimer(30.0, Timer_Heartbeat, _, TIMER_REPEAT);
	CreateTimer(2.0, Timer_TeamLock, _, TIMER_REPEAT);
	// Faster than the heartbeat on purpose: the heartbeat is a liveness signal
	// whose 30s period defines the backend's staleness window, while this is a
	// spectator refresh where 30s feels dead. Separate timers so neither
	// constrains the other.
	CreateTimer(10.0, Timer_LiveStats, _, TIMER_REPEAT);
	// The caster HUD's extras (progress, items, boss %): see Timer_LiveHud.
	CreateTimer(2.0, Timer_LiveHud, _, TIMER_REPEAT);
	// Coalesces the per-bullet friendly fire events. See AccumulateFriendlyFire.
	CreateTimer(FF_FLUSH_INTERVAL, Timer_FlushFf, _, TIMER_REPEAT);

	g_bReadyUpAvailable = LibraryExists("readyup");
	for (int i = 0; i <= MAXPLAYERS; i++) g_iClientRoster[i] = -1;

	// So MATCH_START can never emit an empty map= on a late plugin load/reload
	// mid-map (OnMapStart won't fire again until the next changelevel).
	GetCurrentMap(g_sCurrentMap, sizeof(g_sCurrentMap));
}

public void OnLibraryAdded(const char[] name)
{
	if (StrEqual(name, "readyup")) g_bReadyUpAvailable = true;
	LivePushLibrary(name, true);
}

public void OnLibraryRemoved(const char[] name)
{
	if (StrEqual(name, "readyup")) g_bReadyUpAvailable = false;
	LivePushLibrary(name, false);
}

/** Plugin unload/reload: close whatever replay is open rather than leaving it
 *  headerless-index and orphaned mid-round. */
public void OnPluginEnd()
{
	RplClose();
}

bool InReadyUp()
{
	return g_bReadyUpAvailable && IsInReady();
}

// ---------- emission helpers: the wire grammar lives here and only here ----------

/** Live-view line over the logaddress UDP stream. LogToGame is the ONLY native
 *  that reaches logaddress. LogMessage/LogAction stay on the box. Every line
 *  goes through PugLog (pug-logauth.inc), which is LogToGame plus a signature
 *  once the backend has pushed a secret. */
/**
 * Report one client's connecting address and country.
 *
 * GeoIP is optional. The extension is a normal SourceMod one and may simply
 * not be loaded (it needs a GeoLite2 database beside it), so the native is
 * feature-checked rather than trusted: calling an unbound native throws, and a
 * throw in OnClientPostAdminCheck would abort the rest of a connect. Without
 * it the line still goes out with the address and no country, which the
 * backend accepts.
 */
void EmitClientNet(int client, const char[] id)
{
	char ip[64];
	if (!GetClientIP(client, ip, sizeof(ip), true)) return;

	char cc[3];
	cc[0] = '\0';
	if (GetFeatureStatus(FeatureType_Native, "GeoipCode2") == FeatureStatus_Available)
	{
		if (!GeoipCode2(ip, cc)) cc[0] = '\0';
	}

	if (cc[0] == '\0') PugLog("PUGNET steamid=%s ip=%s", id, ip);
	else PugLog("PUGNET steamid=%s ip=%s cc=%s", id, ip, cc);
}

void EmitPug(const char[] fmt, any ...)
{
	if (g_State == MS_None) return;
	// 768, not 480: the LIVESTAT line carries ~20 keys and grew past the old
	// buffer's comfort margin. Truncation here is SILENT and would drop
	// trailing stats, which is the same failure WriteSkillLines was bitten by.
	char body[768];
	VFormat(body, sizeof(body), fmt, 2);
	PugLog("PUG %s %s", g_sToken, body);
}

/** Which pug team is on the survivor side right now, as "a"/"b", or "" when
 *  the orientation mapping has not settled. g_iPugSide[1] is the GAME team of
 *  pug team a; TEAM_SURVIVOR is 2. */
void SurvPugTeam(char[] out, int maxlen)
{
	if (g_iPugSide[1] == TEAM_SURVIVOR) strcopy(out, maxlen, "a");
	else if (g_iPugSide[2] == TEAM_SURVIVOR) strcopy(out, maxlen, "b");
	else out[0] = '\0';
}

/** The side to RECORD for a round, given the pug team observed holding
 *  survivor at round_end (1 = a, 2 = b, 0 = could not see).
 *
 *  The recorded side and the recorded score must come from ONE observer. They
 *  used to come from two: the score was credited by AttributeScore using
 *  ObserveSurvivorPugTeam() (plain majority of rostered players standing on
 *  survivors), while the side was read from SurvPugTeam() (the enforcement
 *  mapping, which only moves on a clear joint majority and otherwise keeps its
 *  previous value). When those two disagreed the round recorded one team's
 *  letter against the other team's score, marked reliable, and contradicted
 *  the match_maps row the same round produced.
 *
 *  So the observation wins, and SurvPugTeam() is consulted only when there was
 *  no observation to have. */
void SurvSideOf(int survPug, char[] out, int maxlen)
{
	if (survPug == 1) strcopy(out, maxlen, "a");
	else if (survPug == 2) strcopy(out, maxlen, "b");
	else SurvPugTeam(out, maxlen);
}

/** " demotick=N hz=R" for a round line, or "" when the demo tick is unknown.
 *  hz is the server tickrate, which converts the round's t_ms to demo ticks.
 *  " demoshift=T:N,T:N" follows when this half has been paused: the site adds
 *  N ticks to every moment after round time T ms (web/src/replay/demoTick.ts). */
void DemoTickArgs(char[] out, int maxlen)
{
	if (g_iRoundDemoTick < 0) { out[0] = '\0'; return; }
	Format(out, maxlen, " demotick=%d hz=%d", g_iRoundDemoTick, RoundToNearest(1.0 / GetTickInterval()));
	for (int i = 0; i < g_iDemoShiftCount; i++)
		Format(out, maxlen, "%s%s%d:%d", out, i == 0 ? " demoshift=" : ",", g_iDemoShiftT[i], g_iDemoShiftTicks[i]);
}

/** The match demo's tick right now: the tick a demo_gototick needs to land on
 *  what the game is doing at this moment, or -1 when no match demo is open.
 *
 *  NOT GetGameTickCount, which is what 0.3.12 to 0.3.14 used and what put
 *  match 186 map 2's half 2 67 s early: the game's tick count stands still
 *  while the server is paused, and the demo does not. In engine.so,
 *  CHLTVDemoRecorder::GetRecordingTick is host_tickcount minus its value at
 *  StartRecording, host_tickcount advances every host tick paused or not, and
 *  the same function stamps every packet written to the file. So the
 *  extension's native IS the file's tick. Without the extension, or before
 *  the tv_record has run, engine time since the tv_record gives the same
 *  count to within a tick or two, because host ticks are paced by real time.
 *
 *  tv_delay is added to both: what the demo records is the SourceTV server's
 *  view, tv_delay seconds behind the game, so the game's "now" is written
 *  that many ticks later. */
int DemoTickNow()
{
	if (!g_bMatchDemoOpen) return -1;
	if (GetFeatureStatus(FeatureType_Native, "SourceTV_GetRecordingTick") == FeatureStatus_Available)
	{
		int tick = SourceTV_GetRecordingTick();
		if (tick >= 0) return tick + g_iDemoDelayTicks;
	}
	return RoundToNearest((GetEngineTime() - g_fDemoEngineAt) / GetTickInterval()) + g_iDemoDelayTicks;
}

/** Below this, a difference between the demo and the round clock is sampling
 *  noise (the engine time fallback wobbles by a tick or two), not a pause. */
#define DEMO_SHIFT_MIN_TICKS 20

/** New go-live: the round clock restarts, and so does its pause list. */
void DemoShiftReset()
{
	g_iDemoShiftCount = 0;
	g_iDemoShiftSum = 0;
	g_iDemoShiftPauseT = -1;
	g_fDemoShiftLastGame = GetGameTime();
}

/** Record whatever the demo has run ahead of the round clock since the last
 *  shift. t is the frozen round time of the pause when one was seen, else now
 *  (a pause too short for the 1 s clock to catch, which is at most a second
 *  out). Past MAX_DEMO_SHIFTS the ticks fold into the last entry, so every
 *  later moment is still right. */
static void DemoShiftRecord()
{
	int now = DemoTickNow();
	int ms = RoundMs();
	if (now < 0 || ms < 0 || g_iRoundDemoTick < 0) return;
	int hz = RoundToNearest(1.0 / GetTickInterval());
	int ahead = now - (g_iRoundDemoTick + RoundToNearest(float(ms) * float(hz) / 1000.0)) - g_iDemoShiftSum;
	if (ahead < DEMO_SHIFT_MIN_TICKS) return;
	int t = g_iDemoShiftPauseT >= 0 ? g_iDemoShiftPauseT : ms;
	g_iDemoShiftPauseT = -1;
	g_iDemoShiftSum += ahead;
	if (g_iDemoShiftCount < MAX_DEMO_SHIFTS)
	{
		g_iDemoShiftT[g_iDemoShiftCount] = t;
		g_iDemoShiftTicks[g_iDemoShiftCount] = ahead;
		g_iDemoShiftCount++;
	}
	else
	{
		g_iDemoShiftTicks[MAX_DEMO_SHIFTS - 1] += ahead;
	}
	PugDebug("demo: shift t=%d ticks=%d", t, ahead);
}

/** Once a second from Timer_PauseClock, whatever paused the game: Rotoblin's
 *  !pause, the leave module's, or an admin's `pause`. A pause is read off the
 *  clock itself rather than any plugin's state: game time that has not moved
 *  since the last second is a paused server, and the round time it froze at
 *  is where the pause sits on the replay's clock. Nothing is recorded while
 *  paused, only once the game runs again, when the whole pause is known. */
void DemoShiftTick()
{
	if (g_iRoundDemoTick < 0 || g_fRoundLiveAt <= 0.0 || g_bRoundEnded) return;
	float game = GetGameTime();
	bool frozen = game == g_fDemoShiftLastGame;
	g_fDemoShiftLastGame = game;
	if (frozen)
	{
		if (g_iDemoShiftPauseT < 0) g_iDemoShiftPauseT = RoundMs();
		return;
	}
	DemoShiftRecord();
}

/** From EmitRoundEnd, so an unpause in the last second of a half is not lost
 *  between clock ticks. */
void DemoShiftCatchUp()
{
	if (g_iRoundDemoTick < 0 || g_fRoundLiveAt <= 0.0) return;
	DemoShiftRecord();
}

/** Milliseconds since this half went live. -1 before it does, which the
 *  parser treats as "no round timing", distinct from 0. */
int RoundMs()
{
	if (g_fRoundLiveAt <= 0.0) return -1;
	return RoundToNearest((GetGameTime() - g_fRoundLiveAt) * 1000.0);
}

/** How many survivors were still standing when the round ended.
 *
 *  This is the entire survival reading. The backend stores the count and
 *  derives "did they make it" from count > 0, rather than this deciding it
 *  here: a versus round only ends when the survivors either wipe or reach the
 *  checkpoint, so a non-zero count is exactly the survivors who got there.
 *  Storing the observation instead of the verdict means the definition can be
 *  revised later without the recorded data being already cooked.
 *
 *  Bots count. A bot walking into the saferoom still means the team survived,
 *  and a mid-round disconnect is precisely when one is holding a survivor
 *  slot. Incapacitated players count as alive, which is correct at this
 *  instant: anyone left incapped outside a closing saferoom is dead by the
 *  time the round is actually over, and if every survivor is down they bleed
 *  out and the count is zero.
 *
 *  MUST be read at round_end time and carried, never re-read inside
 *  Timer_ReadScore's retry chain 2 to 8 seconds later: by then the next half
 *  can have spawned a fresh survivor team and the count would describe the
 *  wrong round entirely. Same discipline as `half` and `surv`. */
/**
 * Survivors still ON THEIR FEET, which is not the same as IsPlayerAlive.
 *
 * IsPlayerAlive is true for an INCAPACITATED survivor, and a versus wipe
 * normally ends with the last players downed rather than fully dead: the round
 * ends the instant the last one goes down, with nobody left to pick them up.
 * Counting those as alive reported a wipe as a survival.
 *
 * Measured on the live box before this changed: rounds recording 0, 1 or 2
 * "alive" averaged 78, 95 and 70 points, statistically indistinguishable from
 * each other, while rounds recording 4 averaged 420. Only 2 of 89 measured
 * rounds recorded a zero, so the map pages reported ~100% survival everywhere.
 * A team that got nowhere and a team that reached the saferoom were being
 * counted the same.
 *
 * PINNED and LEDGED are excluded for the same reason, and pinned is not a
 * detail: match 39 map 2 half 2 recorded 2 "alive" and was a wipe, with one
 * player incapacitated and the other pinned on 1 health, seconds from dying.
 * Excluding only the incapacitated would still have called that a survival.
 *
 * A round cannot end with a survivor pinned or hanging and the rest safe: the
 * saferoom door does not close on a team mate who is still being held. So any
 * of these three at round end is part of the wipe that just finished.
 *
 * Someone carried through the door incapacitated is still saved, and this
 * still reports that correctly: their team mates are standing, so the count is
 * above zero. The only case this changes is the one where NOBODY is standing,
 * which is exactly the wipe.
 */
int CountAliveSurvivors()
{
	int alive = 0;
	for (int i = 1; i <= MaxClients; i++)
	{
		if (!IsClientInGame(i) || GetClientTeam(i) != TEAM_SURVIVOR || !IsPlayerAlive(i)) continue;
		// The same three states the replay sampler marks (RPL_S_INCAP,
		// RPL_S_LEDGED, RPL_S_PINNED). Kept in step with RplClientState
		// deliberately: if the two ever disagree, the map pages and the replay
		// would tell different stories about the same moment.
		if (GetEntProp(i, Prop_Send, "m_isIncapacitated") != 0) continue;
		if (GetEntProp(i, Prop_Send, "m_isHangingFromLedge") != 0) continue;
		if (g_iPinnedBy[i] > 0) continue;
		alive++;
	}
	return alive;
}

/** Close out a half: emit ROUND_END (if a side was resolved) and mark the
 *  half no longer live. This is the single exit point for all three
 *  terminal paths of Event_RoundEnd's score read: the synchronous success,
 *  the delayed retry's success, and the retries-exhausted branch. Missing
 *  any one of the three used to leave that half without its authoritative
 *  surv/score/ended_at AND leave g_fRoundLiveAt stuck, which corrupts
 *  RoundMs() for every event of the NEXT half.
 *
 *  `surv` may be empty when the orientation mapping never settled; the
 *  parser only accepts surv=a or surv=b, so an empty side is skipped rather
 *  than emitted malformed. `half` and `surv` must be values CAPTURED at
 *  round_end time, not read fresh from g_iHalf/g_iPugSide here. The half is
 *  derived from m_bInSecondHalfOfRound at the time the round goes live, and
 *  the team lock timer may have flipped g_iPugSide by the time this is called. */
void EmitRoundEnd(int half, const char[] surv, int score, int alive)
{
	// The pending quad is settled in Event_RoundEnd, BEFORE g_bRoundEnded
	// latches, not here: see the comment there.
	if (surv[0] != '\0')
	{
		// map= rides along for the same reason ROUND_START carries it: the
		// backend otherwise derives this round's map ordinal from how many
		// maps have finished at ARRIVAL time, and the half-2 ROUND_END is
		// emitted immediately before FinalizeMap's MAP_RESULT. Those two
		// datagrams reordering in flight would file the round on the next map.
		// g_sCurrentMap is safe to read here even from the retry chain: that
		// chain is TIMER_FLAG_NO_MAPCHANGE, so it cannot outlive this map.
		// alive= rides on this line rather than becoming an EVENT because
		// eventKinds.ts is explicit that the event feed carries timing, never
		// totals: it is lossy UDP, and a survival rate counted from dropped
		// datagrams would be quietly wrong forever. This line is the same path
		// the authoritative score already takes, covered by the same reliable
		// flag. CountAliveSurvivors never returns a negative, so every value
		// sent here is a real reading; the parser treats absent or
		// non-numeric as "not measured", which is distinct from zero.
		// The demo tick repeats ROUND_START's, because that line is one UDP
		// datagram and losing it would otherwise lose the round's demo sync.
		// This line alone carries the half's pauses, which are only all known
		// now. 16 shifts of at most "9999999:9999999," fit in the 320.
		DemoShiftCatchUp();
		char demo[320];
		DemoTickArgs(demo, sizeof(demo));
		EmitPug("ROUND_END map=%s half=%d surv=%s score=%d alive=%d%s",
			g_sCurrentMap, half, surv, score, alive, demo);
	}
	// Match-critical work first, replay second. RplClose can in principle
	// throw (see the stale-handle note on it), and an unwind here would skip
	// the zeroing below, which corrupts RoundMs() for every event of the next
	// half, and would also skip the caller's FinalizeMap. Nothing between the
	// zeroing and the close can produce another frame, so the close loses
	// nothing by going last.
	g_fRoundLiveAt = 0.0;
	RplClose();
}

/** One discrete thing that happened, for the live feed and the timeline.
 *
 *  Deliberately generic (kind/actor/target/value) rather than a line type per
 *  event: the backend stores it opaquely and the page renders by kind, so
 *  adding another kind later is a plugin-only change. Cosmetic like the rest
 *  of the UDP stream; the authoritative per-player totals still come from the
 *  dump. target may be 0 for events with no second party. half/t ride along
 *  so the viewer can align events against replay frames without a clock.
 *
 *  `kind` MUST exist in src/eventKinds.ts. tests/eventKindsParity.test.ts
 *  enforces that. */
void EmitEvent(const char[] kind, int actor, int target, int value)
{
	if (g_State != MS_Live) return;
	if (actor < 1 || actor > MaxClients || g_iClientRoster[actor] == -1) return;

	char actorId[32], targetId[32];
	strcopy(actorId, sizeof(actorId), g_sRosterId[g_iClientRoster[actor]]);
	targetId[0] = '\0';
	if (target >= 1 && target <= MaxClients && g_iClientRoster[target] != -1)
		strcopy(targetId, sizeof(targetId), g_sRosterId[g_iClientRoster[target]]);

	g_iEventSeq++;
	char tail[64];
	DataFeeds_EventTail(kind, actor, target, tail, sizeof(tail));
	EmitPug("EVENT seq=%d kind=%s actor=%s target=%s value=%d half=%d t=%d%s",
		g_iEventSeq, kind, actorId, targetId[0] == '\0' ? "0" : targetId, value, g_iHalf, RoundMs(), tail);
}

/** Strip anything that would break the log line, and cap the length.
 *
 *  A newline inside a log line IS a second log line as far as the reader is
 *  concerned, so an unstripped one lets a player inject a whole datagram.
 *  Everything else is left alone: the parser takes the remainder of the line
 *  after ' msg=', so spaces and '=' are already safe. */
void SanitizeChat(char[] text, int maxlen)
{
	int w = 0;
	int limit = maxlen - 1 < CHAT_MAX_BYTES ? maxlen - 1 : CHAT_MAX_BYTES;
	for (int r = 0; text[r] != '\0' && w < limit; r++)
	{
		if (text[r] == '\n' || text[r] == '\r') continue;
		text[w++] = text[r];
	}
	text[w] = '\0';
}

/** Conduct alerts (src/conductFlags.ts on the backend).
 *
 *  PUGSAY carries every human's chat and PUGNAME every human's name, on
 *  connect and on each rename, whether or not a match is tracked. Token-less
 *  like PUGNET, so the marker opens the line where no player text can reach,
 *  and the player's text is LAST so nothing typed into it can overwrite the
 *  steamid in front of it. That ordering is why these exist at all: the
 *  engine's own say and "changed name" lines put the player-controlled name
 *  FIRST, and a name can be built to look like somebody else's steamid. */
void EmitConductSay(int client, Event event)
{
	if (!IsClientInGame(client) || IsFakeClient(client)) return;
	char id[32];
	// ModCall_AuthId, not GetClientAuthId: the same id /mod and /staff use,
	// which on the sv_lan 1 test server converts Steam2 by hand (the engine
	// has no SteamID64 there). On every live box it is plain GetClientAuthId.
	if (!ModCall_AuthId(client, id, sizeof(id))) return;
	char text[256];
	event.GetString("text", text, sizeof(text));
	SanitizeChat(text, sizeof(text));
	if (text[0] == '\0') return;
	PugLog("PUGSAY steamid=%s team=%d scope=%s msg=%s", id, GetClientTeam(client), g_bSayTeam[client] ? "team" : "all", text);
}

void EmitConductName(const char[] id, const char[] event, const char[] rawName)
{
	char nm[256];
	strcopy(nm, sizeof(nm), rawName);
	SanitizeChat(nm, sizeof(nm));
	if (nm[0] == '\0') return;
	PugLog("PUGNAME steamid=%s event=%s name=%s", id, event, nm);
}

public void Event_PlayerChangeName(Event event, const char[] name, bool dontBroadcast)
{
	int client = GetClientOfUserId(event.GetInt("userid"));
	if (client < 1 || client > MaxClients || !IsClientInGame(client) || IsFakeClient(client)) return;
	char id[32];
	if (!GetClientAuthId(client, AuthId_SteamID64, id, sizeof(id))) return;
	char newName[MAX_NAME_LENGTH];
	event.GetString("newname", newName, sizeof(newName));
	EmitConductName(id, "change", newName);
}

/** Chat is captured for any tracked match, NOT gated on StatsActive().
 *
 *  That gate exists to keep counters from moving between rounds and during
 *  ready-up. Chat has no counter to protect and those moments are exactly when
 *  the talking happens, so gating it there would throw away most of the value.
 *  RoundMs() returns -1 outside a live round, which the parser already treats
 *  as "no round timing".
 *
 *  Unrostered speakers are dropped, the same discipline EmitEvent follows: a
 *  spectator or admin must never appear in the match record. */
public void Event_PlayerSay(Event event, const char[] name, bool dontBroadcast)
{
	int client = GetClientOfUserId(event.GetInt("userid"));
	if (client < 1 || client > MaxClients) return;

	// Every human's chat for the conduct alerts, match or not, roster or not,
	// BEFORE the gates below. See EmitConductSay.
	EmitConductSay(client, event);

	if (g_State == MS_None) return;
	int slot = g_iClientRoster[client];
	if (slot < 0) return;

	char text[256];
	event.GetString("text", text, sizeof(text));
	SanitizeChat(text, sizeof(text));
	if (text[0] == '\0') return;

	g_iEventSeq++;
	// msg= is LAST on the line, deliberately. The parser takes everything
	// after the first ' msg=' as the message, so any field emitted after it
	// could be forged by typing it into chat.
	EmitPug("CHAT seq=%d half=%d t=%d steamid=%s team=%s msg=%s",
		g_iEventSeq, g_iHalf, RoundMs(), g_sRosterId[slot],
		g_iRosterTeam[slot] == 1 ? "a" : "b", text);
}

/** Emit with actor/target as client indices, gated on StatsActive() so
 *  nothing fires between rounds or during ready-up (the same gate the "dp"
 *  emission in pug-stats.inc already uses). EmitEvent itself resolves
 *  actor/target to roster ids and silently drops anything whose actor is not
 *  rostered, so an unrostered spectator or admin can never appear in the
 *  feed. */
void EmitClientEvent(const char[] kind, int actor, int target, int value)
{
	if (!StatsActive()) return;
	EmitEvent(kind, actor, target, value);
}

/** Verbose diagnostic, off by default. Goes to the SourceMod log rather than
 *  the logaddress stream on purpose: the UDP grammar is parsed by the backend
 *  (src/logParse.ts) and free-text debug lines there would be noise at best and
 *  mis-parses at worst. Read these with
 *  `tail -f addons/sourcemod/logs/L<date>.log` on the box. */
void PugDebug(const char[] fmt, any ...)
{
	if (!g_cvDebug.BoolValue) return;
	char line[480];
	VFormat(line, sizeof(line), fmt, 2);
	LogMessage("[pug] %s", line);
}

/** Authoritative dump line into the RCON response body of the running server cmd.
 *
 *  1024, not 480: a full 26-key SKILL line (pug-stats.inc's WriteSkillLines) can
 *  run past 480 once several stats hit multi-digit values, and the backend
 *  parser ignores unknown/missing keys by design, so a line truncated here
 *  would silently drop stats rather than error anywhere. */
void DumpLine(const char[] fmt, any ...)
{
	char line[1024];
	VFormat(line, sizeof(line), fmt, 2);
	PrintToServer("%s", line);
}

// ---------- replay byte packing ----------
// Explicit little-endian, one byte per cell, so the file never depends on how
// this machine lays out a native word. The whole buffer goes out in a single
// WriteFile at size = 1.

int RplU8(int pos, int v)
{
	g_iRplBuf[pos] = v & 0xFF;
	return pos + 1;
}

int RplU16(int pos, int v)
{
	g_iRplBuf[pos]     = v & 0xFF;
	g_iRplBuf[pos + 1] = (v >> 8) & 0xFF;
	return pos + 2;
}

int RplU32(int pos, int v)
{
	g_iRplBuf[pos]     = v & 0xFF;
	g_iRplBuf[pos + 1] = (v >> 8) & 0xFF;
	g_iRplBuf[pos + 2] = (v >> 16) & 0xFF;
	g_iRplBuf[pos + 3] = (v >> 24) & 0xFF;
	return pos + 4;
}

/** Clamp before packing. Source world bounds are +/- 16384 so a real position
 *  always fits an int16, but a detached or uninitialised entity can report
 *  something absurd, and wrapping it would draw a player on the far side of
 *  the map rather than at the edge. */
int RplClampI16(int v)
{
	if (v >  32767) return  32767;
	if (v < -32768) return -32768;
	return v;
}

/** Clamp before packing an unsigned field. GetClientHealth returns a negative
 *  value for a dead player and m_iClip1 is -1 for a weapon with no clip; both
 *  would wrap through RplU16 to roughly 65535 and reach the reader as a
 *  plausible wrong number rather than as an error, which is exactly the kind
 *  of silent divergence from src/replayFormat.ts this format guards against. */
int RplClampU16(int v)
{
	if (v > 65535) return 65535;
	if (v < 0) return 0;
	return v;
}

int RplI16(int pos, int v)
{
	// Two's complement, so the byte pattern of a negative int16 is the low 16
	// bits of the negative int32. No separate path needed.
	return RplU16(pos, RplClampI16(v));
}

/** Fixed-width ASCII, nul padded. */
int RplStr(int pos, const char[] s, int len)
{
	// strlen hoisted out of the loop: inside it, this is quadratic.
	int n = strlen(s);
	if (n > len) n = len;
	// A ternary mixing a char branch with an int branch does not typecheck
	// under newdecls (error 450, even between two char-typed values), so this
	// is spelled as if/else instead. Same bytes either way.
	for (int i = 0; i < len; i++)
	{
		if (i < n) g_iRplBuf[pos + i] = s[i];
		else g_iRplBuf[pos + i] = 0;
	}
	return pos + len;
}

// ---------- replay world entity tracking ----------

/** Which replay entity kind a world entity classname maps to, or 0 for one we
 *  do not record.
 *
 *  These three classnames are all in use by this deployment's own plugins:
 *  "infected" in l4dready.sp, "witch" in l4d1_random_witch_model.sp,
 *  "tank_rock" in l4d_ssi_teleport_fix.sp. Anything else is ignored. */
int RplWorldKind(const char[] classname)
{
	if (StrEqual(classname, "infected"))  return RPL_K_COMMON;
	if (StrEqual(classname, "witch"))     return RPL_K_WITCH;
	if (StrEqual(classname, "tank_rock")) return RPL_K_TANK_ROCK;
	return 0;
}

/** The whole reason the recorder is affordable.
 *
 *  The obvious implementation finds these with FindEntityByClassname on every
 *  frame, which walks the entity table once per classname, ten times a second,
 *  on a box that already overruns about 1% of its frames. Creation and
 *  destruction are events the engine raises anyway, so the work moves off the
 *  sampling path entirely and the per-frame cost becomes walking about thirty
 *  tracked references.
 *
 *  References, not indices: the engine recycles indices, and a stale index
 *  would silently start reporting a different entity's position. */
public void OnEntityCreated(int entity, const char[] classname)
{
	if (g_hRplEnts == null) return;
	if (RplWorldKind(classname) == 0) return;
	g_hRplEnts.Push(EntIndexToEntRef(entity));
}

public void OnEntityDestroyed(int entity)
{
	if (g_hRplEnts == null || entity < 0) return;
	int ref = EntIndexToEntRef(entity);
	int at = g_hRplEnts.FindValue(ref);
	if (at != -1) g_hRplEnts.Erase(at);
}

// ---------- replay file lifecycle ----------

/** Open this round's replay file and write its header.
 *
 *  Every failure path here is silent to the match: replay recording simply
 *  does not happen. Nothing in this function may throw into the round going
 *  live. */
void RplOpen()
{
	RplClose();               // paranoia: a previous round that never closed
	if (g_bReplayFailed) return;
	// MS_Ended is allowed so an all-night session keeps recording after a
	// finale has closed the match. Nothing else about MS_Ended changes: the
	// result was already reported and no further ROUND_START is ever emitted.
	if (g_State != MS_Live
		&& !(g_State == MS_Ended && g_cvReplayAfterEnd.BoolValue)
		&& !(g_State == MS_None && g_cvReplayStandalone.BoolValue)) return;

	int hz = g_cvReplayHz.IntValue;
	if (hz <= 0) return;

	char dir[PLATFORM_MAX_PATH];
	g_cvReplayDir.GetString(dir, sizeof(dir));
	if (dir[0] == '\0') return;
	if (!DirExists(dir) && !CreateDirectory(dir, 511))
	{
		LogError("pug: cannot create replay dir '%s'; recording disabled for this match", dir);
		g_bReplayFailed = true;
		return;
	}

	char path[PLATFORM_MAX_PATH];
	// Same naming convention as the demos, and for the same reason: the link
	// between a file and its match is a property of the filename, so it
	// survives a backend restart. There is no datagram announcing this file.
	Format(path, sizeof(path), "%s/pug_%s_%d_%d.rpl", dir, g_sToken, g_iRplMapSeq, g_iHalf);
	g_hReplay = OpenFile(path, "wb");
	if (g_hReplay == null)
	{
		LogError("pug: cannot open '%s'; replay recording disabled for this match", path);
		g_bReplayFailed = true;
		return;
	}

	int entHz = g_cvReplayEntityHz.IntValue;
	if (entHz > hz) entHz = hz;
	g_iRplEntityEveryN = (entHz <= 0) ? 0 : (hz / entHz);
	if (g_iRplEntityEveryN < 1 && entHz > 0) g_iRplEntityEveryN = 1;

	int p = 0;
	p = RplStr(p, "L4RP", 4);
	p = RplU16(p, RPL_VERSION);
	p = RplU8(p, g_iMapCount);
	p = RplU8(p, g_iHalf);
	p = RplU8(p, hz);
	p = RplU8(p, entHz);
	p = RplU16(p, 0);                          // reserved, pads token to 12
	p = RplStr(p, g_sToken, 32);
	p = RplStr(p, g_sCurrentMap, 32);
	// Kept: the live push names the round by this same value.
	int startedUnix = GetTime();
	p = RplU32(p, startedUnix);
	p = RplU32(p, 0);                          // indexOffset, patched at close
	p = RplU32(p, 0);                          // indexCount, patched at close
	// Which roster entries get the eight slots the format carries.
	//
	// Normally every entry fits and this is the identity mapping. It stops
	// being the identity when the roster is over-full, which happens when one
	// person is on the server under two accounts: match 65 (2026-09-20) had
	// nine on the roster, and taking the first eight in roster order wrote a
	// slot for the account that never connected while the account actually
	// playing fell off the end and was recorded in no frame at all. Connected
	// entries are chosen first so the file always describes the people who
	// are really in the round. Roster order is kept among the chosen, so slot
	// numbers and colours do not shuffle for the ordinary case.
	int rplSlotRoster[RPL_SLOTS];
	for (int slot = 0; slot < RPL_SLOTS; slot++) rplSlotRoster[slot] = -1;
	for (int i = 0; i < MAX_ROSTER; i++) g_iRplSlotOf[i] = -1;
	{
		bool chosen[MAX_ROSTER];
		int taken = 0;
		// Pass 1: roster entries with somebody connected on them.
		for (int i = 0; i < g_iRosterCount && taken < RPL_SLOTS; i++)
		{
			if (g_sRosterId[i][0] == '\0') continue;
			for (int c = 1; c <= MaxClients; c++)
			{
				if (g_iClientRoster[c] == i && IsClientInGame(c)) { chosen[i] = true; taken++; break; }
			}
		}
		// Pass 2: whatever room is left, in roster order.
		for (int i = 0; i < g_iRosterCount && taken < RPL_SLOTS; i++)
		{
			if (chosen[i] || g_sRosterId[i][0] == '\0') continue;
			chosen[i] = true;
			taken++;
		}
		int slot = 0;
		for (int i = 0; i < g_iRosterCount && slot < RPL_SLOTS; i++)
		{
			if (!chosen[i]) continue;
			rplSlotRoster[slot] = i;
			g_iRplSlotOf[i] = slot;
			slot++;
		}
		if (taken < g_iRosterCount)
		{
			LogError("pug: roster of %d does not fit the replay's %d slots; %d left out of this round's recording",
				g_iRosterCount, RPL_SLOTS, g_iRosterCount - taken);
		}
	}

	for (int slot = 0; slot < RPL_SLOTS; slot++)
	{
		int id64[2];
		// An empty slot writes 0, which the reader decodes as "nobody", never
		// as a SteamID that happens to be small.
		int r = rplSlotRoster[slot];
		if (r >= 0 && g_sRosterId[r][0] != '\0') StringToInt64(g_sRosterId[r], id64);
		else { id64[0] = 0; id64[1] = 0; }
		p = RplU32(p, id64[0]);
		p = RplU32(p, id64[1]);
	}
	while (p < 152) p = RplU8(p, 0);
	p = RplU32(p, 0);                          // frameCount, patched at close
	// Version 3: which slots are infected THIS round. A connected player's real
	// side wins; a disconnected one takes the side the orientation mapping
	// gives their pug team. Readers used to assume slots 0 to 3 were the
	// survivors, which is wrong every second half and for any roster taken in
	// join order (auto-track, !load_4v4p).
	int infectedMask = 0;
	for (int slot = 0; slot < RPL_SLOTS; slot++)
	{
		int r = rplSlotRoster[slot];
		if (r < 0) continue;
		int side = 0;
		for (int c = 1; c <= MaxClients; c++)
		{
			if (g_iClientRoster[c] == r && IsClientInGame(c)) { side = GetClientTeam(c); break; }
		}
		if (side != TEAM_SURVIVOR && side != TEAM_INFECTED) side = g_iPugSide[g_iRosterTeam[r]];
		if (side == TEAM_INFECTED) infectedMask |= (1 << slot);
	}
	p = RplU8(p, infectedMask);                // 156: infected slot mask
	p = RplU8(p, 1);                           // 157: mask is filled

	// Line of sight (158). Ranks follow the mask just written, occupied slots
	// in slot order, four per side at most: exactly what sideRanks() in
	// src/replayFormat.ts computes from the header, so a reader needs nothing
	// but the header to know which bit means which pair.
	g_bRplLos = g_cvReplayLos.BoolValue;
	{
		int ns = 0, ni = 0;
		for (int slot = 0; slot < RPL_SLOTS; slot++)
		{
			g_iRplSurvRank[slot] = -1;
			g_iRplInfRank[slot] = -1;
			if (rplSlotRoster[slot] < 0) continue;
			if (infectedMask & (1 << slot)) { if (ni < 4) g_iRplInfRank[slot] = ni++; }
			else if (ns < 4) g_iRplSurvRank[slot] = ns++;
		}
	}
	p = RplU8(p, g_bRplLos ? 1 : 0);           // 158: frames carry line of sight
	while (p < RPL_HEADER_BYTES) p = RplU8(p, 0);

	// Reset BEFORE the write, not after: a failed header write goes straight to
	// RplFail -> RplClose, which would otherwise append the PREVIOUS round's
	// keyframes to this broken file and patch it with a stale indexOffset and
	// frameCount.
	g_iReplayFrames = 0;
	g_iReplayBytes = RPL_HEADER_BYTES;
	g_iRplLastKeyMs = -RPL_KEYFRAME_MS;        // forces a keyframe on frame one
	g_iRplFrameNo = 0;
	g_bRplSampling = false;                    // a previous round's abort is not this round's
	g_hRplIndexT.Clear();
	g_hRplIndexOff.Clear();
	g_iRplPushRound = 0;                       // a failed write below closes no push round

	if (!WriteFile(g_hReplay, g_iRplBuf, RPL_HEADER_BYTES, 1))
	{
		LogError("pug: replay header write failed; recording disabled for this match");
		RplFail();
		return;
	}
	// Only after the header is safely on disk: a failed write goes to RplFail
	// above and this round is never pushed at all.
	g_iRplPushRound = LivePushOpen(g_sToken, g_iRplMapSeq, g_iHalf, startedUnix);
	LivePushAppend(g_iRplBuf, RPL_HEADER_BYTES);

	RplResolveSurvivorCharProp();

	float interval = 1.0 / float(hz);
	g_hReplayTimer = CreateTimer(interval, Timer_RplFrame, _, TIMER_REPEAT | TIMER_FLAG_NO_MAPCHANGE);
	PugDebug("replay: recording %s at %dHz (entities %dHz)", path, hz, entHz);
}

/** Resolve m_survivorCharacter against a real client, once.
 *
 *  FAKE CLIENTS ARE SKIPPED, and that is the whole point of this loop rather
 *  than a bare IsClientInGame check. SourceTV is a fake client, it is live on
 *  this server, it connects at server start so it usually holds a low index,
 *  and its edict is not a CTerrorPlayer. Asking it would answer "absent",
 *  latch that answer for the lifetime of the plugin load, log an error
 *  blaming the game build, and make every survivor in every replay record
 *  character 0. Survivor bots would answer correctly, being CTerrorPlayer,
 *  but they are fake clients too, so skipping all of them is the rule with no
 *  exceptions to get wrong.
 *
 *  An unresolved state is NOT cached: the checked flag is set only when a real
 *  client actually answered. Caching "nobody had joined yet" as a permanent
 *  miss would be the same bug in a different coat, so RplOpen retries every
 *  round until the question can be answered, and the sampler writes 0 in the
 *  meantime. */
void RplResolveSurvivorCharProp()
{
	if (g_bRplSurvCharChecked) return;
	for (int i = 1; i <= MaxClients; i++)
	{
		if (!IsClientInGame(i) || IsFakeClient(i)) continue;
		g_bRplHasSurvChar = HasEntProp(i, Prop_Send, "m_survivorCharacter");
		g_bRplSurvCharChecked = true;
		if (!g_bRplHasSurvChar)
			LogError("pug: m_survivorCharacter is absent; replays will record survivor character 0");
		return;
	}
}

/** Give up on replays for the rest of the match. */
void RplFail()
{
	g_bReplayFailed = true;
	RplClose();
}

/** Close the file, appending the keyframe index and patching the header.
 *
 *  The index and the frame count cannot be known until now, which is why the
 *  header reserves space for them rather than carrying them up front. A file
 *  that was never closed therefore reads as indexless and frameless, which is
 *  exactly the truth about it, instead of carrying a plausible wrong offset. */
void RplClose()
{
	// Diagnostic for a sampler invocation that was unwound by a native error.
	// Timer_RplFrame clears this flag at every normal exit, so finding it set
	// here means the last invocation never finished, and without this line
	// that failure is swallowed entirely: Timer_RplFrame's own latch only
	// notices on its NEXT tick, which never comes once the timer is killed.
	// Nothing is corrupted when it happens, because the single WriteFile is
	// the last step of a frame, so a partial frame is never written. Cleared
	// as it is logged, so one unwind reports once.
	if (g_bRplSampling)
	{
		g_bRplSampling = false;
		LogError("pug: replay sampler was unwound during frame %d; the failure is diagnostic only, no frame was partially written", g_iReplayFrames);
	}

	// The handle is taken and the global nulled BEFORE anything can throw, and
	// the kill itself is deferred to the very end of this function.
	//
	// SourceMod frees a TIMER_FLAG_NO_MAPCHANGE timer at level shutdown, so a
	// KillTimer on a handle left over from a previous map raises a native error
	// that unwinds whoever called RplClose. One of those callers is OnMapStart,
	// whose next statement is the g_bPendingFinalize failsafe, i.e. a replay
	// problem would cost a map its result. OnMapEnd below closes while the
	// handle is still valid so this cannot normally arise; nulling first and
	// killing last means that even if it somehow did, the file is already
	// finished and the bad handle is gone after one attempt.
	Handle timer = g_hReplayTimer;
	g_hReplayTimer = null;
	if (g_hReplay == null)
	{
		if (timer != null) KillTimer(timer);
		return;
	}

	int count = g_hRplIndexT.Length;
	int indexOffset = g_iReplayBytes;
	bool ok = true;

	if (count > 0)
	{
		int p = 0;
		for (int i = 0; i < count; i++)
		{
			// The buffer holds RPL_FRAME_MAX bytes, far more than any index
			// this loop writes for a round of sane length, but flush in
			// chunks anyway so a very long round cannot overrun it.
			if (p + RPL_INDEX_RECORD > RPL_FRAME_MAX)
			{
				if (!WriteFile(g_hReplay, g_iRplBuf, p, 1)) { ok = false; break; }
				LivePushAppend(g_iRplBuf, p);
				p = 0;
			}
			p = RplU32(p, g_hRplIndexT.Get(i));
			p = RplU32(p, g_hRplIndexOff.Get(i));
		}
		if (ok && p > 0)
		{
			if (!WriteFile(g_hReplay, g_iRplBuf, p, 1)) ok = false;
			else LivePushAppend(g_iRplBuf, p);
		}
	}

	if (ok)
	{
		// Patch indexOffset and indexCount at byte 80, then frameCount at 152.
		int p = 0;
		p = RplU32(p, count > 0 ? indexOffset : 0);
		p = RplU32(p, count);
		if (!FileSeek(g_hReplay, 80, SEEK_SET) || !WriteFile(g_hReplay, g_iRplBuf, 8, 1)) ok = false;
		if (ok)
		{
			RplU32(0, g_iReplayFrames);
			if (!FileSeek(g_hReplay, 152, SEEK_SET) || !WriteFile(g_hReplay, g_iRplBuf, 4, 1)) ok = false;
		}
	}
	if (!ok) LogError("pug: replay close incomplete; the file is still playable, seeking will be slow");
	// The header patches above are not appends, so the push carries their
	// values and the site writes them into its copy. Only when every write
	// succeeded; otherwise the copy stays exactly as unpatched as the file.
	LivePushClose(g_iRplPushRound, ok, count > 0 ? indexOffset : 0, count, g_iReplayFrames,
		indexOffset + count * RPL_INDEX_RECORD);
	g_iRplPushRound = 0;

	delete g_hReplay;
	g_hReplay = null;
	PugDebug("replay: closed after %d frames, %d bytes", g_iReplayFrames, g_iReplayBytes);

	// Last, so that nothing above it is skipped if this handle is stale.
	if (timer != null) KillTimer(timer);
}

// ---------- replay sampler ----------

/** How long a boomer biling keeps a survivor marked.
 *
 *  m_vomitStart is the game time the biling started, not a boolean, so the
 *  bit is derived from how long ago it was. This duration is the one number
 *  in the sampler that was not read off a netprop dump, so confirm it in game:
 *  a wrong value here shows the bile overlay for the wrong length of time and
 *  nothing else. */
#define RPL_BILE_SECONDS 20.0

/** State bits for one in-game client. */
int RplClientState(int client, bool ghost)
{
	int state = RPL_S_PRESENT;
	if (IsPlayerAlive(client)) state |= RPL_S_ALIVE;
	if (GetEntPropFloat(client, Prop_Send, "m_burnPercent") > 0.0) state |= RPL_S_BURNING;
	float vomit = GetEntPropFloat(client, Prop_Send, "m_vomitStart");
	if (vomit > 0.0 && GetGameTime() - vomit < RPL_BILE_SECONDS) state |= RPL_S_BILED;
	if (GetClientTeam(client) == TEAM_SURVIVOR)
	{
		if (GetEntProp(client, Prop_Send, "m_isIncapacitated")) state |= RPL_S_INCAP;
		if (GetEntProp(client, Prop_Send, "m_isHangingFromLedge")) state |= RPL_S_LEDGED;
		if (g_iPinnedBy[client] > 0) state |= RPL_S_PINNED;
	}
	else if (ghost) state |= RPL_S_GHOST;
	return state;
}

bool RplIsGhost(int client)
{
	return GetClientTeam(client) == TEAM_INFECTED
		&& GetEntProp(client, Prop_Send, "m_isGhost") != 0;
}

/** Which entity kind a non-rostered in-game client is. */
int RplBotKind(int client)
{
	if (GetClientTeam(client) == TEAM_SURVIVOR) return RPL_K_SURVIVOR_BOT;
	if (GetClientTeam(client) != TEAM_INFECTED) return 0;
	switch (GetEntProp(client, Prop_Send, "m_zombieClass"))
	{
		case ZC_SMOKER: return RPL_K_SMOKER_AI;
		case ZC_BOOMER: return RPL_K_BOOMER_AI;
		case ZC_HUNTER: return RPL_K_HUNTER_AI;
		case ZC_TANK:   return RPL_K_TANK_AI;
	}
	return 0;
}

/** Weapon classname to a small id. The viewer renders a label per id, so the
 *  numbers only have to be stable, not meaningful. 0 is "none or unknown",
 *  which is also what an infected player records. */
int RplWeaponId(const char[] cls)
{
	if (StrEqual(cls, "weapon_pistol"))          return 1;
	if (StrEqual(cls, "weapon_smg"))             return 2;
	if (StrEqual(cls, "weapon_pumpshotgun"))     return 3;
	if (StrEqual(cls, "weapon_autoshotgun"))     return 4;
	if (StrEqual(cls, "weapon_rifle"))           return 5;
	if (StrEqual(cls, "weapon_hunting_rifle"))   return 6;
	if (StrEqual(cls, "weapon_pipe_bomb"))       return 7;
	if (StrEqual(cls, "weapon_molotov"))         return 8;
	if (StrEqual(cls, "weapon_first_aid_kit"))   return 9;
	if (StrEqual(cls, "weapon_pain_pills"))      return 10;
	return 0;
}

// ---------- line of sight (frame bytes 6-7) ----------

/** An allowlist of what blocks sight: the world, and entities that are drawn
 *  and solid (props, doors, breakables, func_wall/func_rotating/func_brush).
 *  Everything else passes: players, common infected (a common walking between
 *  a survivor and a hunter is not a wall), weapons and ammo piles, and
 *  invisible entities such as env_player_blocker and triggers. The direction
 *  matters: an invisible blocker must never make a visible infected count as
 *  hidden, because "hidden" is what would wrongly flag a player who aimed at
 *  it. */
public bool RplLosFilter(int ent, int mask, any viewer)
{
	if (ent == 0) return true;
	if (ent <= MaxClients || !IsValidEntity(ent)) return false;
	char cls[32];
	GetEntityClassname(ent, cls, sizeof(cls));
	return StrContains(cls, "prop_") == 0
		|| StrContains(cls, "func_door") == 0
		|| StrContains(cls, "func_breakable") == 0
		|| StrContains(cls, "func_wall") == 0
		|| StrContains(cls, "func_rotating") == 0
		|| StrEqual(cls, "func_brush");
}

bool RplLosClear(const float from[3], const float to[3], int viewer)
{
	// MASK_VISIBLE leaves out CONTENTS_WINDOW and CONTENTS_GRATE, so glass,
	// fences and grates do not block, as they do not block a player's view.
	TR_TraceRayFilter(from, to, MASK_VISIBLE, RayType_EndPoint, RplLosFilter, viewer);
	return !TR_DidHit();
}

/** Visible when any of three points is: eye, chest, feet. Generous on purpose,
 *  so an infected whose head clears a wall counts as seen and aiming at it can
 *  never count as aiming through a wall. */
bool RplCanSee(int viewer, int target)
{
	float eye[3], org[3], pt[3];
	GetClientEyePosition(viewer, eye);
	GetClientEyePosition(target, pt);
	if (RplLosClear(eye, pt, viewer)) return true;
	GetClientAbsOrigin(target, org);
	pt = org; pt[2] += 36.0;
	if (RplLosClear(eye, pt, viewer)) return true;
	pt = org; pt[2] += 8.0;
	return RplLosClear(eye, pt, viewer);
}

bool RplLosViewer(int c)
{
	return IsPlayerAlive(c) && GetClientTeam(c) == TEAM_SURVIVOR
		&& !GetEntProp(c, Prop_Send, "m_isIncapacitated")
		&& !GetEntProp(c, Prop_Send, "m_isHangingFromLedge");
}

bool RplLosTarget(int c)
{
	return IsPlayerAlive(c) && GetClientTeam(c) == TEAM_INFECTED && !RplIsGhost(c)
		&& GetEntProp(c, Prop_Send, "m_zombieClass") != ZC_TANK;
}

/** The 16 bits for one frame. slotClient is the sampler's slot to client map
 *  (0 for an empty slot). */
int RplLosBits(const int[] slotClient)
{
	int bits = 0;
	for (int s = 0; s < RPL_SLOTS; s++)
	{
		int sr = g_iRplSurvRank[s], sc = slotClient[s];
		if (sr < 0 || sc == 0 || !RplLosViewer(sc)) continue;
		for (int i = 0; i < RPL_SLOTS; i++)
		{
			int ir = g_iRplInfRank[i], ic = slotClient[i];
			if (ir < 0 || ic == 0 || !RplLosTarget(ic)) continue;
			// The survivor this infected is pinning obviously knows where it is,
			// so the pair counts as seen; recording it as 0 would look exactly
			// like "hidden", the direction that could wrongly flag a teammate.
			if (g_iPinnedBy[sc] == ic) { bits |= 1 << (sr * 4 + ir); continue; }
			if (RplCanSee(sc, ic)) bits |= 1 << (sr * 4 + ir);
		}
	}
	return bits;
}

public Action Cmd_Los(int client, int args)
{
	if (args < 2) { ReplyToCommand(client, "usage: sm_pug_los <viewer> <target>"); return Plugin_Handled; }
	char a[64], b[64];
	GetCmdArg(1, a, sizeof(a));
	GetCmdArg(2, b, sizeof(b));
	int v = FindTarget(client, a, false, false), t = FindTarget(client, b, false, false);
	if (v < 1 || t < 1) return Plugin_Handled;
	float eye[3], org[3], pt[3];
	GetClientEyePosition(v, eye);
	GetClientEyePosition(t, pt);
	bool head = RplLosClear(eye, pt, v);
	GetClientAbsOrigin(t, org);
	pt = org; pt[2] += 36.0;
	bool chest = RplLosClear(eye, pt, v);
	pt = org; pt[2] += 8.0;
	bool feet = RplLosClear(eye, pt, v);
	ReplyToCommand(client, "LOS %N -> %N: head=%d chest=%d feet=%d visible=%d dist=%.0f",
		v, t, head, chest, feet, head || chest || feet, GetVectorDistance(eye, org));
	return Plugin_Handled;
}

public Action Cmd_LosBench(int client, int args)
{
	int n = 1000;
	if (args >= 1) { char s[16]; GetCmdArg(1, s, sizeof(s)); n = StringToInt(s); }
	if (n < 1) n = 1;
	if (n > 100000) n = 100000;
	int v = 0, t = 0;
	for (int c = 1; c <= MaxClients; c++)
	{
		if (!IsClientInGame(c) || !IsPlayerAlive(c)) continue;
		if (v == 0 && GetClientTeam(c) == TEAM_SURVIVOR) v = c;
		if (t == 0 && GetClientTeam(c) == TEAM_INFECTED && !RplIsGhost(c)) t = c;
	}
	if (v == 0 || t == 0) { ReplyToCommand(client, "need a living survivor and a spawned infected"); return Plugin_Handled; }
	int seen = 0;
	float start = GetEngineTime();
	for (int i = 0; i < n; i++) if (RplCanSee(v, t)) seen++;
	float us = (GetEngineTime() - start) * 1000000.0 / float(n);
	ReplyToCommand(client, "LOSBENCH %N -> %N: %d calls, %.1f us each, visible %d of %d; a full frame is at most 16 calls = %.0f us",
		v, t, n, us, seen, n, us * 16.0);
	return Plugin_Handled;
}

public Action Timer_RplFrame(Handle timer)
{
	// Re-entry latch. Only WriteFile failures below report themselves; a native
	// error anywhere else in this callback (a netprop absent on some entity,
	// say) just unwinds it, and the repeating timer then retries ten times a
	// second for the rest of the match. SourcePawn cannot catch that, but it
	// can notice it: the flag is set at the top and cleared at every normal
	// exit, so finding it set on entry means the last invocation did not
	// finish. Log once, then give up on replays.
	if (g_bRplSampling)
	{
		g_bRplSampling = false;
		LogError("pug: replay sampler aborted mid-frame at frame %d; recording disabled for this match", g_iReplayFrames);
		RplFail();
		return Plugin_Stop;
	}
	g_bRplSampling = true;

	if (g_hReplay == null)
	{
		g_bRplSampling = false;
		g_hReplayTimer = null;
		return Plugin_Stop;
	}

	int tMs = RoundMs();
	// -1 means the round is not live. Nothing to time a frame against, so
	// skip rather than write a frame the viewer cannot place.
	if (tMs < 0)
	{
		g_bRplSampling = false;
		return Plugin_Continue;
	}

	// Keyframe BEFORE the frame is written, so the recorded offset is where
	// this frame actually begins.
	if (tMs - g_iRplLastKeyMs >= RPL_KEYFRAME_MS)
	{
		g_hRplIndexT.Push(tMs);
		g_hRplIndexOff.Push(g_iReplayBytes);
		g_iRplLastKeyMs = tMs;
	}

	bool sampleEntities = g_iRplEntityEveryN > 0 && (g_iRplFrameNo % g_iRplEntityEveryN) == 0;
	g_iRplFrameNo++;

	// One pass over clients, building both the slot lookup and the list of
	// non-rostered clients. The naive version loops MaxClients once per slot,
	// which is eight times the work for no benefit.
	int slotClient[RPL_SLOTS];
	int bots[MAXPLAYERS + 1];
	int botCount = 0;
	for (int c = 1; c <= MaxClients; c++)
	{
		if (!IsClientInGame(c)) continue;
		// Roster index, then the slot the header gave it. The two were the
		// same thing until an over-full roster made them differ; reading
		// g_iClientRoster straight into the frame would put a player in a
		// slot the header says belongs to somebody else.
		int r = g_iClientRoster[c];
		int slot = (r >= 0 && r < MAX_ROSTER) ? g_iRplSlotOf[r] : -1;
		if (slot >= 0 && slot < RPL_SLOTS) slotClient[slot] = c;
		else if (IsPlayerAlive(c)) bots[botCount++] = c;
	}

	// Player block first, at a fixed offset, then entities appended after it.
	// The entity count is not known until they are gathered, so the frame
	// header is patched once the whole frame is packed.
	int p = RPL_FRAME_HEADER;
	float pos[3], ang[3];

	for (int slot = 0; slot < RPL_SLOTS; slot++)
	{
		int client = slotClient[slot];
		if (client == 0)
		{
			// Empty slot: an all-zero record, which decodes as state 0, which
			// is "not present". Distinct from a dead player, who is PRESENT
			// with ALIVE clear.
			for (int i = 0; i < RPL_PLAYER_RECORD; i++) p = RplU8(p, 0);
			continue;
		}
		GetClientAbsOrigin(client, pos);
		GetClientEyeAngles(client, ang);

		bool survivor = GetClientTeam(client) == TEAM_SURVIVOR;
		int temp = 0, weaponId = 0, clip = 0, reserve = 0;
		if (survivor)
		{
			// Temporary health is carried separately from permanent health
			// because the viewer draws a two-tone bar, and because a temp
			// health jump is the signal the deferred pills detection will need.
			// m_healthBuffer is NOT the current value: the game writes it only
			// when temp health is given or taken, stamps m_healthBufferTime,
			// and decays it lazily at pain_pills_decay_rate per second (the
			// same read as l4d_lib's GetTempHealth). Read raw, it sat at a
			// resting 1 for every survivor in every replay before 0.3.28.
			float tempF = GetEntPropFloat(client, Prop_Send, "m_healthBuffer")
				- (GetGameTime() - GetEntPropFloat(client, Prop_Send, "m_healthBufferTime")) * PillsDecayRate();
			if (tempF > 0.0) temp = RoundToFloor(tempF);

			int wep = GetEntPropEnt(client, Prop_Send, "m_hActiveWeapon");
			if (wep > 0 && IsValidEntity(wep))
			{
				char wcls[64];
				GetEntityClassname(wep, wcls, sizeof(wcls));
				weaponId = RplWeaponId(wcls);
				clip = GetEntProp(wep, Prop_Send, "m_iClip1");
				int ammoType = GetEntProp(wep, Prop_Send, "m_iPrimaryAmmoType");
				if (ammoType >= 0) reserve = GetEntProp(client, Prop_Send, "m_iAmmo", _, ammoType);
			}
		}

		p = RplI16(p, RoundToNearest(pos[0]));
		p = RplI16(p, RoundToNearest(pos[1]));
		p = RplI16(p, RoundToNearest(pos[2]));
		p = RplI16(p, RoundToNearest(ang[1] * 100.0));    // yaw, 0.01 degree
		// Pitch is -89..89 degrees, so its low byte IS its int8 two's
		// complement representation. The mask is what makes that explicit.
		p = RplU8(p, RoundToNearest(ang[0]) & 0xFF);
		p = RplU8(p, RplClientState(client, RplIsGhost(client)));
		// Clamped, not packed raw: health is negative on a dead player and clip
		// is -1 for a clipless weapon, and either would wrap to about 65535.
		p = RplU16(p, RplClampU16(GetClientHealth(client)));
		p = RplU16(p, RplClampU16(temp));
		// Version 2: this byte is the survivor character for a survivor and
		// the zombie class for an infected. It was always 0 for survivors
		// before, so this fills a field rather than growing the record, which
		// is why no offset below this line moves.
		//
		// Guarded, not read blind: an absent netprop throws, and a throw here
		// takes the whole match's recording down through the latch and
		// RplFail. Falling back to 0 costs a neutral portrait for the round.
		//
		// Only m_survivorCharacter is guarded. m_zombieClass beside it is read
		// blind on purpose: it has shipped in production on this exact engine
		// build since long before version 2 (see the reads in the tank and
		// boomer paths below), so its presence is established by the plugin
		// having run, not assumed. m_survivorCharacter arrived with this
		// change and has never run anywhere.
		p = RplU8(p, survivor
			? (g_bRplHasSurvChar ? GetEntProp(client, Prop_Send, "m_survivorCharacter") : 0)
			: GetEntProp(client, Prop_Send, "m_zombieClass"));
		p = RplU8(p, weaponId);
		p = RplU16(p, RplClampU16(clip));
		p = RplU16(p, RplClampU16(reserve));
	}

	int entCount = 0;

	// Non-rostered clients: survivor bots, AI specials, the AI tank. Iterated
	// rather than tracked, because MaxClients is under twenty and because
	// OnEntityCreated does not usefully report a bot taking a slot.
	for (int i = 0; i < botCount && entCount < RPL_MAX_ENTITIES; i++)
	{
		int c = bots[i];
		int kind = RplBotKind(c);
		if (kind == 0) continue;
		GetClientAbsOrigin(c, pos);
		p = RplU16(p, c);
		p = RplU8(p, kind);
		p = RplU8(p, RplClientState(c, RplIsGhost(c)));
		p = RplI16(p, RoundToNearest(pos[0]));
		p = RplI16(p, RoundToNearest(pos[1]));
		p = RplI16(p, RoundToNearest(pos[2]));
		p = RplU16(p, RplClampU16(GetClientHealth(c)));
		entCount++;
	}

	// World entities, from the incrementally maintained set. Walked backwards
	// so erasing a stale ref does not skip the next element.
	if (sampleEntities)
	{
		for (int i = g_hRplEnts.Length - 1; i >= 0; i--)
		{
			int ref = g_hRplEnts.Get(i);
			int ent = EntRefToEntIndex(ref);
			if (ent == INVALID_ENT_REFERENCE || !IsValidEntity(ent))
			{
				// OnEntityDestroyed is the normal removal path; this catches
				// anything that slipped past it, e.g. across a map change.
				g_hRplEnts.Erase(i);
				continue;
			}
			if (entCount >= RPL_MAX_ENTITIES) break;
			char cls[64];
			GetEntityClassname(ent, cls, sizeof(cls));
			int kind = RplWorldKind(cls);
			if (kind == 0) continue;
			GetEntPropVector(ent, Prop_Send, "m_vecOrigin", pos);
			p = RplU16(p, ent);
			p = RplU8(p, kind);
			p = RplU8(p, RPL_S_ALIVE);
			p = RplI16(p, RoundToNearest(pos[0]));
			p = RplI16(p, RoundToNearest(pos[1]));
			p = RplI16(p, RoundToNearest(pos[2]));
			// A rock has no meaningful health. A witch's is what makes a crown
			// visible in the timeline, so it is worth the two bytes.
			p = RplU16(p, RplClampU16(kind == RPL_K_TANK_ROCK ? 0 : GetEntProp(ent, Prop_Data, "m_iHealth")));
			entCount++;
		}
	}

	// Patch the frame header now that the count is known.
	RplU32(0, tMs);
	RplU16(4, entCount);
	RplU16(6, g_bRplLos ? RplLosBits(slotClient) : 0);

	// One call for the whole frame. No FlushFile, ever: the page cache serves
	// a tailing reader on this box, and a 10Hz flush is the most direct way to
	// turn an estimated cost into a measured stall.
	if (!WriteFile(g_hReplay, g_iRplBuf, p, 1))
	{
		g_bRplSampling = false;
		LogError("pug: replay frame write failed at frame %d; recording disabled for this match", g_iReplayFrames);
		RplFail();
		return Plugin_Stop;
	}
	g_iReplayFrames++;
	g_iReplayBytes += p;
	LivePushAppend(g_iRplBuf, p);

	// The plugin's half of the disk protection. SourceMod exposes no
	// disk-free-space native, so the backend owns the real free-space floor
	// and this is a runaway bound: a full round is 10 to 15 MB, the default
	// cap is 64. Hitting it closes cleanly, keeping every frame so far.
	if (g_iReplayBytes >= g_cvReplayMaxMb.IntValue * 1024 * 1024)
	{
		g_bRplSampling = false;
		LogError("pug: replay hit the %d MB cap after %d frames; closing this round's file",
			g_cvReplayMaxMb.IntValue, g_iReplayFrames);
		RplClose();
		return Plugin_Stop;
	}
	g_bRplSampling = false;
	return Plugin_Continue;
}

// ---------- RCON command intake ----------

public Action Cmd_Match(int args)
{
	if (args < 3)
	{
		PrintToServer("PUGERR usage: sm_pug_match <matchid> <token> <campaign> [stopaftermap]");
		return Plugin_Handled;
	}
	char buf[65];
	GetCmdArg(1, buf, sizeof(buf));
	int matchId = StringToInt(buf);
	if (matchId <= 0)
	{
		PrintToServer("PUGERR bad matchid");
		return Plugin_Handled;
	}
	// A new match, so any kick still pending from the last one is void. This
	// and the two sites below are the ONLY places the kick is cancelled, and
	// a pending teardown is cancelled at the same three places.
	CancelEndKick();
	CancelTeardown();
	ResetMatchState();
	g_iMatchId = matchId;
	GetCmdArg(2, g_sToken, sizeof(g_sToken));
	GetCmdArg(3, g_sCampaign, sizeof(g_sCampaign));
	// Optional fourth argument: the map after which this match ends. The
	// backend sends it only when it knows the campaign's chapter list, so an
	// absent argument means "decide for yourself", which is what every match
	// did before this existed and what every self-started match still does.
	if (args >= 4) GetCmdArg(4, g_sStopAfterMap, sizeof(g_sStopAfterMap));
	if (g_sStopAfterMap[0] != '\0')
		LogMessage("[pug] match %d stops after %s", matchId, g_sStopAfterMap);
	g_State = MS_Pending;
	// Convention shared with the backend: pug team a starts as survivors on map 1.
	g_iPugSide[1] = TEAM_SURVIVOR;
	g_iPugSide[2] = TEAM_INFECTED;
	// 0.3.49: and the players sitting where the last game left them (a series
	// box keeps them across games) must not vote that away. Held as at a new
	// map; SeedNewMapSides holds again at the changelevel that normally
	// follows, and this covers a burst sent again with no changelevel.
	g_bSeedHold = true;
	g_fSeedHoldUntil = 0.0;
	for (int c = 1; c <= MaxClients; c++) g_iLockAttempts[c] = 0;
	g_fRosterQuietAt = GetEngineTime() + ROSTER_QUIET_SECS;
	PrintToServer("PUGOK match=%d", g_iMatchId);
	return Plugin_Handled;
}

public Action Cmd_Roster(int args)
{
	if (g_State == MS_None || args < 1)
	{
		PrintToServer("PUGERR no match configured");
		return Plugin_Handled;
	}
	if (g_iRosterCount >= MAX_ROSTER)
	{
		PrintToServer("PUGERR roster full");
		return Plugin_Handled;
	}
	char arg[48];
	GetCmdArg(1, arg, sizeof(arg));
	int sep = FindCharInString(arg, ':');
	if (sep <= 0 || sep >= strlen(arg) - 1)
	{
		PrintToServer("PUGERR bad roster arg: %s", arg);
		return Plugin_Handled;
	}
	arg[sep] = '\0';
	char teamChar = arg[sep + 1];
	int team = (teamChar == 'a') ? 1 : (teamChar == 'b') ? 2 : 0;
	if (team == 0)
	{
		PrintToServer("PUGERR bad team letter");
		return Plugin_Handled;
	}
	strcopy(g_sRosterId[g_iRosterCount], 32, arg);
	g_iRosterTeam[g_iRosterCount] = team;
	// Optional ":<joinedmap>" (site plan 5, resume): the map ordinal this
	// player was rostered on in the match before the restart.
	if (arg[sep + 2] == ':') g_iRosterJoinedMap[g_iRosterCount] = StringToInt(arg[sep + 3]);
	// Optional 4th field ":<tankslot>" after the joined map (pug-tankplan.inc).
	TankPlanParseRosterTail(g_iRosterCount, arg[sep + 2]);
	g_iRosterCount++;
	// 0.3.49: the unrostered sweep runs once the burst's roster lines stop
	// (each line pushes it back), never between two of them.
	g_fRosterQuietAt = GetEngineTime() + ROSTER_QUIET_SECS;
	CreateTimer(ROSTER_QUIET_SECS + 0.1, Timer_RosterCommitted, _, TIMER_FLAG_NO_MAPCHANGE);
	PrintToServer("PUGOK roster=%d", g_iRosterCount);
	return Plugin_Handled;
}

// ---------- unrostered clients stay in spectator (0.3.49) ----------
//
// In a site-started match nothing used to move a client who is not on the
// roster off a team: Timer_TeamLock walks rostered clients only, Book_Pass
// leaves site games alone, l4d2_spec_stays_spec is unloaded for matches, and
// the engine auto-assigns a connecting or changelevelled watcher to a side
// (l4dready's jointeam, !sur and !inf check no roster either). In match 1257
// (Draft Tourney #2) a caster and a staff member sat on survivors and blocked
// two rostered players; at go-live RosterLateJoiners would have rostered them.
// No SourceMod admin exemption: staff watch from spectator too.

/** The policy, in one place: every backend (site-started) match, PUG and
 *  tournament alike. Owner 2026-11-22: neither ever has a player join who is
 *  not on the roster (no subs in a PUG; a tournament sub comes in by !sub,
 *  which rosters him first). Self-started matches and booked scrims, which
 *  may take a sub, are not judged here: the callers check !g_bSelfStarted
 *  and Book_Pass places a scrim. */
bool UnrosteredSpecPolicy()
{
	return !g_bSelfStarted;
}

/** Whether `client` is a human with no roster slot sitting on a side of a
 *  site-started match that keeps watchers in spectator. A client whose id IS
 *  on the roster but who is not mapped to a slot yet (the burst came while
 *  they were in game; OnClientPostAdminCheck maps them at the changelevel)
 *  is never moved, nor one whose id cannot be read yet. */
bool UnrosteredMustSpectate(int client)
{
	if (client <= 0 || client > MaxClients || !IsClientInGame(client) || IsFakeClient(client) || IsClientSourceTV(client)) return false;
	if (g_iClientRoster[client] != -1) return false;
	if (g_State != MS_Pending && g_State != MS_Live) return false;
	if (g_bSelfStarted || !TeamLockActive() || !UnrosteredSpecPolicy()) return false;
	if (g_iRosterCount == 0 || GetEngineTime() < g_fRosterQuietAt) return false;
	int team = GetClientTeam(client);
	if (team != TEAM_SURVIVOR && team != TEAM_INFECTED) return false;
	char id[32];
	if (!GetClientAuthId(client, AuthId_SteamID64, id, sizeof(id))) return false;
	return RosterIndexOfId(id) == -1;
}

void MoveUnrosteredOff(int client)
{
	int team = GetClientTeam(client);
	ChangeClientTeam(client, TEAM_SPEC);
	LogMessage("[pug] unrostered %N moved off team %d", client, team);
	float now = GetEngineTime();
	if (g_fSpecNoticeAt[client] == 0.0 || now - g_fSpecNoticeAt[client] >= SPEC_NOTICE_SECS)
	{
		g_fSpecNoticeAt[client] = now;
		PrintToChat(client, "[PUG] This match is rostered: spectators stay in spectator.");
	}
}

/** Every unrostered client on a side, moved. The backstop for the hook. */
void SweepUnrostered()
{
	for (int c = 1; c <= MaxClients; c++)
		if (UnrosteredMustSpectate(c)) MoveUnrosteredOff(c);
}

public Action Timer_RosterCommitted(Handle timer)
{
	SweepUnrostered();
	return Plugin_Stop;
}

public void Event_PugPlayerTeam(Event event, const char[] name, bool dontBroadcast)
{
	if (event.GetBool("disconnect")) return;
	int team = event.GetInt("team");
	if (team != TEAM_SURVIVOR && team != TEAM_INFECTED) return;
	int client = GetClientOfUserId(event.GetInt("userid"));
	if (client <= 0 || IsFakeClient(client)) return;
	// The event fires before the team is set; judge it a little later, with
	// every condition read again. Not one frame later: l4dscores keeps a
	// placement wish per client (sm_swapto, map-change placement) and
	// re-applies it 0.1 s after every player_team until it sees the client on
	// that team. Moving the client off within a frame meant it never saw that,
	// so the two plugins swapped the client back and forth forever (measured
	// 2026-11-22, ~4 moves a second). At UNROSTERED_CHECK_SECS l4dscores has
	// seen the wish met and dropped it, and the move off sticks.
	CreateTimer(UNROSTERED_CHECK_SECS, Timer_UnrosteredCheck, GetClientUserId(client), TIMER_FLAG_NO_MAPCHANGE);
}

public Action Timer_UnrosteredCheck(Handle timer, int userid)
{
	int client = GetClientOfUserId(userid);
	if (UnrosteredMustSpectate(client)) MoveUnrosteredOff(client);
	return Plugin_Stop;
}

/** Plan T6: game 1's totals (pug-team order) for game 2 of a best of 2 that
 *  carries the score. Tournament boxes only; latches onto the match that
 *  sm_pug_match or sm_pug_resume just set up. */
public Action Cmd_Carry(int args)
{
	if (args < 3) { PrintToServer("PUGERR usage: sm_pug_carry <matchid> <a> <b>"); return Plugin_Handled; }
	if (!TourneyOn()) { PrintToServer("PUGERR not a tournament box"); return Plugin_Handled; }
	char buf[16];
	GetCmdArg(1, buf, sizeof(buf));
	int id = StringToInt(buf);
	GetCmdArg(2, buf, sizeof(buf));
	int a = StringToInt(buf);
	GetCmdArg(3, buf, sizeof(buf));
	int b = StringToInt(buf);
	// Only the match pushed just before (sm_pug_match or sm_pug_resume reset
	// the state; this latches onto it), so a stale line never reaches the next game.
	if (g_State != MS_Pending || id != g_iMatchId) { PrintToServer("PUGERR no pending match %d", id); return Plugin_Handled; }
	if (a < 0 || b < 0 || a > 100000 || b > 100000) { PrintToServer("PUGERR bad carry"); return Plugin_Handled; }
	g_iCarryA = a;
	g_iCarryB = b;
	PrintToServer("PUGOK carry a=%d b=%d", a, b);
	LogMessage("[pug] match %d carries game 1's score: a=%d b=%d", id, a, b);
	return Plugin_Handled;
}

bool HasCarry() { return g_iCarryA > 0 || g_iCarryB > 0; }

/** 0.3.49: game 2 (or later) of a total-score series. The site sends what the
 *  earlier games scored, already in THIS game's pug-team order (a is the team
 *  on pug side a of this game, which need not be game 1's a), plus the names
 *  in that order. Display only: the chat line at each first-half go-live and
 *  !series. Sent whether or not the ruleset carries the score, so it is never
 *  added to anything. Latches onto the pending match, as sm_pug_carry. */
public Action Cmd_Series(int args)
{
	if (args < 4) { PrintToServer("PUGERR usage: sm_pug_series <matchid> <game> <prev a> <prev b> [\"<name a>\" \"<name b>\"]"); return Plugin_Handled; }
	char buf[16];
	GetCmdArg(1, buf, sizeof(buf));
	int id = StringToInt(buf);
	GetCmdArg(2, buf, sizeof(buf));
	int game = StringToInt(buf);
	GetCmdArg(3, buf, sizeof(buf));
	int a = StringToInt(buf);
	GetCmdArg(4, buf, sizeof(buf));
	int b = StringToInt(buf);
	if (g_State != MS_Pending || id != g_iMatchId) { PrintToServer("PUGERR no pending match %d", id); return Plugin_Handled; }
	if (game < 2 || game > 9 || a < 0 || b < 0 || a > 100000 || b > 100000) { PrintToServer("PUGERR bad series"); return Plugin_Handled; }
	g_iSeriesGame = game;
	g_iSeriesPrevA = a;
	g_iSeriesPrevB = b;
	if (args >= 6)
	{
		GetCmdArg(5, g_sSeriesNameA, sizeof(g_sSeriesNameA));
		GetCmdArg(6, g_sSeriesNameB, sizeof(g_sSeriesNameB));
	}
	if (g_sSeriesNameA[0] == '\0') strcopy(g_sSeriesNameA, sizeof(g_sSeriesNameA), "Team A");
	if (g_sSeriesNameB[0] == '\0') strcopy(g_sSeriesNameB, sizeof(g_sSeriesNameB), "Team B");
	PrintToServer("PUGOK series game=%d a=%d b=%d", game, a, b);
	LogMessage("[pug] match %d is game %d of a series: earlier games a(%s)=%d b(%s)=%d", id, game, g_sSeriesNameA, a, g_sSeriesNameB, b);
	return Plugin_Handled;
}

/** This game's score so far in pug-team order: every filed map, plus the
 *  current map's credited halves until FinalizeMap files them. */
void SeriesRunning(int &a, int &b)
{
	TotalScores(a, b);
	if (!g_bCurMapFiled)
	{
		a += g_iHalfScoreA;
		b += g_iHalfScoreB;
	}
}

/** The series lines, to one client (0 = everyone). Two lines: the earlier
 *  games, then the total with this game so far and who leads by how much. */
void SeriesPrint(int client)
{
	if (g_iSeriesGame < 2) return;
	int ca, cb;
	SeriesRunning(ca, cb);
	int ta = g_iSeriesPrevA + ca, tb = g_iSeriesPrevB + cb;
	char prev[160], total[224];
	if (g_iSeriesGame == 2)
		Format(prev, sizeof(prev), "[Series] Game 1: %s %d, %s %d.", g_sSeriesNameA, g_iSeriesPrevA, g_sSeriesNameB, g_iSeriesPrevB);
	else
		Format(prev, sizeof(prev), "[Series] Games 1 to %d: %s %d, %s %d.", g_iSeriesGame - 1, g_sSeriesNameA, g_iSeriesPrevA, g_sSeriesNameB, g_iSeriesPrevB);
	if (ta == tb)
		Format(total, sizeof(total), "[Series] Total with game %d so far (%d to %d): %s %d, %s %d. Level.", g_iSeriesGame, ca, cb, g_sSeriesNameA, ta, g_sSeriesNameB, tb);
	else
		Format(total, sizeof(total), "[Series] Total with game %d so far (%d to %d): %s %d, %s %d. %s lead by %d.", g_iSeriesGame, ca, cb,
			g_sSeriesNameA, ta, g_sSeriesNameB, tb, ta > tb ? g_sSeriesNameA : g_sSeriesNameB, ta > tb ? ta - tb : tb - ta);
	if (client == 0)
	{
		PrintToChatAll("%s", prev);
		PrintToChatAll("%s", total);
	}
	else
	{
		PrintToChat(client, "%s", prev);
		PrintToChat(client, "%s", total);
	}
}

/** !series: the same two lines to whoever asked (server console too). */
public Action Cmd_SeriesSay(int client, int args)
{
	if (g_iSeriesGame < 2 || (g_State != MS_Pending && g_State != MS_Live && g_State != MS_Ended))
	{
		ReplyToCommand(client, "[Series] This is not a later game of a total-score series.");
		return Plugin_Handled;
	}
	if (client == 0)
	{
		int ca, cb;
		SeriesRunning(ca, cb);
		PrintToServer("[Series] game=%d prev a=%d b=%d this a=%d b=%d total a=%d b=%d", g_iSeriesGame, g_iSeriesPrevA, g_iSeriesPrevB, ca, cb, g_iSeriesPrevA + ca, g_iSeriesPrevB + cb);
		return Plugin_Handled;
	}
	SeriesPrint(client);
	return Plugin_Handled;
}

/** Crash recovery (site plan 5). The backend rebuilds a booking game that
 *  srcds lost: same match id and token, the finished maps with their scores,
 *  the roster, and the next event seq. The match is self-started (it was
 *  adopted by auto-track), so the booking's password and the team-lock rules
 *  stay exactly as they were. The map it was on is replayed from its start.
 *
 *  The <firstmap> argument only holds until the next map start: the match is
 *  Pending and self-started, so OnMapStart overwrites g_sCampaign with the
 *  map the site changelevels to (the replayed map, which may be map 3, not
 *  map 1), as it does for any self-started match waiting for its first
 *  go-live. The campaign check from then on compares against that map. */
public Action Cmd_Resume(int args)
{
	if (args < 5)
	{
		PrintToServer("PUGERR usage: sm_pug_resume <matchid> <token> <firstmap> <a|b> <nextseq> [\"<stop map>\"]");
		return Plugin_Handled;
	}
	char buf[65];
	GetCmdArg(1, buf, sizeof(buf));
	int matchId = StringToInt(buf);
	GetCmdArg(4, buf, sizeof(buf));
	int first = StrEqual(buf, "a") ? 1 : StrEqual(buf, "b") ? 2 : 0;
	if (matchId <= 0 || first == 0)
	{
		PrintToServer("PUGERR bad resume args");
		return Plugin_Handled;
	}
	CancelEndKick();
	CancelTeardown();
	ResetMatchState();
	g_iMatchId = matchId;
	GetCmdArg(2, g_sToken, sizeof(g_sToken));
	GetCmdArg(3, g_sCampaign, sizeof(g_sCampaign));
	GetCmdArg(5, buf, sizeof(buf));
	g_iEventSeq = StringToInt(buf) - 1;
	if (g_iEventSeq < 0) g_iEventSeq = 0;
	// 0.3.29: the game's stop map, as sm_pug_match takes it. Without it a
	// resumed tiebreak or short stage game ran on to the finale backstop.
	if (args >= 6) GetCmdArg(6, g_sStopAfterMap, sizeof(g_sStopAfterMap));
	if (g_sStopAfterMap[0] != '\0')
		LogMessage("[pug] resumed match %d stops after %s", matchId, g_sStopAfterMap);
	g_bSelfStarted = true;
	g_bResumed = true;
	g_iResumeFirst = first;
	g_State = MS_Pending;
	PrintToServer("PUGOK resume=%d", g_iMatchId);
	return Plugin_Handled;
}

public Action Cmd_ResumeMap(int args)
{
	if (!g_bResumed || g_State != MS_Pending || args < 3)
	{
		PrintToServer("PUGERR no resume in progress");
		return Plugin_Handled;
	}
	if (g_iMapCount >= MAX_MAPS)
	{
		PrintToServer("PUGERR too many maps");
		return Plugin_Handled;
	}
	char buf[64];
	GetCmdArg(1, g_sMapName[g_iMapCount], 64);
	GetCmdArg(2, buf, sizeof(buf));
	g_iMapScoreA[g_iMapCount] = StringToInt(buf);
	GetCmdArg(3, buf, sizeof(buf));
	g_iMapScoreB[g_iMapCount] = StringToInt(buf);
	g_iMapCount++;
	PrintToServer("PUGOK resume_map=%d", g_iMapCount);
	return Plugin_Handled;
}

public Action Cmd_ResumeCommit(int args)
{
	if (!g_bResumed || g_State != MS_Pending || g_iRosterCount == 0)
	{
		PrintToServer("PUGERR resume incomplete");
		return Plugin_Handled;
	}
	// Replay files of the replayed map keep its ordinal (pug_<token>_<n>_<half>.rpl).
	g_iRplMapSeq = g_iMapCount;
	LogMessage("[pug] match %d resumed after a server restart: %d maps finished, %d rostered, pug team %s survives first",
		g_iMatchId, g_iMapCount, g_iRosterCount, g_iResumeFirst == 1 ? "a" : "b");
	PrintToServer("PUGOK resumed maps=%d roster=%d", g_iMapCount, g_iRosterCount);
	return Plugin_Handled;
}

// ---------- in-game entry point ----------

/** !load_4v4p: start a match from inside the game.
 *
 *  The backend cannot do this for us. comp_loader's sm_match/sm_load bail on
 *  `client == 0` so they are unreachable from rcon, and a match started from
 *  the website needs eight people who have already signed up there. This is the
 *  path for "we are all here already, let's play a ranked one".
 *
 *  Teams come from where people are standing right now: survivors become pug
 *  team a, infected become pug team b, which matches the backend's convention
 *  that team a starts as survivors on map 1. */
/** Roster everyone on a side right now: survivors -> pug team a, infected -> b.
 *  Capped at MAX_ROSTER; extras are left unrostered and unscored rather than
 *  failing, because at go-live there is nobody to hand an error to. */
int SnapshotRoster()
{
	for (int i = 1; i <= MaxClients; i++)
	{
		if (!IsClientInGame(i) || IsFakeClient(i)) continue;
		int team = GetClientTeam(i);
		if (team != TEAM_SURVIVOR && team != TEAM_INFECTED) continue;
		if (g_iRosterCount >= MAX_ROSTER)
		{
			PugDebug("snapshot: roster full, leaving %N unrostered", i);
			continue;
		}
		char id[32];
		if (!GetClientAuthId(i, AuthId_SteamID64, id, sizeof(id)))
		{
			// No kick here: an unauthenticated client just goes unscored.
			PugDebug("snapshot: could not auth %N, leaving unrostered", i);
			continue;
		}
		int slot = g_iRosterCount++;
		strcopy(g_sRosterId[slot], 32, id);
		g_iRosterTeam[slot] = (team == TEAM_SURVIVOR) ? 1 : 2;
		g_iRosterJoinedMap[slot] = g_iMapCount;
		SanitizeName(i, g_sRosterName[slot], 64);
		g_iClientRoster[i] = slot;
	}
	g_iPugSide[1] = TEAM_SURVIVOR;
	g_iPugSide[2] = TEAM_INFECTED;
	return g_iRosterCount;
}

/** Roster anyone on a side who is not rostered yet, at a live match's go-live.
 *
 *  A late joiner or a sub goes on the pug team whose rostered players share
 *  their game team right now (majority), falling back to the orientation
 *  mapping when nobody rostered is on that side. mayhem played all four maps
 *  of match 18 (2026-09-14) unrostered: no stats, no rating, and every pin on
 *  him went out with target=0. The backend adds the player to the live match
 *  on the MATCH_ROSTER line; the dump carries joined_map so the rating step
 *  can skip someone who only played the tail of a match. */
int RosterLateJoiners()
{
	int added = 0;
	// 0.3.49: never in a backend match (UnrosteredSpecPolicy): a caster or a
	// staff member on a side at go-live is not a player, a PUG has no subs and
	// a tournament sub comes in by !sub. Self-started games keep it (a friend
	// night's or a scrim's sub, match 18).
	if (UnrosteredSpecPolicy()) return 0;
	bool panel = Book_PanelLock();
	for (int c = 1; c <= MaxClients; c++)
	{
		if (!IsClientInGame(c) || IsFakeClient(c) || g_iClientRoster[c] != -1) continue;
		int team = GetClientTeam(c);
		if (team != TEAM_SURVIVOR && team != TEAM_INFECTED) continue;
		if (g_iRosterCount >= MAX_ROSTER)
		{
			LogError("[pug] roster full (%d), %N stays unrostered", MAX_ROSTER, c);
			continue;
		}
		char id[32];
		if (!GetClientAuthId(c, AuthId_SteamID64, id, sizeof(id))) continue;

		int pug = 0;
		if (panel) pug = Book_LiveTeam(c, true);
		else
		{
			int onSide[3];
			for (int o = 1; o <= MaxClients; o++)
			{
				int s = g_iClientRoster[o];
				if (s == -1 || !IsClientInGame(o) || GetClientTeam(o) != team) continue;
				onSide[g_iRosterTeam[s]]++;
			}
			if (onSide[1] > onSide[2]) pug = 1;
			else if (onSide[2] > onSide[1]) pug = 2;
			else if (g_iPugSide[1] == team) pug = 1;
			else if (g_iPugSide[2] == team) pug = 2;
		}
		if (pug == 0) continue;

		int slot = g_iRosterCount++;
		strcopy(g_sRosterId[slot], 32, id);
		g_iRosterTeam[slot] = pug;
		g_iRosterJoinedMap[slot] = g_iMapCount;
		SanitizeName(c, g_sRosterName[slot], 64);
		g_iClientRoster[c] = slot;
		EmitPug("MATCH_ROSTER steamid=%s team=%s joined_map=%d name=%s",
			id, pug == 1 ? "a" : "b", g_iMapCount, g_sRosterName[slot]);
		PrintToChatAll("[PUG] %N joined team %s for the rest of the match.", c, pug == 1 ? "A" : "B");
		PugDebug("late roster: %N -> pug %d at map %d (slot %d)", c, pug, g_iMapCount, slot);
		added++;
	}
	return added;
}

/** The MATCH_CREATE / MATCH_ROSTER xN / MATCH_CREATE_END burst the backend
 *  adopts a self-started match from. */
void EmitRosterBurst()
{
	EmitPug("MATCH_CREATE map=%s players=%d", g_sCurrentMap, g_iRosterCount);
	for (int i = 0; i < g_iRosterCount; i++)
	{
		// name= is deliberately LAST on the line: in-game names contain spaces,
		// so the backend parser takes the entire remainder as the name.
		EmitPug("MATCH_ROSTER steamid=%s team=%s joined_map=%d name=%s",
			g_sRosterId[i], g_iRosterTeam[i] == 1 ? "a" : "b", g_iRosterJoinedMap[i], g_sRosterName[i]);
	}
	EmitPug("MATCH_CREATE_END players=%d", g_iRosterCount);
}

public Action Cmd_LoadPug(int client, int args)
{
	if (g_State != MS_None)
	{
		ReplyToCommand(client, "[PUG] A match is already configured (state %s). Run sm_pug_abort first.",
			StateName(g_State));
		return Plugin_Handled;
	}

	// Count before touching any state, so an over-full server fails cleanly
	// rather than half-rostering and then bailing.
	int onTeams = 0, spectating = 0;
	for (int i = 1; i <= MaxClients; i++)
	{
		if (!IsClientInGame(i) || IsFakeClient(i)) continue;
		int team = GetClientTeam(i);
		if (team == TEAM_SURVIVOR || team == TEAM_INFECTED) onTeams++;
		else spectating++;
	}
	if (onTeams == 0)
	{
		ReplyToCommand(client, "[PUG] Nobody is on a team. Join survivors or infected first.");
		return Plugin_Handled;
	}
	if (onTeams > MAX_ROSTER)
	{
		ReplyToCommand(client, "[PUG] %d players on teams, max is %d. Move the extras to spectator.",
			onTeams, MAX_ROSTER);
		return Plugin_Handled;
	}

	CancelEndKick();                 // new match: a kick left over from the last one is void
	CancelTeardown();                // likewise a teardown still counting down
	ResetMatchState();
	g_bSelfStarted = true;
	g_iMatchId = 0;                  // the backend owns match ids; assigned later via sm_pug_setid
	GenerateToken(g_sToken, sizeof(g_sToken));
	GetCurrentMap(g_sCurrentMap, sizeof(g_sCurrentMap));
	// The backend derives the campaign from the map name; the plugin has no
	// campaign table and does not need one.
	strcopy(g_sCampaign, sizeof(g_sCampaign), g_sCurrentMap);

	g_State = MS_Pending;
	if (g_cvRosterAtLive.BoolValue)
	{
		// Deferred roster: nothing is recorded yet, so a !mix between now and
		// the first go-live still lands in the roster. OnRoundIsLive takes the
		// snapshot and emits the burst; the backend adopts the match then.
		PugDebug("self-started match token=%s, roster deferred to first go-live", g_sToken);
	}
	else
	{
		SnapshotRoster();
		// Announce before the exec: the config ends in sm_restartmap, so clients are
		// about to cycle. The backend needs the roster in hand before that happens.
		EmitRosterBurst();
	}
	StartMatchDemo();

	char cfg[64];
	g_cvPugConfig.GetString(cfg, sizeof(cfg));
	PugDebug("self-started match token=%s roster=%d cfg=%s", g_sToken, g_iRosterCount, cfg);
	ServerCommand("exec %s", cfg);

	if (g_cvRosterAtLive.BoolValue)
		PrintToChatAll("[PUG] Match created. Teams are recorded when the first round goes live. Ready up.");
	else
		PrintToChatAll("[PUG] Match starting: %d players. Ready up.", g_iRosterCount);
	if (spectating > 0)
	{
		ReplyToCommand(client, "[PUG] %d spectator(s) were not rostered and will not be scored.", spectating);
	}
	return Plugin_Handled;
}

/** !endpug: finish the match here, without loading the finale.
 *
 *  The normal trigger is OnMapStart seeing the finale map load, because a
 *  match is defined as a campaign minus its finale. But in practice nobody
 *  plays the finale: people finish the last normal map and change level, and
 *  that path fires nothing at all, leaving the match live until the backend
 *  reaps it as orphaned ten minutes later with no result recorded.
 *
 *  Mirrors the finale branch exactly, including the pending-finalize failsafe,
 *  so a match ended this way is indistinguishable from one that ran into the
 *  finale. */
public Action Cmd_EndPug(int client, int args)
{
	if (g_State != MS_Live)
	{
		ReplyToCommand(client, "[PUG] No live match to end (state %s).", StateName(g_State));
		return Plugin_Handled;
	}

	EndMatchNow("!endpug");
	return Plugin_Handled;
}

/** Freeze the live match and report it. The backend follows with sm_pug_dump
 *  (authoritative) and sm_pug_abort. One helper for the three triggers: the
 *  finale loading, !endpug, and auto-track seeing a different campaign load. */
void EndMatchNow(const char[] why)
{
	// A 2nd-half round_end may have set this and the delayed score read may
	// still be in flight. Finalize first so the map being played cannot vanish
	// from the totals.
	if (g_bPendingFinalize) FinalizeMap();
	g_State = MS_Ended;
	StopMatchDemo();
	int a, b;
	TotalScores(a, b);
	char winner[8];
	WinnerOf(a, b, winner, sizeof(winner));
	Gg_ForfeitWinner(winner, sizeof(winner));
	char ff[48];
	Gg_ForfeitTail(ff, sizeof(ff));
	char ab[48];
	LeaveAbandonTail(ab, sizeof(ab));
	char sm[24];
	RealScore_EndTail(sm, sizeof(sm));
	EmitPug("MATCH_END a=%d b=%d winner=%s%s%s%s", a, b, winner, ff, ab, sm);
	PugDebug("ended (%s): a=%d b=%d winner=%s", why, a, b, winner);

	char teamName[96], quitter[MAX_NAME_LENGTH];
	if (StrEqual(winner, "draw")) strcopy(teamName, sizeof(teamName), "Draw");
	else if (LeaveEndedAsDecided(quitter, sizeof(quitter)))
		Format(teamName, sizeof(teamName), "Team %s wins (decided, %s abandoned)", winner[0] == 'a' ? "A" : "B", quitter);
	else if (Gg_ForfeitTeam() != 0) Format(teamName, sizeof(teamName), "Team %s wins by forfeit", winner[0] == 'a' ? "A" : "B");
	else Format(teamName, sizeof(teamName), "Team %s wins", winner[0] == 'a' ? "A" : "B");

	// Held in a global because the timer fires after this frame and cannot be
	// handed a string. One match ends at a time, so a single buffer is enough.
	Format(g_sEndResult, sizeof(g_sEndResult), "%s: %s %d to %d",
		g_sCampaign, teamName, a, b);

	// Announced on BOTH paths: every match says who won, whether the website
	// started it or the players did.
	PrintToChatAll("[PUG] Match ended. %s. Reporting to the site.", g_sEndResult);

	// The kick is for backend-driven matches ONLY, and this gate is load
	// bearing: do not remove it as redundant.
	//
	// A self-started (!load_4v4p) or auto-tracked match is a friend-group night
	// on the box, and one of its ordinary match boundaries is !cm to the next
	// campaign. OnMapStart sees the new campaign and ends the match right here,
	// so an armed kick would dump the whole server to the main menu mid-night,
	// every campaign change. The auto-track cancel in OnRoundIsLive cannot save
	// them: it runs only once ready-up completes, and an eight-person L4D1
	// ready-up is normally slower than this kick's T+8 to T+40 second passes.
	//
	// What the owner asked for was a WEBSITE match ending with a result so
	// those eight go back and requeue. Nobody asked an in-game night to be
	// ejected from its own server.
	if (g_bSelfStarted) return;

	// A tournament series plays its next game on this box with the same
	// people (the site pushes sm_pug_end_kick 0 there), so nobody is kicked;
	// the site closes the box itself once the series is over.
	if (!g_cvEndKick.BoolValue) return;

	// Everyone, spectators included, so the box is empty and ready for the next
	// queue pop. Delayed so the score can be read in game first rather than
	// only in the menu dialog. Safe for reporting: WriteDump reads roster slots,
	// not clients, so the backend still gets a complete dump from an empty
	// server, and it survives the sm_pug_abort that follows a successful report.
	ArmEndKick(g_sEndResult);
}

/** (Re)arm the end-of-match kick with the message players will see. */
void ArmEndKick(const char[] reason)
{
	// EndMatchNow can run twice in a night (campaign changed, then a finale),
	// so clear any timer still pending before making a second one.
	CancelEndKick();
	strcopy(g_sEndKickReason, sizeof(g_sEndKickReason), reason);
	g_iEndKickTries = 0;
	g_hEndKick = CreateTimer(END_KICK_DELAY, Timer_EndKick, _, TIMER_REPEAT);
}

/** Drop a pending kick on the floor. Called ONLY where a genuinely new match
 *  begins, so a stale result can never kick players out of a fresh one. Never
 *  from ResetMatchState: the backend's routine sm_pug_abort goes through that,
 *  and cancelling there is what stopped the kick from ever firing. */
void CancelEndKick()
{
	if (g_hEndKick != null)
	{
		KillTimer(g_hEndKick);
		g_hEndKick = null;
	}
	g_sEndKickReason[0] = '\0';
	g_iEndKickTries = 0;
	EndNote_Clear();
}

/** A bare map name: letters, digits, underscore. Anything else is refused. */
bool MapNameOk(const char[] map)
{
	if (map[0] == '\0') return false;
	for (int i = 0; map[i] != '\0'; i++)
	{
		if (!IsCharAlpha(map[i]) && !IsCharNumeric(map[i]) && map[i] != '_') return false;
	}
	return true;
}

/** Start emptying the box. Runs BEFORE ResetMatchState.
 *
 *  Why not just unpause and kick right here: Rotoblin's unpause is a 3 second
 *  countdown after both teams ready, and its Unpause() needs an in-game client
 *  to issue the engine command. Kick first and the countdown lands on an empty
 *  server, Rotoblin clears its own flags, and the engine stays paused with no
 *  command left that can fix it. So: ask for the unpause, wait for it, then
 *  kick, then change the map from a later tick once the kicks have landed. */
void BeginTeardown(const char[] map)
{
	CancelEndKick();
	CancelTeardown();
	strcopy(g_sTeardownMap, sizeof(g_sTeardownMap), map);
	strcopy(g_sTeardownToken, sizeof(g_sTeardownToken), g_sToken);
	if (LeaveHasAbandoner())
	{
		Format(g_sTeardownReason, sizeof(g_sTeardownReason),
			"Match #%d cancelled: a player did not reconnect in time.", g_iMatchId);
	}
	else
	{
		Format(g_sTeardownReason, sizeof(g_sTeardownReason), "Match #%d cancelled.", g_iMatchId);
	}
	PrintToChatAll("\x04[PUG]\x01 %s Everyone will be removed from the server shortly.", g_sTeardownReason);
	// Unconditionally, not behind g_bLeavePaused: the leave module's idea of
	// whether it paused can be wrong, and LeaveUnpauseNow checks the real
	// state itself. Through Rotoblin, never a raw setpause: Rotoblin's command
	// listener blocks that, and a fake client issuing pause crashes srcds.
	LeaveUnpauseNow();
	g_iTeardownTicks = 0;
	g_bTeardownKicked = false;
	g_hTeardown = CreateTimer(TEARDOWN_TICK, Timer_Teardown, _, TIMER_REPEAT | TIMER_FLAG_NO_MAPCHANGE);
}

void CancelTeardown()
{
	if (g_hTeardown != null)
	{
		KillTimer(g_hTeardown);
		g_hTeardown = null;
	}
	ClearTeardownState();
}

/** Everything except the timer handle. Called from inside the timer, which must not KillTimer itself. */
void ClearTeardownState()
{
	g_sTeardownMap[0] = '\0';
	g_sTeardownReason[0] = '\0';
	g_sTeardownToken[0] = '\0';
	g_iTeardownTicks = 0;
	g_bTeardownKicked = false;
}

public Action Timer_Teardown(Handle timer)
{
	g_iTeardownTicks++;

	if (!g_bTeardownKicked)
	{
		bool paused = LeaveRotoblinPaused();
		if (paused && g_iTeardownTicks < TEARDOWN_UNPAUSE_TICKS) return Plugin_Continue;
		if (paused)
		{
			// Not EmitPug: the match state is already reset, so it would be
			// dropped. The token was saved for exactly this line.
			PugLog("PUG %s PROBLEM code=unpause_timeout", g_sTeardownToken);
			LogMessage("pug-match: teardown gave up waiting for an unpause after %d ticks", g_iTeardownTicks);
		}
		KickHumans(g_sTeardownReason);
		g_bTeardownKicked = true;
		g_iTeardownTicks = 0;
		return Plugin_Continue;
	}

	int present = CountHumans();
	if (present > 0 && g_iTeardownTicks < TEARDOWN_KICK_TICKS)
	{
		KickHumans(g_sTeardownReason);
		return Plugin_Continue;
	}

	// Copy the map before clearing, then null the handle and clear the rest of
	// the state BEFORE calling ForceChangeLevel, not after: OnMapEnd's own
	// CancelTeardown() runs g_hTeardown != null before it will KillTimer, and
	// if this changelevel triggers OnMapEnd synchronously (still inside this
	// very timer callback), a handle nulled only after the call would have
	// CancelTeardown try to KillTimer the timer currently executing. Nulling
	// first makes "a teardown ending in its own ForceChangeLevel has already
	// nulled the handle before the map ends" (see OnMapEnd) true always,
	// rather than only when the changelevel happens to be asynchronous.
	char map[64];
	strcopy(map, sizeof(map), g_sTeardownMap);
	g_hTeardown = null;
	ClearTeardownState();

	if (map[0] != '\0')
	{
		LogMessage("pug-match: teardown complete (%d still connected), changing to %s", present, map);
		ForceChangeLevel(map, "PUG match cancelled");
	}
	else
	{
		LogMessage("pug-match: teardown complete (%d still connected), no reset map given", present);
	}
	return Plugin_Stop;
}

/** A real person the end-of-match kick should clear off the box.
 *
 *  Bots are not people, and the SourceTV relay must survive: it is a permanent
 *  fixture on the Dallas box and it is what writes the match demos, so kicking
 *  it would cost every LATER match its demo, not just this one. SourceMod
 *  reports HLTV as a fake client, but the explicit check says why out loud and
 *  costs nothing. This never mattered before, because the kick almost never
 *  fired. */
bool IsEndKickTarget(int client)
{
	return !IsFakeClient(client) && !IsClientSourceTV(client);
}

/** Kick every human who has finished loading. Bots and the SourceTV relay stay.
 *  Format string never the buffer itself. */
void KickHumans(const char[] reason)
{
	for (int c = 1; c <= MaxClients; c++)
	{
		if (IsClientInGame(c) && IsEndKickTarget(c)) KickClient(c, "%s", reason);
	}
}

/** Humans still connected, loading or not. */
int CountHumans()
{
	int n = 0;
	for (int c = 1; c <= MaxClients; c++)
	{
		if (IsClientConnected(c) && IsEndKickTarget(c)) n++;
	}
	return n;
}

public Action Timer_EndKick(Handle timer)
{
	if (g_sEndKickReason[0] == '\0')
	{
		g_hEndKick = null;
		return Plugin_Stop;
	}
	g_iEndKickTries++;

	// Counted BEFORE anyone is kicked: KickClient does not necessarily drop the
	// client within this frame, so a post-kick count would read stale. A pass
	// that finds nobody left is the normal way this stops.
	int present = CountHumans();
	if (present == 0 || g_iEndKickTries > END_KICK_TRIES)
	{
		g_hEndKick = null;
		g_sEndKickReason[0] = '\0';
		EndNote_Clear();
		return Plugin_Stop;
	}

	// IsClientInGame, not merely connected: on the finale path this timer's
	// first pass lands in the middle of the map load that triggered it, and
	// kicking a client who has not finished loading is not safe. They are
	// caught by a later pass instead, which is the whole reason this timer
	// repeats.
	// Each player's own note (pug-endnote.inc) rides after the shared result.
	EndNote_KickHumans(g_sEndKickReason);
	return Plugin_Continue;
}

/** Two maps belong to the same campaign when one mission file lists both in
 *  its versus chapters. That is the game's own definition: a changelevel
 *  inside a mission is the campaign going on, a map from another mission is
 *  a new campaign. Read through the game filesystem like Gg_LoadMission, so
 *  loose mission files and VPK ones count alike, and a mission chain (our
 *  garage.txt, Passifice's thepassing.txt) is one campaign because its file
 *  lists every map it chains.
 *
 *  The name rule below is the fallback for maps no mission file lists (the
 *  read failing, or a map loaded by name outside any campaign). Until
 *  2026-10-28 it was the only rule, and it ended a self-started match the
 *  moment map 2 loaded on any campaign whose names it could not pair:
 *    one4nine        l4d_149_1 .. l4d_149_5   (no letters before the digits)
 *    Dead Before Dawn l4d_dbd_citylights, l4d_dbd_anna_is_gone (no digits)
 *    Passifice       c6m2_bedlam -> l4d_river01_docks (two name schemes)
 *    mirror Crash Center mc1m3_mall -> l4d_mgarage01_alleys
 *  Matches 757, 758, 800 and 873 (one4nine) all died this way after map 1.
 *  Every stock, L4D2 and mirror campaign installed on 2026-10-28 was swept
 *  with the fallback rule; those four were the only failures.
 *
 *  The fallback: same prefix before the first digit, l4d_vs_farm01_hilltop
 *  and l4d_vs_farm04_barn are both "l4d_vs_farm".
 *
 *  The leading "l4d_" is skipped first. Its '4' is a digit that sits before
 *  the campaign word, and until 2026-09-13 the first-digit rule stopped there
 *  and called every stock map one campaign: auto-track never ended a match on
 *  !cm, and Dead Air was recorded as maps 3 to 6 of a No Mercy match.
 *
 *  L4D2 maps (the dlc4 campaigns) are named c<N>m<M>_<name>: the first digit
 *  sits right after the 'c', so the rule above called every L4D2 map one
 *  campaign and "campaign changed" never fired between them. When both names
 *  start c<digits>m<digit>, they are one campaign only if the c<digits>
 *  parts are equal. Every other name keeps the prefix rule.
 *
 *  Checked by hand (no SourcePawn test harness):
 *    c1m4_hotel vs c1m1_hotel                                 same
 *    c1m4_hotel vs c2m1_highway                               different
 *    c10m1_caves vs c1m1_hotel                                different
 *    l4d_vs_hospital03_sewers vs l4d_vs_hospital04_interior   same
 *    l4d_vs_hospital05_rooftop vs l4d_vs_smalltown01_caves    different */
bool SameCampaign(const char[] mapA, const char[] mapB)
{
	if (StrEqual(mapA, mapB, false)) return true;
	// Crash Center stays a name rule as well: the chain lives in our own
	// garage.txt inside the Dead Center VPK, and a box without that VPK would
	// otherwise read Hotel and Alleys as two campaigns again (match 698).
	if (IsCrashCenterMap(mapA) && IsCrashCenterMap(mapB)) return true;
	int byMission = Gg_MissionHoldsBoth(mapA, mapB);
	if (byMission >= 0) return byMission == 1;
	return SameCampaignByName(mapA, mapB);
}

/** Server console: what SameCampaign says about two maps and which rule
 *  decided it. For checking a new custom campaign before a night, since a
 *  wrong answer here ends a self-started match after one map. */
public Action Cmd_CampaignCheck(int args)
{
	if (args < 2)
	{
		PrintToServer("usage: sm_pug_campaigncheck <mapA> <mapB>");
		return Plugin_Handled;
	}
	char a[64], b[64];
	GetCmdArg(1, a, sizeof(a));
	GetCmdArg(2, b, sizeof(b));
	int byMission = Gg_MissionHoldsBoth(a, b);
	bool byName = SameCampaignByName(a, b);
	PrintToServer("CAMPAIGNCHECK %s %s same=%d mission=%s name=%d",
		a, b, SameCampaign(a, b) ? 1 : 0,
		byMission == 1 ? "same" : (byMission == 0 ? "different" : "unknown"), byName ? 1 : 0);
	return Plugin_Handled;
}

/** The pre-2026-10-28 rule, now the fallback for maps no mission file lists.
 *  See the comment above SameCampaign. */
bool SameCampaignByName(const char[] mapA, const char[] mapB)
{
	// Crash Center: our garage.txt chains Dead Center's c1m maps into Crash
	// Course's l4d_garage01_alleys, so the game plays them as one mission.
	// Without this a self-started match on Hotel read Alleys as a new campaign
	// and ended after Mall (match 698, 2026-10-16).
	if (IsCrashCenterMap(mapA) && IsCrashCenterMap(mapB)) return true;
	int a =(StrContains(mapA, "l4d_", false) == 0) ? 4 : 0;
	int b = (StrContains(mapB, "l4d_", false) == 0) ? 4 : 0;
	int ca = L4D2CampaignLen(mapA, a);
	int cb = L4D2CampaignLen(mapB, b);
	if (ca > 0 && cb > 0)
	{
		if (ca != cb) return false;
		for (int k = 0; k < ca; k++)
		{
			if (mapA[a + k] != mapB[b + k]) return false;
		}
		return true;
	}
	int i = 0;
	while (mapA[a + i] != '\0' && mapB[b + i] != '\0')
	{
		bool digitA = (mapA[a + i] >= '0' && mapA[a + i] <= '9');
		bool digitB = (mapB[b + i] >= '0' && mapB[b + i] <= '9');
		if (digitA || digitB) return digitA && digitB && i > 0;
		if (mapA[a + i] != mapB[b + i]) return false;
		i++;
	}
	return mapA[a + i] == mapB[b + i];
}

/** A map of the Crash Center chain: Dead Center's c1m<N> maps or Crash
 *  Course's l4d_garage01 (Alleys). c10m and up are other campaigns. */
bool IsCrashCenterMap(const char[] map)
{
	if (StrContains(map, "l4d_garage01", false) == 0) return true;
	return L4D2CampaignLen(map, 0) == 2 && map[1] == '1';
}

/** Length of the c<digits> part when map[start] begins an L4D2 name
 *  c<digits>m<digit> (c1m4_hotel gives 2, c10m1_caves gives 3), else 0. */
int L4D2CampaignLen(const char[] map, int start)
{
	if (map[start] != 'c') return 0;
	int i = start + 1;
	while (map[i] >= '0' && map[i] <= '9') i++;
	if (i == start + 1 || map[i] != 'm') return 0;
	if (map[i + 1] < '0' || map[i + 1] > '9') return 0;
	return i - start;
}

/** Humans on survivor or infected right now. Bots and spectators do not count. */
int HumansOnTeams()
{
	int n = 0;
	for (int i = 1; i <= MaxClients; i++)
	{
		if (!IsClientInGame(i) || IsFakeClient(i)) continue;
		int team = GetClientTeam(i);
		if (team == TEAM_SURVIVOR || team == TEAM_INFECTED) n++;
	}
	return n;
}

/** A result the backend never collected, about to be discarded so the next
 *  campaign can be tracked. Logged in dump form so it can be fed to
 *  scripts/recover-match.ts by hand. */
void LogUncollectedResult()
{
	LogError("[PUG] auto-track: match %d (token %s) result was never collected; dump follows", g_iMatchId, g_sToken);
	LogError("DUMP match=%d skilldetect=%d", g_iMatchId, g_bSkillDetect ? 1 : 0);
	for (int i = 0; i < g_iMapCount; i++)
		LogError("MAP map=%s a=%d b=%d", g_sMapName[i], g_iMapScoreA[i], g_iMapScoreB[i]);
	for (int i = 0; i < g_iRosterCount; i++)
		LogError("STAT steamid=%s team=%s joined_map=%d sidmg=%d sikill=%d ck=%d ff=%d rev=%d",
			g_sRosterId[i], g_iRosterTeam[i] == 1 ? "a" : "b", g_iRosterJoinedMap[i],
			g_iStatSiDmg[i], g_iStatSiKill[i], g_iStatCk[i], g_iStatFf[i], g_iStatRev[i]);
	int a, b;
	TotalScores(a, b);
	char winner[8];
	WinnerOf(a, b, winner, sizeof(winner));
	LogError("END winner=%s a=%d b=%d", winner, a, b);
}

/** Backend hands back the match id it allocated for a self-started match.
 *  Keyed by token, because the id is precisely what the plugin does not know
 *  yet and so cannot be asked for. */
public Action Cmd_SetId(int args)
{
	if (args < 2)
	{
		PrintToServer("PUGERR usage: sm_pug_setid <token> <matchid>");
		return Plugin_Handled;
	}
	char tok[65];
	GetCmdArg(1, tok, sizeof(tok));
	if (g_State == MS_None || !StrEqual(tok, g_sToken))
	{
		PrintToServer("PUGERR bad token");
		return Plugin_Handled;
	}
	char buf[32];
	GetCmdArg(2, buf, sizeof(buf));
	int id = StringToInt(buf);
	if (id <= 0)
	{
		PrintToServer("PUGERR bad matchid");
		return Plugin_Handled;
	}
	g_iMatchId = id;
	PrintToServer("PUGOK match=%d", g_iMatchId);
	return Plugin_Handled;
}

/** 32 lowercase hex chars. The length is NOT arbitrary: the backend's parser
 *  pins tokens to /^[0-9a-f]{32}$/ (src/logParse.ts), so a shorter token would
 *  make every line we emit silently unparseable. Unguessability is secondary
 *  here, since the backend also pins the source address. */
void GenerateToken(char[] out, int maxlen)
{
	char hex[17] = "0123456789abcdef";
	int n = 32;
	if (n > maxlen - 1) n = maxlen - 1;
	for (int i = 0; i < n; i++) out[i] = hex[GetRandomInt(0, 15)];
	out[n] = '\0';
}

/** In-game name, with anything that would corrupt a log line removed. Names are
 *  emitted last on their line so spaces are safe, but control characters are
 *  not, and an over-long name would push the line past the LogToGame buffer.
 *
 *  '=' and '"' become '_'. The backend stops reading fields at name=, so a
 *  name like "x steamid=7656... team=b" no longer forges anything there, but
 *  it should not be able to LOOK like fields to the next reader either. */
void SanitizeName(int client, char[] out, int maxlen)
{
	char raw[128];
	if (!GetClientName(client, raw, sizeof(raw)))
	{
		strcopy(out, maxlen, "unknown");
		return;
	}
	int w = 0;
	for (int i = 0; raw[i] != '\0' && w < maxlen - 1; i++)
	{
		if (raw[i] == '=' || raw[i] == '"') out[w++] = '_';
		else if (raw[i] >= 32 && raw[i] != 127) out[w++] = raw[i];
	}
	out[w] = '\0';
	if (w == 0) strcopy(out, maxlen, "unknown");
}

/** Record this map of the match to a demo named after the match.
 *
 *  tv_autorecord almost certainly already has a file open for this map, and a
 *  second tv_record would simply be refused, so stop first. tv_stoprecord is
 *  harmless when nothing is recording. The resulting pug_* name is what links
 *  the demo to its match, rather than guessing from timestamps, and is also
 *  what the prune cron keys on to retain match demos longer than autorecords.
 *
 *  The tv_record waits DEMO_START_DELAY seconds. A SourceTV demo started at map
 *  start (OnMapStart, or tv_autorecord's own file) writes its signon before the
 *  level's string tables have their user data: every entry, the gamerules class
 *  name included, goes out empty. A stock client that plays such a demo before
 *  loading any map crashes in OnGameRulesCreationStringChanged (NULL class
 *  name), which is why "load a versus map first" was needed. Proven 2026-10-18
 *  on a local SourceTV server: OnMapStart demo empty and crashing, the same demo
 *  started 2 s later complete and playable (docs in l4d-source,
 *  docs/annotated/client-viewmodel/README.md). The round clock is unaffected:
 *  the demo tick is read at go-live, long after this. */
#define DEMO_START_DELAY 2.0
int g_iDemoStartSerial;                  // bumps to cancel a pending deferred tv_record

void StartMatchDemo()
{
	if (!g_cvRecordDemos.BoolValue || g_State == MS_None) return;
	g_iDemoStartSerial++;
	// NO_MAPCHANGE: a level change before it fires drops it, and the next
	// map's OnMapStart asks again.
	CreateTimer(DEMO_START_DELAY, Timer_StartMatchDemo, g_iDemoStartSerial, TIMER_FLAG_NO_MAPCHANGE);
}

public Action Timer_StartMatchDemo(Handle timer, int serial)
{
	if (serial != g_iDemoStartSerial) return Plugin_Stop;  // superseded or cancelled
	if (!g_cvRecordDemos.BoolValue || g_State == MS_None) return Plugin_Stop;
	ServerCommand("tv_stoprecord");
	ServerCommand("tv_record pug_%s_%d_%s", g_sToken, g_iMapCount, g_sCurrentMap);
	g_bMatchDemoOpen = true;
	// For DemoTickNow's fallback: a SourceTV demo counts ticks from the moment
	// recording starts. The command itself runs on the next frame, which is at
	// most a tick or two out: close enough for demo_gototick, where 100 ticks
	// is a second. The extension's own count, when there, has no such error.
	ConVar delay = FindConVar("tv_delay");
	g_iDemoDelayTicks = delay != null ? RoundToNearest(delay.FloatValue / GetTickInterval()) : 0;
	g_fDemoEngineAt = GetEngineTime();
	PugDebug("demo: pug_%s_%d_%s", g_sToken, g_iMapCount, g_sCurrentMap);
	return Plugin_Stop;
}

/** Close the match demo we opened, and only that: tv_autorecord's own file
 *  for a map we did not record is left alone. */
void StopMatchDemo()
{
	g_iDemoStartSerial++;  // a tv_record still waiting must not start after this
	if (!g_bMatchDemoOpen) return;
	g_bMatchDemoOpen = false;
	ServerCommand("tv_stoprecord");
}

public Action Cmd_Abort(int args)
{
	if (!TokenArgOk(args)) return Plugin_Handled;
	// A teardown unpauses through LeaveUnpauseNow (BeginTeardown), which the
	// staff freeze would otherwise refuse.
	Tourney_Lift("site", "reset", "");
	bool teardown = false;
	char map[64];
	if (args >= 2)
	{
		char mode[16];
		GetCmdArg(2, mode, sizeof(mode));
		teardown = StrEqual(mode, "teardown");
		if (teardown && args >= 3)
		{
			GetCmdArg(3, map, sizeof(map));
			// Refused rather than trusted: this ends up in ForceChangeLevel.
			if (!MapNameOk(map)) map[0] = '\0';
		}
	}
	StopMatchDemo();
	// Before ResetMatchState, which blanks the match id, the token and the
	// abandoner the announcement and the PROBLEM line need.
	if (teardown) BeginTeardown(map);
	ResetMatchState();
	PrintToServer(teardown ? "PUGOK aborted teardown" : "PUGOK aborted");
	return Plugin_Handled;
}

/** sm_pug_dump <token> [nonce].
 *
 *  The nonce is the backend's, fresh for every pull, and comes back on the DUMP
 *  and the END line next to the match state. An rcon response carries whatever
 *  else reached the console while the command ran, so without it the backend
 *  cannot tell this answer from an older dump or from somebody else's text; and
 *  without the state it cannot tell a finished match from one that is merely
 *  being asked about, since WriteDump answers in any state.
 *
 *  Optional, and TokenArgOk reads argument 1 only, so a backend that sends no
 *  nonce gets the same block as ever, plus state=. Held to hex so that nothing
 *  a caller types is ever printed back unexamined. */
public Action Cmd_Dump(int args)
{
	if (!TokenArgOk(args)) return Plugin_Handled;
	char nonce[33];
	nonce[0] = '\0';
	if (args >= 2)
	{
		GetCmdArg(2, nonce, sizeof(nonce));
		if (!NonceOk(nonce))
		{
			PrintToServer("PUGERR bad nonce");
			return Plugin_Handled;
		}
	}
	WriteDump(nonce);
	return Plugin_Handled;
}

/** 1 to 32 lowercase hex digits. */
bool NonceOk(const char[] nonce)
{
	int len = strlen(nonce);
	if (len < 1 || len > 32) return false;
	for (int i = 0; i < len; i++)
	{
		bool digit = nonce[i] >= '0' && nonce[i] <= '9';
		bool hex = nonce[i] >= 'a' && nonce[i] <= 'f';
		if (!digit && !hex) return false;
	}
	return true;
}

/** Full current state over the RCON response body. Takes no token, because the
 *  moment you most want it is when the match did NOT set up the way you expected
 *  and you do not trust your own idea of what the token is.
 *
 *  This is the "what does the plugin actually think right now" command: state,
 *  roster with live connection and side, the orientation mapping and the vote
 *  that produced it, per-map results so far, and the pending-finalize flag. */
/**
 * The backend restarts a box between matches with `quit`, and that used to
 * land before the end-of-match kick's first pass: players saw "Server
 * shutting down" instead of the result. The backend now sends this first.
 *
 * The pending result is the kick message when there is one. When there is
 * none (a cancelled match, or the kick already ran and someone reconnected)
 * anyone still here is told plainly why they are leaving.
 */
public Action Cmd_EndKickNow(int args)
{
	char reason[192];
	if (g_sEndKickReason[0] != '\0') strcopy(reason, sizeof(reason), g_sEndKickReason);
	else strcopy(reason, sizeof(reason), "Match over. The server is restarting; queue again on the site.");
	int present = CountHumans();
	KickHumans(reason);
	CancelEndKick();
	PrintToServer("pug-match: endkick_now kicked=%d", present);
	return Plugin_Handled;
}

public Action Cmd_Status(int args)
{
	DumpLine("STATUS state=%s match=%d token=%s campaign=%s map=%s stopAfterMap=%s",
		StateName(g_State), g_iMatchId,
		g_sToken[0] == '\0' ? "(none)" : g_sToken,
		g_sCampaign[0] == '\0' ? "(none)" : g_sCampaign,
		g_sCurrentMap,
		g_sStopAfterMap[0] == '\0' ? "(none)" : g_sStopAfterMap);
	DumpLine("STATUS orient a=%s b=%s round1Logical=%d round1SurvPug=%d logicalOfA=%d minOrient=%d debug=%d seedHold=%d",
		SideName(g_iPugSide[1]), SideName(g_iPugSide[2]),
		g_iRound1Logical, g_iRound1SurvPug, g_iLogicalOfPugA, g_cvMinOrient.IntValue, g_cvDebug.IntValue,
		g_bSeedHold ? 1 : 0);
	DumpLine("STATUS half a=%d b=%d pendingFinalize=%d readyup=%d",
		g_iHalfScoreA, g_iHalfScoreB, g_bPendingFinalize ? 1 : 0, g_bReadyUpAvailable ? 1 : 0);
	DumpLine("STATUS selfStarted=%d teamLock=%d recordDemos=%d",
		g_bSelfStarted ? 1 : 0, TeamLockActive() ? 1 : 0, g_cvRecordDemos.BoolValue ? 1 : 0);
	LivePushStatus();

	int straight, inverted;
	OrientationVote(straight, inverted);
	DumpLine("STATUS vote straight=%d inverted=%d", straight, inverted);

	for (int i = 0; i < g_iRosterCount; i++)
	{
		int client = ClientOfSlot(i);
		DumpLine("STATUS roster slot=%d steamid=%s team=%s connected=%d side=%s name=%s tank=%d",
			i, g_sRosterId[i], g_iRosterTeam[i] == 1 ? "a" : "b",
			client != -1 ? 1 : 0,
			client != -1 ? SideName(GetClientTeam(client)) : "-",
			client != -1 ? NameOf(client) : "-",
			g_iRosterTankSlot[i]);
	}
	DumpLine("STATUS tank order=%s map=%d slot=%d", g_sTankOrder[0] ? g_sTankOrder : "-", g_iMapCount, TankPlanSlotNow());
	for (int i = 0; i < g_iMapCount; i++)
	{
		DumpLine("STATUS map ordinal=%d map=%s a=%d b=%d", i, g_sMapName[i], g_iMapScoreA[i], g_iMapScoreB[i]);
	}
	LeaveStatus();
	PauseStatus();
	Tourney_Status();
	DumpLine("STATUS end");
	return Plugin_Handled;
}

char[] NameOf(int client)
{
	char n[MAX_NAME_LENGTH];
	GetClientName(client, n, sizeof(n));
	return n;
}

/** Roster slot -> in-game client, or -1 if that player is not connected. */
int ClientOfSlot(int slot)
{
	for (int c = 1; c <= MaxClients; c++)
	{
		if (IsClientInGame(c) && g_iClientRoster[c] == slot) return c;
	}
	return -1;
}

char[] StateName(MatchState st)
{
	char out[16];
	switch (st)
	{
		case MS_None:    strcopy(out, sizeof(out), "none");
		case MS_Pending: strcopy(out, sizeof(out), "pending");
		case MS_Live:    strcopy(out, sizeof(out), "live");
		case MS_Ended:   strcopy(out, sizeof(out), "ended");
		default:         strcopy(out, sizeof(out), "?");
	}
	return out;
}

char[] SideName(int gameTeam)
{
	char out[16];
	switch (gameTeam)
	{
		case TEAM_SURVIVOR: strcopy(out, sizeof(out), "survivor");
		case TEAM_INFECTED: strcopy(out, sizeof(out), "infected");
		case TEAM_SPEC:     strcopy(out, sizeof(out), "spectator");
		default:            strcopy(out, sizeof(out), "unknown");
	}
	return out;
}

/** Shared token check for abort/dump: arg 1 must equal the active match token. */
bool TokenArgOk(int args)
{
	if (g_State == MS_None)
	{
		PrintToServer("PUGERR no match configured");
		return false;
	}
	if (args < 1)
	{
		PrintToServer("PUGERR token required");
		return false;
	}
	char token[65];
	GetCmdArg(1, token, sizeof(token));
	if (!StrEqual(token, g_sToken))
	{
		PrintToServer("PUGERR bad token");
		return false;
	}
	return true;
}

void ResetMatchState()
{
	// First: a held freeze is lifted while g_State still holds the match (EmitPug
	// sends nothing in MS_None) and before LeaveReset, so its unpause runs unguarded.
	Tourney_Reset();
	g_bReplayFailed = false;
	g_iRplMapSeq = 0;
	g_bRplFirstMapSeen = false;
	LeaveReset();
	PauseReset();
	g_State = MS_None;
	g_iMatchId = 0;
	g_sToken[0] = '\0';
	g_sCampaign[0] = '\0';
	g_sStopAfterMap[0] = '\0';
	g_sEndResult[0] = '\0';
	g_bScoreReadPending = false;
	Gg_Reset();
	g_iRosterCount = 0;
	g_bSelfStarted = false;
	g_bResumed = false;
	g_iResumeFirst = 0;
	g_iCarryA = 0;
	g_iCarryB = 0;
	g_iCarrySeedMaps = -1;
	g_iSeriesGame = 0;
	g_iSeriesPrevA = 0;
	g_iSeriesPrevB = 0;
	g_sSeriesNameA[0] = '\0';
	g_sSeriesNameB[0] = '\0';
	g_bCurMapFiled = false;
	g_iEventSeq = 0;
	g_iBoomerClient = 0;
	g_bHasBoomLanded = false;
	g_iMapCount = 0;
	AltScore_Reset();
	RealScore_Reset();
	g_iHalfScoreA = 0;
	g_iHalfScoreB = 0;
	g_iRound1Logical = 0;
	g_iRound1SurvPug = 0;
	g_iLogicalOfPugA = 0;
	g_iLastSurvLogical = 0;
	g_bMismatchWarned = false;
	g_bMatchDemoOpen = false;
	g_iDemoStartSerial++;  // drop a tv_record still waiting (StartMatchDemo)
	g_iRoundDemoTick = -1;
	g_iDemoShiftCount = 0;
	g_iDemoShiftSum = 0;
	g_iDemoShiftPauseT = -1;
	g_iHalf = 0;
	g_fRoundLiveAt = 0.0;
	g_bRoundEnded = false;
	g_bHalfWasLive = false;
	g_bPendingFinalize = false;
	g_iPugSide[1] = 0;
	g_iPugSide[2] = 0;
	TankPlanReset();
	g_bSeedHold = false;
	g_fSeedHoldUntil = 0.0;
	g_iNextFirstL4ds = 0;
	g_sScoreCheckMap[0] = '\0';
	for (int i = 0; i < MAX_ROSTER; i++)
	{
		g_sRosterId[i][0] = '\0';
		g_sRosterName[i][0] = '\0';
		g_iRosterTeam[i] = 0;
		g_iRosterJoinedMap[i] = 0;
		g_iStatSiDmg[i] = 0;
		g_iStatSiKill[i] = 0;
		g_iStatCk[i] = 0;
		g_iStatFf[i] = 0;
		g_iStatRev[i] = 0;
	}
	for (int i = 0; i <= MAXPLAYERS; i++)
	{
		g_iClientRoster[i] = -1;
		g_iLockAttempts[i] = 0;
		g_iMismatchHalves[i] = 0;
		g_iPinnedBy[i] = 0;
		ClearPinRelease(i);
	}
	ClearFriendlyFire();
	ResetSkillStats();
	DataFeeds_Reset();

	// Last, after every field above has been cleared. RplClose can in
	// principle throw, and an unwind partway through this function would
	// leave g_State, g_sToken and g_bPendingFinalize describing a match that
	// no longer exists. Closing a leftover file matters far less than that,
	// so it goes at the end where a throw can only cost the caller its reply.
	RplClose();
}

public Action Timer_Heartbeat(Handle timer)
{
	if (g_State != MS_None)
	{
		// The phase rides on the heartbeat so a lost PHASE line self-corrects.
		char fields[320];
		PhaseFields("phase", fields, sizeof(fields));
		EmitPug("HEARTBEAT %s", fields);
	}
	LeaveHeartbeat();
	return Plugin_Continue;
}

/** Per-player counters for the spectator view, emitted while a match is live.
 *
 *  Cosmetic ONLY. These ride the lossy UDP feed and are never read back when a
 *  result is computed: the authoritative numbers are the identical counters
 *  pulled over rcon by sm_pug_dump at the end. A dropped datagram therefore
 *  costs a stale web page for a few seconds and nothing else.
 *
 *  A curated subset, not the whole 26-key skill array. EmitPug's buffer is 480
 *  and LogToGame has its own ceiling, so dumping every key here would risk
 *  silent truncation of the kind that already bit WriteSkillLines (see the
 *  1024-byte note in pug-stats.inc). The full set still goes out in the dump. */
public Action Timer_LiveStats(Handle timer)
{
	if (g_State != MS_Live) return Plugin_Continue;
	PingSample();

	for (int i = 0; i < g_iRosterCount; i++)
	{
		char line[768];
		FormatCoreLive(i, line, sizeof(line));

		// tank_damage / damage_as_si / tank_punches / boomer_spawns ride
		// pug-match's own hooks,
		// so they are present whether or not skill_detect is loaded. The rest
		// are omitted entirely when it is absent, so "not measured" never
		// reaches the page as a zero.
		Format(line, sizeof(line), "%s tank_damage=%d damage_as_si=%d tank_punches=%d boomer_spawns=%d \
boom_successes=%d boomed_vomit=%d boomed_proxy=%d",
			line, g_iSkill[i][PS_TankDamage], g_iSkill[i][PS_DamageAsSi], g_iSkill[i][PS_TankPunches],
			g_iSkill[i][PS_BoomerSpawns], g_iSkill[i][PS_BoomSuccesses],
			g_iSkill[i][PS_BoomedVomit], g_iSkill[i][PS_BoomedProxy]);

		if (g_bSkillDetect)
		{
			// PS_Skeets is already the solo-skeet total: CountSkeet credits it
			// alongside the weapon-specific key, so summing the weapon columns
			// here would double count.
			// deadstops and tongue_cuts are deliberately NOT sent live: they do
			// not occur in L4D1 play here, so they were fifteen columns of
			// permanent zeros. They are still captured and still go out in the
			// full dump, in case that ever changes.
			Format(line, sizeof(line),
				"%s skeets=%d team_skeets=%d skeets_hurt=%d skeet_assists=%d boomer_pops=%d crowns=%d \
rock_skeets=%d dps_landed=%d biles_landed=%d survivors_biled=%d",
				line, g_iSkill[i][PS_Skeets], g_iSkill[i][PS_TeamSkeets], g_iSkill[i][PS_SkeetsHurt],
				g_iSkill[i][PS_SkeetAssists], g_iSkill[i][PS_BoomerPops], g_iSkill[i][PS_Crowns],
				g_iSkill[i][PS_RockSkeets], g_iSkill[i][PS_DpsLanded],
				g_iSkill[i][PS_BilesLanded], g_iSkill[i][PS_SurvivorsBiled]);
		}

		// Never pass a runtime-built string as a format (same reason as
		// WriteSkillLines): a '%' in it would be read as a conversion.
		EmitPug("%s", line);
	}
	return Plugin_Continue;
}

/** The LIVESTAT head for roster slot `i`: hp and the core five counters.
 *  hp is live entity state rather than a counter, so it is read at emit time.
 *  -1 means "not applicable": disconnected, or not a survivor. */
void FormatCoreLive(int i, char[] line, int maxlen)
{
	int client = ClientOfSlot(i);
	int hp = -1;
	if (client != -1 && GetClientTeam(client) == TEAM_SURVIVOR)
		hp = IsPlayerAlive(client) ? GetClientHealth(client) : 0;
	Format(line, maxlen,
		"LIVESTAT steamid=%s hp=%d ck=%d sidmg=%d sikill=%d ff=%d rev=%d",
		g_sRosterId[i], hp,
		g_iStatCk[i], g_iStatSiDmg[i], g_iStatSiKill[i], g_iStatFf[i], g_iStatRev[i]);
}

/** The core five for every rostered player, at map end. EmitSkillLive covers
 *  the skill array but not these, which otherwise went out only on the 10 s
 *  timer, so the backend's end-of-map snapshot (taken on MAP_RESULT) missed
 *  up to the last ten seconds of commons, SI damage, kills, FF and revives. */
void EmitCoreLive()
{
	for (int i = 0; i < g_iRosterCount; i++)
	{
		char line[256];
		FormatCoreLive(i, line, sizeof(line));
		EmitPug("%s", line);
	}
}

// ---------- tank recap (caster studio) ----------
// Each survivor's damage to the tank, from pug-match's own tank_damage hook,
// as the delta between the tank's first spawn and its death.
//
// A pass is the same tank: L4D1 fires tank_spawn again for the new
// controller, so a window already open stays open (the guard Rotoblin's
// l4d_tank_witch_damage_announce uses), alive counts from the first spawn,
// and the recap names the final controller with how many passes there were.
//
// Two tanks at once cannot be split: PS_TankDamage is per player, not per
// tank. So overlapping tanks share one window, and one combined recap goes out
// when the LAST of them dies, flagged with tanks=<n>, rather than a recap per
// tank with numbers that mix both.
int g_iTankDmgAtSpawn[MAX_ROSTER];
int g_iTankDealtAtSpawn[MAX_ROSTER];
float g_fTankSpawnedAt;                   // GetGameTime() at the window's first tank_spawn; 0 = none
int g_iTankPasses;                        // tank_spawns in the window that were passes
int g_iTanksInWindow;                     // most tanks alive at once in the window

/** Live tank players, optionally not counting `except`. */
int TanksAlive(int except = 0)
{
	int n = 0;
	for (int c = 1; c <= MaxClients; c++)
		if (c != except && IsClientInGame(c) && IsTankClient(c) && IsPlayerAlive(c)) n++;
	return n;
}

void TankRecapBegin()
{
	if (!StatsActive()) { g_fTankSpawnedAt = 0.0; return; }
	if (g_fTankSpawnedAt > 0.0)
	{
		// A window is open: a pass, or a second tank. The handoff can leave
		// both clients as tanks for a moment, so look again shortly.
		g_iTankPasses++;
		CreateTimer(0.5, Timer_TankSpawnCheck, _, TIMER_FLAG_NO_MAPCHANGE);
		return;
	}
	for (int i = 0; i < MAX_ROSTER; i++)
	{
		g_iTankDmgAtSpawn[i] = g_iSkill[i][PS_TankDamage];
		g_iTankDealtAtSpawn[i] = g_iSkill[i][PS_DmgAsTank];
	}
	g_fTankSpawnedAt = GetGameTime();
	g_iTankPasses = 0;
	g_iTanksInWindow = 1;
}

/** Half a second after a tank_spawn inside an open window: two live tanks
 *  means it was a second tank, not a pass. */
public Action Timer_TankSpawnCheck(Handle timer)
{
	if (g_fTankSpawnedAt <= 0.0) return Plugin_Stop;
	int n = TanksAlive();
	if (n > 1)
	{
		if (g_iTankPasses > 0) g_iTankPasses--;
		if (n > g_iTanksInWindow) g_iTanksInWindow = n;
	}
	return Plugin_Stop;
}

/** A tank died (any killer, the world included). Emits only when it was the
 *  last live tank:
 *
 *    TANKDONE alive=<s> controller=<steamid|0> dealt=<dmg to survivors> tanks=<n> passes=<n> p=<steamid>:<dmg>,...
 *
 *  Undelayed like LIVEHUD: the site keeps it in memory for the caster feed. */
void TankRecapEnd(int tank)
{
	if (g_fTankSpawnedAt <= 0.0 || !StatsActive()) { g_fTankSpawnedAt = 0.0; return; }
	if (TanksAlive(tank) > 0) return;     // another tank still up: the last one reports
	TankRecapEmit(tank, "dead");
}

/** The round ended with a tank still up: the same recap, so a team that
 *  wiped to the tank (end=wipe) or walked into the saferoom past it
 *  (end=safe) still gets its damage card. Called from round_end BEFORE the
 *  round-ended latch, while StatsActive() is still true. */
void TankRecapRoundEnd()
{
	if (g_fTankSpawnedAt <= 0.0 || !StatsActive()) return;
	int tank = 0;
	for (int c = 1; c <= MaxClients && tank == 0; c++)
		if (IsClientInGame(c) && IsTankClient(c) && IsPlayerAlive(c)) tank = c;
	if (tank == 0) return;                // it died this tick: player_death reports it
	TankRecapEmit(tank, CountAliveSurvivors() > 0 ? "safe" : "wipe");
}

/**    TANKDONE alive=<s> controller=<steamid|0> dealt=<dmg to survivors> tanks=<n> passes=<n> end=<dead|wipe|safe> p=<steamid>:<dmg>,... */
void TankRecapEmit(int tank, const char[] end)
{
	int alive = RoundToFloor(GetGameTime() - g_fTankSpawnedAt);
	g_fTankSpawnedAt = 0.0;
	int dealt = 0;
	char list[600];
	list[0] = '\0';
	for (int i = 0; i < g_iRosterCount; i++)
	{
		int dealtBy = g_iSkill[i][PS_DmgAsTank] - g_iTankDealtAtSpawn[i];
		if (dealtBy > 0) dealt += dealtBy;
		int dmg = g_iSkill[i][PS_TankDamage] - g_iTankDmgAtSpawn[i];
		if (dmg <= 0) continue;
		Format(list, sizeof(list), "%s%s%s:%d", list, list[0] == '\0' ? "" : ",", g_sRosterId[i], dmg);
	}
	char controller[32] = "0";
	if (tank >= 1 && tank <= MaxClients && !IsFakeClient(tank) && g_iClientRoster[tank] >= 0)
		strcopy(controller, sizeof(controller), g_sRosterId[g_iClientRoster[tank]]);
	EmitPug("TANKDONE alive=%d controller=%s dealt=%d tanks=%d passes=%d end=%s p=%s",
		alive, controller, dealt, g_iTanksInWindow, g_iTankPasses, end, list);
}

// ---------- witch recap (caster studio) ----------
// Each survivor's damage to a witch from infected_hurt, who startled her,
// who killed her, whether it was a crown (witch_killed oneshot) and how many
// survivors she put down. Sent when she dies:
//
//   WITCHDONE alive=<s from startle, -1 never startled> startled=<steamid|0> killer=<steamid|0> crown=<0|1> incaps=<n> p=<steamid>:<dmg>,...
//
// Witches are tracked by entity reference from witch_spawn, a few at a time
// (a witch party map can hold several), and forgotten at each half's start.
#define WITCH_SLOTS 8
int g_iWitchRef[WITCH_SLOTS];             // EntIndexToEntRef, 0 = free
int g_iWitchDmg[WITCH_SLOTS][MAX_ROSTER];
int g_iWitchStartler[WITCH_SLOTS];        // roster slot, -1 = not startled yet
float g_fWitchStartledAt[WITCH_SLOTS];
int g_iWitchIncaps[WITCH_SLOTS];
int g_iWitchHealth[WITCH_SLOTS];          // m_iHealth after the last infected_hurt, 0 = not read yet

/** A half going live: forget last half's witches, then take in any already
 *  standing (a witch spawned during ready-up is still crownable this half). */
void WitchRecapReset()
{
	for (int w = 0; w < WITCH_SLOTS; w++) g_iWitchRef[w] = 0;
	int e = -1;
	while ((e = FindEntityByClassname(e, "witch")) != -1) WitchSlot(e, true);
}

/** The slot tracking `entity`, or -1. With `create`, a new slot for it (a
 *  free one, else one whose witch is gone). */
int WitchSlot(int entity, bool create)
{
	if (entity <= MaxClients || !IsValidEntity(entity)) return -1;
	int ref = EntIndexToEntRef(entity);
	for (int w = 0; w < WITCH_SLOTS; w++) if (g_iWitchRef[w] == ref) return w;
	if (!create) return -1;
	for (int w = 0; w < WITCH_SLOTS; w++)
	{
		if (g_iWitchRef[w] != 0 && EntRefToEntIndex(g_iWitchRef[w]) != INVALID_ENT_REFERENCE) continue;
		g_iWitchRef[w] = ref;
		for (int i = 0; i < MAX_ROSTER; i++) g_iWitchDmg[w][i] = 0;
		g_iWitchStartler[w] = -1;
		g_fWitchStartledAt[w] = 0.0;
		g_iWitchIncaps[w] = 0;
		g_iWitchHealth[w] = GetEntProp(entity, Prop_Data, "m_iHealth");
		return w;
	}
	return -1;
}

public void Event_WitchSpawn(Event event, const char[] name, bool dontBroadcast)
{
	// Not gated on StatsActive: damage and the recap are, and a witch from
	// ready-up must already be known when the half goes live.
	WitchSlot(event.GetInt("witchid"), true);
}

/** Fires for every common hit too, so the witch check is the slot lookup
 *  (a few integer compares), never a classname read. */
public void Event_InfectedHurt(Event event, const char[] name, bool dontBroadcast)
{
	if (!StatsActive()) return;
	int w = WitchSlot(event.GetInt("entityid"), false);
	if (w == -1) return;
	// Credit the health she actually lost, not the event's amount. amount is
	// the hit's float damage truncated, but CBaseCombatCharacter takes
	// floorf(damage) and pays the fractions out of m_flDamageAccumulator a
	// whole point at a time, so summed amounts came up short (a solo kill
	// read 994 to 999). Raised after the damage is applied, so the drop to
	// max(health, 0) also leaves out a killing blow's overkill. Every hit
	// moves the baseline, counted or not, so the next hit's drop is its own.
	int health = GetEntProp(event.GetInt("entityid"), Prop_Data, "m_iHealth");
	int before = g_iWitchHealth[w];
	g_iWitchHealth[w] = health;
	int amount = event.GetInt("amount");
	// At most one accumulator point over amount; anything more is damage no
	// infected_hurt reported, which this hit did not do.
	if (before > 0)
	{
		int lost = before - (health > 0 ? health : 0);
		amount = lost < amount + 1 ? lost : amount + 1;
	}
	else if (health < 0) amount += health;
	int attacker = GetClientOfUserId(event.GetInt("attacker"));
	if (attacker < 1 || attacker > MaxClients || g_iClientRoster[attacker] < 0 || GetClientTeam(attacker) != TEAM_SURVIVOR) return;
	if (amount > 0) g_iWitchDmg[w][g_iClientRoster[attacker]] += amount;
}

void WitchStartled(int witch, int client)
{
	if (!StatsActive()) return;
	int w = WitchSlot(witch, true);
	if (w == -1 || g_iWitchStartler[w] != -1) return;
	if (client >= 1 && client <= MaxClients && g_iClientRoster[client] >= 0) g_iWitchStartler[w] = g_iClientRoster[client];
	g_fWitchStartledAt[w] = GetGameTime();
}

void WitchIncapped(int witch)
{
	int w = WitchSlot(witch, false);
	if (w != -1) g_iWitchIncaps[w]++;
}

void WitchRecapEnd(int witch, int killer, bool crown)
{
	int w = WitchSlot(witch, false);
	if (w == -1) return;
	g_iWitchRef[w] = 0;
	if (!StatsActive()) return;
	int alive = g_fWitchStartledAt[w] > 0.0 ? RoundToFloor(GetGameTime() - g_fWitchStartledAt[w]) : -1;
	char list[600];
	list[0] = '\0';
	for (int i = 0; i < g_iRosterCount; i++)
	{
		if (g_iWitchDmg[w][i] <= 0) continue;
		Format(list, sizeof(list), "%s%s%s:%d", list, list[0] == '\0' ? "" : ",", g_sRosterId[i], g_iWitchDmg[w][i]);
	}
	char startled[32] = "0";
	if (g_iWitchStartler[w] >= 0) strcopy(startled, sizeof(startled), g_sRosterId[g_iWitchStartler[w]]);
	char killedBy[32] = "0";
	if (killer >= 1 && killer <= MaxClients && g_iClientRoster[killer] >= 0) strcopy(killedBy, sizeof(killedBy), g_sRosterId[g_iClientRoster[killer]]);
	EmitPug("WITCHDONE alive=%d startled=%s killer=%s crown=%d incaps=%d p=%s",
		alive, startled, killedBy, crown ? 1 : 0, g_iWitchIncaps[w], list);
}

/** Survivor items as LIVEHUD bits: 1 kit, 2 pills, 4 pipe bomb, 8 molotov. */
int LiveHudItems(int client)
{
	int bits = 0;
	char cls[32];
	int w = GetPlayerWeaponSlot(client, 3);
	if (w > 0 && IsValidEntity(w)) { GetEntityClassname(w, cls, sizeof(cls)); if (StrEqual(cls, "weapon_first_aid_kit")) bits |= 1; }
	w = GetPlayerWeaponSlot(client, 4);
	if (w > 0 && IsValidEntity(w)) { GetEntityClassname(w, cls, sizeof(cls)); if (StrEqual(cls, "weapon_pain_pills")) bits |= 2; }
	w = GetPlayerWeaponSlot(client, 2);
	if (w > 0 && IsValidEntity(w))
	{
		GetEntityClassname(w, cls, sizeof(cls));
		if (StrEqual(cls, "weapon_pipe_bomb")) bits |= 4;
		else if (StrEqual(cls, "weapon_molotov")) bits |= 8;
	}
	return bits;
}

/** A survivor's own progress through the map in whole percent, or -1. */
int LiveHudFlow(int client, float maxFlow)
{
	if (maxFlow <= 0.0 || !IsPlayerAlive(client)) return -1;
	Address area = L4D_GetLastKnownArea(client);
	if (area == Address_Null) return -1;
	// Rounded to nearest like !cur (l4d_current_survivor_progress), so the
	// furthest survivor's value is the number !cur prints.
	int pct = RoundToNearest(L4D2Direct_GetTerrorNavAreaFlow(area) / maxFlow * 100.0);
	return pct < 0 ? 0 : (pct > 100 ? 100 : pct);
}

/** The caster studio's extras, every 2 s while a half is live: what the
 *  replay frames do not carry.
 *
 *    LIVEHUD prog=<team %> tank=<%> witch=<%> p=<steamid>:<flow %>:<items>:<dmg>,...
 *            [sc=<round>:<distance>:<bonus>:<alive>:<mult x100>:<hb %>:<pills %>:<wiped>:<made>:<gap>]
 *
 *  prog is the furthest alive survivor's flow %, rounded to nearest and
 *  capped at 100 like !cur, from the same calls (last known nav area flow
 *  over the map's max flow), so it matches what !cur prints; -1 when the
 *  nav or the flow is unknown. tank/witch come from l4d_boss_percent:
 *  -1 when that plugin is absent, 0 for no boss this map, -2 witch for a witch
 *  party. One p entry per rostered player in game on a playing team: flow is
 *  -1 for infected and the dead, items is LiveHudItems (0 for infected), and
 *  dmg is this half's damage (SI damage dealt as a survivor, damage dealt as
 *  SI as an infected), from the go-live snapshot in RoundStatsBegin.
 *
 *  sc (0.3.43) is !health from l4dscores (Score_GetLiveScores), absent
 *  when that native is missing or the round is ending: round 1 or 2, AD
 *  distance %, health + pill bonus, survivors alive, map multiplier x100,
 *  HB % and pills % (whole), the score if wiped now and if they made it now,
 *  and in round 2 the infected team's campaign total minus the survivors'.
 *
 *  Undelayed game state. The site keeps it in memory for the caster studio
 *  only, behind the overlay key, and never on the public live page. Cosmetic
 *  like LIVESTAT: a lost datagram is a stale bar for 2 s. */
public Action Timer_LiveHud(Handle timer)
{
	if (g_State != MS_Live || g_fRoundLiveAt <= 0.0 || g_bRoundEnded) return Plugin_Continue;

	float maxFlow = L4D2Direct_GetMapMaxFlowDistance();
	int prog = -1;
	char list[600];
	list[0] = '\0';
	for (int i = 0; i < g_iRosterCount; i++)
	{
		int client = ClientOfSlot(i);
		if (client == -1) continue;
		int team = GetClientTeam(client);
		if (team != TEAM_SURVIVOR && team != TEAM_INFECTED) continue;
		int flow = -1, items = 0, dmg;
		if (team == TEAM_SURVIVOR)
		{
			flow = LiveHudFlow(client, maxFlow);
			if (flow > prog) prog = flow;
			items = IsPlayerAlive(client) ? LiveHudItems(client) : 0;
			dmg = g_iStatSiDmg[i] - g_iCoreAtLive[i][1];
		}
		else dmg = g_iSkill[i][PS_DamageAsSi] - g_iSkillAtLive[i][PS_DamageAsSi];
		if (dmg < 0) dmg = 0;
		Format(list, sizeof(list), "%s%s%s:%d:%d:%d", list, list[0] == '\0' ? "" : ",", g_sRosterId[i], flow, items, dmg);
	}

	int tank = -1, witch = -1;
	if (GetFeatureStatus(FeatureType_Native, "GetTankPercent") == FeatureStatus_Available) tank = GetTankPercent();
	if (GetFeatureStatus(FeatureType_Native, "GetWitchPercent") == FeatureStatus_Available) witch = GetWitchPercent();

	char sc[96];
	sc[0] = '\0';
	// Mode 1 (0.3.53): the live half under hr2, never the stock numbers.
	if (RealScore_Mode() == 1) RealScore_LiveHud(sc, sizeof(sc));
	else if (GetFeatureStatus(FeatureType_Native, "Score_GetLiveScores") == FeatureStatus_Available)
	{
		int dist, bonus, alive, wiped, made, gap;
		float mult, hbPct, pillsPct;
		int round = Score_GetLiveScores(dist, bonus, alive, mult, hbPct, pillsPct, wiped, made, gap);
		if (round > 0)
			FormatEx(sc, sizeof(sc), " sc=%d:%d:%d:%d:%d:%d:%d:%d:%d:%d", round, dist, bonus, alive,
				RoundToNearest(mult * 100.0), RoundToNearest(hbPct), RoundToNearest(pillsPct), wiped, made, gap);
	}

	EmitPug("LIVEHUD prog=%d tank=%d witch=%d p=%s%s", prog, tank, witch, list, sc);
	return Plugin_Continue;
}

// ---------- roster / enforcement ----------

int RosterIndexOfId(const char[] steamid64)
{
	for (int i = 0; i < g_iRosterCount; i++)
	{
		if (StrEqual(g_sRosterId[i], steamid64)) return i;
	}
	return -1;
}

public void OnClientPostAdminCheck(int client)
{
	g_fSpecNoticeAt[client] = 0.0;
	g_iClientRoster[client] = -1;
	g_iLockAttempts[client] = 0;
	if (IsFakeClient(client)) return;
	Book_OnClientPostAdminCheck(client);
	char id[32];
	bool haveId = GetClientAuthId(client, AuthId_SteamID64, id, sizeof(id));

	// Where they connected from, for every human on the box, whether or not a
	// match is being tracked and whether or not they are on a roster. An
	// account nobody expected is exactly the one worth correlating, so this
	// runs BEFORE the MS_None return below.
	//
	// The line carries no token, which is deliberate: there may be no match
	// and so no token to carry. The backend admits it on the sender's address
	// alone, the same protection SIGNON_DROP has, so the marker is the first
	// thing on the line where no player-controlled text can reach.
	//
	// The backend never stores the address; it keeps an HMAC of it. See
	// src/playerNetworks.ts.
	if (haveId)
	{
		EmitClientNet(client, id);
		char nm[MAX_NAME_LENGTH];
		GetClientName(client, nm, sizeof(nm));
		EmitConductName(id, "connect", nm);
	}

	if (g_State == MS_None) return;
	if (!haveId)
	{
		KickClient(client, "Could not verify Steam ID");
		return;
	}
	int slot = RosterIndexOfId(id);
	if (slot == -1)
	{
		// Nobody is kicked, backend match or not. The owner's rule is that the
		// rostered eight belong in the correct slots and anyone else may
		// spectate; Timer_TeamLock does the placing, so enforcement never
		// needed a door policy. This also removes the first-run failure mode
		// where one bad roster line bounced all eight players with no in-game
		// recourse.
		return;
	}
	g_iClientRoster[client] = slot;
	EmitPug("PLAYER steamid=%s event=connect", id);
	LeaveOnReturn(slot);
}

/** NOTE: SourceMod re-fires OnClientPostAdminCheck/OnClientDisconnect for every
 *  client across a map transition (clients "reconnect" through the changelevel),
 *  so PLAYER connect/disconnect lines pulse once per changelevel for players who
 *  never actually left. The backend must not treat these as abandons. */
public void OnClientDisconnect(int client)
{
	ModCall_OnDisconnect(client);
	Gg_OnDisconnect(client);
	StaffChat_OnDisconnect(client);
	Tourney_OnDisconnect(client);
	Book_OnDisconnect(client);
	int slot = g_iClientRoster[client];
	g_iClientRoster[client] = -1;
	g_iLockAttempts[client] = 0;
	RatesClientReset(client);
	if (slot != -1 && g_State != MS_None)
	{
		EmitPug("PLAYER steamid=%s event=disconnect", g_sRosterId[slot]);
	}
}

/** Count the joint orientation vote from where rostered players actually sit.
 *  `straight` = pug a on survivors, `inverted` = pug a on infected. Shared by the
 *  lock timer and sm_pug_status so the number you read while debugging is the
 *  same number the lock is acting on. */
void OrientationVote(int &straight, int &inverted)
{
	bool panel = Book_PanelLock();
	int onSide[3][4]; // [pugTeam][gameTeam] counts; gameTeam index 2|3 used
	for (int c = 1; c <= MaxClients; c++)
	{
		int slot = g_iClientRoster[c];
		// A subbed-out slot (pug-tourney.inc) never votes on the orientation.
		if (!IsClientInGame(c) || Tourney_SlotOut(slot)) continue;
		int pug = Book_LiveTeam(c, panel);
		if (pug == 0) continue;
		int gt = GetClientTeam(c);
		if (gt == TEAM_SURVIVOR || gt == TEAM_INFECTED) onSide[pug][gt]++;
	}
	straight = onSide[1][TEAM_SURVIVOR] + onSide[2][TEAM_INFECTED];
	inverted = onSide[1][TEAM_INFECTED] + onSide[2][TEAM_SURVIVOR];
}

/** Whether Timer_TeamLock will actually move anyone right now, independent of
 *  the orientation vote. Shared with Cmd_Status so the STATUS line can never
 *  drift from the gate it is reporting on. */
bool TeamLockActive()
{
	// Testing switch: the vote still tracks orientation for scoring, but
	// nobody is moved. Never leave this off for a real ranked match.
	if (!g_cvTeamLock.BoolValue) return false;
	// Auto-track implies no team lock only for the matches auto-track itself
	// starts, which have no authority: their "roster" is just whoever happened
	// to be on each side. A backend-issued roster is authoritative and must be
	// enforced even while auto_track is on, which it always is on the live box.
	// So is an auto-tracked game on a booked scrim's box (pug-booking.inc):
	// the booking placed each side before go-live, so the snapshot is right.
	if (g_cvAutoTrack.BoolValue && g_bSelfStarted && !Book_Active()) return false;
	return true;
}

/** Set the sides for half 1 of a new map of a live match, instead of carrying
 *  over the previous map's half-2 mapping.
 *
 *  The carried-over mapping is wrong on every map where the same team is still
 *  ahead, because L4D1 versus sends the team with the higher campaign score out
 *  as survivors first, and on a tie keeps the previous map's order. Over 910
 *  map starts to 2026-09-30 the recorded half-1 survivors followed that rule
 *  every time bar match 12 and 17, which predate the lock's current form. The
 *  lock only recovered from the stale mapping when the first players to load in
 *  happened to vote the right way; in match 357 (2026-09-30, map 4) they did
 *  not, and the lock put the trailing team on survivors.
 *
 *  Uses this plugin's own map totals, which are the engine's round scores as
 *  read at each round end. Leaves the old behaviour in place when there is no
 *  previous map or the tie cannot be broken. */
void SeedNewMapSides(int prevRound1Surv)
{
	g_bSeedHold = false;
	g_fSeedHoldUntil = 0.0;
	int l4ds = g_iNextFirstL4ds;
	g_iNextFirstL4ds = 0;
	// A resumed match (site plan 5): the backend says who survives first on
	// the replayed map, from its own totals. Once, at the first map start.
	if (g_bResumed && g_State == MS_Pending && g_iResumeFirst != 0)
	{
		g_iPugSide[g_iResumeFirst] = TEAM_SURVIVOR;
		g_iPugSide[3 - g_iResumeFirst] = TEAM_INFECTED;
		g_bSeedHold = true;
		for (int c = 1; c <= MaxClients; c++) g_iLockAttempts[c] = 0;
		LogMessage("[pug] map %s: resumed match, pug team %s survives first", g_sCurrentMap, g_iResumeFirst == 1 ? "a" : "b");
		g_iResumeFirst = 0;
		return;
	}
	// 0.3.49: a site-started match waiting for its first go-live. Team a
	// survives first on map 1 (Cmd_Match), but the players arrive where the
	// last game left them: on a series box game 1's finale seating carries
	// into game 2, and with no hold the lock adopted the inverted sides from
	// the first three to land and enforced them (match 1256, 2026-11-22, until
	// a !swapteams six minutes in). Set again here because a tick on the old
	// map may already have flipped the mapping. A self-started match records
	// whoever is where at go-live and is left alone.
	if (g_State == MS_Pending && !g_bSelfStarted)
	{
		g_iPugSide[1] = TEAM_SURVIVOR;
		g_iPugSide[2] = TEAM_INFECTED;
		g_bSeedHold = true;
		for (int c = 1; c <= MaxClients; c++) g_iLockAttempts[c] = 0;
		LogMessage("[pug] map %s: pending match, pug team a survives first", g_sCurrentMap);
		return;
	}
	if (g_State != MS_Live || g_iMapCount < 1) return;

	int totA, totB;
	for (int i = 0; i < g_iMapCount && i < MAX_MAPS; i++)
	{
		totA += g_iMapScoreA[i];
		totB += g_iMapScoreB[i];
	}
	// Plan T6: game 1's carried totals count toward who survives first.
	totA += g_iCarryA;
	totB += g_iCarryB;
	int first = (totA > totB) ? 1 : (totB > totA) ? 2 : prevRound1Surv;
	// l4dscores is what actually places players at load-in, and its tally is
	// the one !setscores rewrites, so when the two disagree follow it: seeding
	// against it would have the lock and l4dscores fighting over every player.
	if (l4ds != 0 && l4ds != first)
	{
		LogError("[pug] map %s: l4dscores sends pug team %s out first but this plugin's totals (a=%d b=%d) say %s; following l4dscores",
			g_sCurrentMap, l4ds == 1 ? "a" : "b", totA, totB, first == 1 ? "a" : first == 2 ? "b" : "unknown");
		// 0.3.50: the site raises a staff alert from this (src/scoreCheck.ts).
		EmitPug("SCORE_SEED map=%s l4dscores=%s pug=%s totals=%d,%d",
			g_sCurrentMap, l4ds == 1 ? "a" : "b", first == 1 ? "a" : first == 2 ? "b" : "none", totA, totB);
		first = l4ds;
	}
	if (first != 1 && first != 2)
	{
		LogMessage("[pug] map %s: no side seed (totals a=%d b=%d tied, previous order unknown)", g_sCurrentMap, totA, totB);
		return;
	}
	g_iPugSide[first] = TEAM_SURVIVOR;
	g_iPugSide[3 - first] = TEAM_INFECTED;
	g_bSeedHold = true;
	for (int c = 1; c <= MaxClients; c++) g_iLockAttempts[c] = 0;
	LogMessage("[pug] map %s: seeded sides, pug team %s survives first (totals a=%d b=%d%s)",
		g_sCurrentMap, first == 1 ? "a" : "b", totA, totB, totA == totB ? ", tie keeps previous order" : "");
}

/** Record which pug team l4dscores will send out as survivors on the next map.
 *
 *  l4dscores decides it at the half-2 round_end from its own campaign tally
 *  (GetClientTeamForNextMap, HighestScoreSurvivorFirst): this half's survivors
 *  go first again only if their total is strictly higher. Its round_end hook
 *  is Pre, so the tally already includes this half by the time this runs.
 *  That tally is also what !setscores rewrites, and !setscores does not touch
 *  the engine's own campaign score, so it can disagree with this plugin's
 *  totals; SeedNewMapSides follows it when it does. Also logs the engine's
 *  campaign scores so a disagreement can be traced later. */
void CaptureNextMapOrder(int survPug)
{
	g_iNextFirstL4ds = 0;
	g_sScoreCheckMap[0] = '\0';
	if (GetFeatureStatus(FeatureType_Native, "Score_GetTeamCampaignScore") != FeatureStatus_Available) return;
	if (survPug != 1 && survPug != 2)
	{
		if (g_iPugSide[1] == TEAM_SURVIVOR) survPug = 1;
		else if (g_iPugSide[2] == TEAM_SURVIVOR) survPug = 2;
		else return;
	}
	int surv = Score_GetTeamCampaignScore(TEAM_SURVIVOR);
	int inf = Score_GetTeamCampaignScore(TEAM_INFECTED);
	g_iNextFirstL4ds = (surv > inf) ? survPug : 3 - survPug;
	// Same mapping as the line below: the survivor team's tally is survPug's.
	g_iScoreCheckL4dsA = (survPug == 1) ? surv : inf;
	g_iScoreCheckL4dsB = (survPug == 1) ? inf : surv;
	strcopy(g_sScoreCheckMap, sizeof(g_sScoreCheckMap), g_sCurrentMap);
	LogMessage("[pug] map %s end: l4dscores totals survivors(%s)=%d infected=%d, engine campaign 1=%d 2=%d; next map pug team %s first",
		g_sCurrentMap, survPug == 1 ? "a" : "b", surv, inf,
		L4D_GetTeamScore(1, true), L4D_GetTeamScore(2, true), g_iNextFirstL4ds == 1 ? "a" : "b");
}

/** Observation-based cohesion lock. Every tick:
 *  1. Adopt the pug-team<->side mapping from where rostered players actually sit,
 *     via a single JOINT orientation vote (not two independent per-team votes, because
 *     independent votes can transiently contradict each other, e.g. both pug
 *     teams momentarily showing players on the survivor side during join-in,
 *     causing a last-writer-wins flip that inverts the map-1 seed). Only a clear
 *     combined majority moves the mapping; otherwise the current mapping (seed:
 *     a=survivors/b=infected at match set) stands.
 *  2. Move any rostered player not on their team's side via Rotoblin's own
 *     sm_sur / sm_inf (the l4d_team_unscramble pattern), with a per-client
 *     attempt cap so we never fight the engine forever. Infected -> survivor
 *     moves bounce through spectate first (l4d_team_unscramble.sp:441-455), so
 *     a direct sm_sur from the infected side can silently fail to stick. */
public Action Timer_TeamLock(Handle timer)
{
	// A booked scrim's placement (pug-booking.inc) runs in every state,
	// before a game is tracked too.
	Book_Pass();
	if (g_State == MS_None || g_State == MS_Ended) return Plugin_Continue;

	int straight, inverted;
	OrientationVote(straight, inverted);
	int need = g_cvMinOrient.IntValue;
	int wasA = g_iPugSide[1];

	// New-map load-in: the seed from SeedNewMapSides stands against the vote
	// until the arrivals have settled. The engine's own placement of players
	// reconnecting across a changelevel is noisy, and a vote taken over the
	// first few arrivals can come out wrong; enforcement then drags everyone
	// else to match it and the vote confirms itself (match 357 map 4).
	bool holding = false;
	if (g_bSeedHold)
	{
		float now = GetEngineTime();
		if (g_fSeedHoldUntil == 0.0 && straight + inverted > 0) g_fSeedHoldUntil = now + SEED_HOLD_SECS;
		if (g_fSeedHoldUntil == 0.0 || now < g_fSeedHoldUntil) holding = true;
		else g_bSeedHold = false;
	}
	if (!holding && straight > inverted && straight >= need)
	{
		g_iPugSide[1] = TEAM_SURVIVOR;
		g_iPugSide[2] = TEAM_INFECTED;
	}
	else if (!holding && inverted > straight && inverted >= need)
	{
		g_iPugSide[1] = TEAM_INFECTED;
		g_iPugSide[2] = TEAM_SURVIVOR;
	}
	if (g_iPugSide[1] != wasA)
	{
		PugDebug("orientation -> a=%s (straight=%d inverted=%d need=%d)",
			g_iPugSide[1] == TEAM_SURVIVOR ? "survivor" : "infected", straight, inverted, need);
	}

	// Blind vote: no rostered player is on survivor OR infected right now. That is
	// the map-transition window, where clients have reconnected and passed the
	// admin check (so the loop below sees them as rostered and in game) but the
	// engine has not yet put them on a side. g_iPugSide still holds the PREVIOUS
	// half's mapping, which is inverted for the new map, so enforcing it here
	// drags people to the wrong side until the next tick corrects it. Observed
	// 2026-09-06 19:48:41, one tick after the reconnect at 19:48:41.
	//
	// Declining is safe rather than deadlocky: a player on no team is exactly the
	// one we must not move, and once the engine assigns anyone the vote sees them
	// and enforcement resumes. Deliberately narrower than "wait for the vote to
	// reach need": with all rostered players auto-assigned to one side the joint
	// vote ties at straight == inverted, so gating on confirmation would stall
	// enforcement forever.
	// 0.3.49: watchers off the sides, whatever the vote says (the hook's backstop).
	SweepUnrostered();
	// Saferoom can have everyone in spec by design. Use the current
	// mapping (seeded on map change) to seat the first panel assignment.
	bool panel = Book_PanelLock();
	if (!panel && straight == 0 && inverted == 0) return Plugin_Continue;
	if (!TeamLockActive()) return Plugin_Continue;

	for (int c = 1; c <= MaxClients; c++)
	{
		int slot = g_iClientRoster[c];
		if (!IsClientInGame(c)) continue;
		if (Tourney_SlotOut(slot))
		{
			// Subbed out (pug-tourney.inc, Ruling 5): never placed, and taken off a side whenever they sit on one.
			int t = GetClientTeam(c);
			if (t == TEAM_SURVIVOR || t == TEAM_INFECTED) ChangeClientTeam(c, TEAM_SPEC);
			continue;
		}
		int pug = Book_LiveTeam(c, panel);
		if (pug == 0) continue;
		int want = g_iPugSide[pug];
		if (want == 0) continue;
		int have = GetClientTeam(c);
		if (panel && have == 0) continue;
		// Before the placement below, and before the "already on their side"
		// shortcut: a failing player on their side during ready-up is moved to
		// spectator in here, and one in spectator is never placed. Without
		// this the lock and lerptracker bounced a 100 ms player (match 199).
		if (RatesHold(c, have)) { g_iLockAttempts[c] = 0; continue; }
		if (have == want) { g_iLockAttempts[c] = 0; continue; }
		// A panel swap can start at 4v4. Vacate both wrong slots before
		// trying to take a full one. Waiting for room costs no retry.
		if (panel)
		{
			if (have != TEAM_SPEC)
			{
				ChangeClientTeam(c, TEAM_SPEC);
				have = TEAM_SPEC;
			}
			if (!Book_HasRoom(want)) continue;
		}
		if (g_iLockAttempts[c] >= LOCK_ATTEMPT_CAP)
		{
			PugDebug("lock giving up on %N after %d attempts (want %d, have %d)",
				c, LOCK_ATTEMPT_CAP, want, have);
			continue;
		}
		g_iLockAttempts[c]++;
		PugDebug("lock moving %N to %s (attempt %d)",
			c, want == TEAM_SURVIVOR ? "survivor" : "infected", g_iLockAttempts[c]);
		if (want == TEAM_SURVIVOR)
		{
			if (have == TEAM_INFECTED) ChangeClientTeam(c, TEAM_SPEC);
			FakeClientCommand(c, "sm_sur");
		}
		else FakeClientCommand(c, "sm_inf");
	}
	return Plugin_Continue;
}

// ---------- match flow ----------

/** Close the replay at level shutdown, which is the only moment the recorder
 *  can still shut down cleanly across a changelevel.
 *
 *  This forward runs before SourceMod frees the map's TIMER_FLAG_NO_MAPCHANGE
 *  timers, so g_hReplayTimer is still a live handle here and the file still
 *  gets its keyframe index and frame count. Doing it in OnMapStart instead
 *  would mean killing an already-freed timer, which throws; that is why
 *  OnMapStart's own belt-and-braces RplClose is ordered AFTER its
 *  g_bPendingFinalize failsafe rather than before it. */
public void OnMapEnd()
{
	RplClose();
	PhaseMapEnd();
	// Same trap as g_hReplayTimer above: g_hTeardown is also
	// TIMER_FLAG_NO_MAPCHANGE, and the handle is still valid here, before
	// SourceMod frees it. A teardown orphaned by someone else's changelevel
	// (not its own ForceChangeLevel) is correctly abandoned here rather than
	// left to KillTimer a freed handle on the next map's CancelTeardown().
	CancelTeardown();
	g_bSpecStaysWasOff = !SpecStaysLoaded();
}

/** l4d2_spec_stays_spec is loaded and running. */
static bool SpecStaysLoaded()
{
	Handle pl = FindPluginByFile("l4d2_spec_stays_spec.smx");
	return pl != null && GetPluginStatus(pl) == Plugin_Running;
}

/**
 * Re-assert the match password after the map's configs have run.
 *
 * The backend sets sv_password "pug_<token8>" and then changelevels, and that
 * changelevel destroys it: server.cfg re-execs on every map change, local.cfg
 * runs from it, and local.cfg execs secrets.cfg, which sets this box's standing
 * sv_password back. So the per-match password survived for about a second and
 * the site handed eight players a password the server had already discarded.
 * Caught on 2026-09-16 the first time anyone tried to join a backend-driven
 * match: "Bad password", every time, unrecoverably.
 *
 * It has to be re-asserted from here rather than from the backend, because
 * OnConfigsExecuted is the one hook that fires AFTER the file that clobbers it.
 * A backend retry would be racing a map load it cannot see the end of.
 *
 * Backend matches only. A self-started or auto-tracked match is a casual night
 * and must keep the standing password, not get a per-match one it never asked
 * for and that nobody has been told.
 */
public void OnConfigsExecuted()
{
	if (g_State == MS_None || g_State == MS_Ended) return;
	if (g_bSelfStarted) return;
	if (g_sToken[0] == '\0') return;

	// strcopy truncates to sizeof(dest) - 1, so this is the token's first 8
	// characters: the same slice the backend uses to build the password it
	// advertises on the site. The two must not drift.
	char tok8[9];
	strcopy(tok8, sizeof(tok8), g_sToken);
	ServerCommand("sv_password \"pug_%s\"", tok8);
	PugDebug("re-asserted sv_password after configs for match %d", g_iMatchId);
}

public void OnMapStart()
{
	ModCall_OnMapStart();
	StaffChat_OnMapStart();
	// Past the finale, FinalizeMap never runs (it lives behind the MS_Live
	// guard in Event_RoundEnd), so nothing else would advance the replay map
	// sequence and every post-finale map would reuse one ordinal and overwrite
	// the map before it. Advance it here instead. Deliberately MS_Ended only:
	// during a live match FinalizeMap owns this counter, and incrementing it
	// in both places would skip an ordinal on every map.
	// MS_None (standalone) and MS_Ended (past a finale) only. NOT MS_Pending:
	// a self-started match sits in Pending across the config's sm_restartmap,
	// and incrementing there would put the first map at ordinal 1 while
	// FinalizeMap still counts it as 0, so every replay would be off by one
	// against the map the backend recorded.
	if ((g_State == MS_None || g_State == MS_Ended) && g_sToken[0] != '\0') g_iRplMapSeq++;

	// Failsafe for the score-read/changelevel race: a 2nd-half round_end set
	// g_bPendingFinalize, but the map changed before FinalizeMap ran (e.g. the
	// delayed score-read retry chain (up to ~8s) was still in flight and got
	// silently dropped by TIMER_FLAG_NO_MAPCHANGE). Finalize now with whatever
	// half scores were accumulated so this map can never vanish from the record.
	// Must run before the per-map resets below and before the finale check, so
	// a finale-triggering MATCH_END totals include this map.
	//
	// This is the FIRST statement of the forward on purpose. RplClose below
	// can in principle throw, and an unwind before this line costs a map its
	// result: no replay problem is ever allowed to do that.
	bool lateFinalize = g_bPendingFinalize;
	if (g_bPendingFinalize) FinalizeMap();
	// FinishSecondHalf owns the stop-map check, and this failsafe bypasses it.
	// Without this, a campaign cut short keeps playing whenever the score read
	// loses its race with the changelevel (match 34, 2026-09-17).
	if (lateFinalize && g_State == MS_Live && g_sStopAfterMap[0] != '\0'
		&& StrEqual(g_sCurrentMap, g_sStopAfterMap, false))
		EndMatchNow("stop map done");

	// Belt and braces to OnMapEnd: a changelevel is not a round_end, and a
	// replay left open across one (e.g. the plugin was loaded mid-map, so no
	// OnMapEnd ran for it) would otherwise keep writing into a file whose
	// round is gone. Safe to call unconditionally; RplClose is a no-op when
	// nothing is open.
	RplClose();

	GetCurrentMap(g_sCurrentMap, sizeof(g_sCurrentMap));
	// A self-started match that is still waiting for its first go-live takes
	// its campaign from the map it will actually be played on. Without this,
	// !load_4v4p followed by a changelevel kept the OLD map as the campaign,
	// and the "campaign changed" check below ended the match the moment its
	// second map loaded (match 144, 2026-09-23: loaded on Dead Air, played on
	// I Hate Mountains, ended after one map).
	if (g_State == MS_Pending && g_bSelfStarted)
		strcopy(g_sCampaign, sizeof(g_sCampaign), g_sCurrentMap);
	int prevRound1Surv = g_iRound1SurvPug;
	g_iHalfScoreA = 0;
	g_iHalfScoreB = 0;
	g_bCurMapFiled = false;
	g_iRound1Logical = 0;
	g_iRound1SurvPug = 0;
	g_bRoundEnded = false;
	// Timer_ReadScore is NO_MAPCHANGE: a chain still pending died with the map.
	g_bScoreReadPending = false;
	// After g_sCurrentMap is set: reads the mission file holding this map.
	Gg_OnMapStart();
	DataFeeds_MapStart();
	g_bHalfWasLive = false;

	// New map of a running match: autorecord has just opened its own file for
	// this map, so replace it with a match-named one. Ordinal is g_iMapCount,
	// which FinalizeMap has already advanced for every completed map, so the
	// demo ordinal lines up with the map ordinal in the dump.
	// Auto-track: a different campaign loading is how a friend-group night
	// moves on (!cm to the next campaign after four maps). End the match with
	// what was played; the next go-live starts a new one. Self-started matches
	// keep their first map's name in g_sCampaign, which is what makes the
	// comparison possible. Before StartMatchDemo so no demo for the new
	// campaign is opened under the old token.
	if (g_State == MS_Live && g_cvAutoTrack.BoolValue && g_bSelfStarted
		&& !SameCampaign(g_sCurrentMap, g_sCampaign))
	{
		EndMatchNow("campaign changed");
	}

	// Campaign-minus-finale complete: freeze and report. Before StartMatchDemo,
	// like the campaign-change end above, so the finale never gets a match
	// demo of its own (each match used to list a 1 MB stub for it).
	//
	// A backend-supplied stop map owns the end of the match. Without this the
	// finale backstop would end a match the moment the finale loads, which is
	// the one map an admin asking to play the finale wants played and scored.
	// An empty g_sStopAfterMap can never equal a real map name, so every match
	// without a stop map takes this branch exactly as before.
	if (g_State == MS_Live && L4D_IsMissionFinalMap(true)
		&& !StrEqual(g_sCurrentMap, g_sStopAfterMap, false))
		EndMatchNow("finale loaded");

	if (g_State == MS_Pending || g_State == MS_Live) StartMatchDemo();

	// After the finale and campaign-change checks, which can end the match.
	SeedNewMapSides(prevRound1Surv);

	// pug_match.cfg unloads l4d2_spec_stays_spec because it fights the team
	// lock, but server_custom_convars.cfg leaves plugin loading unlocked on
	// every map, so SourceMod loads it straight back at each changelevel and
	// the unload only ever held for map 1. Keep it off for the rest of a match
	// that started with it off; the backend loads it back on release, so a
	// match that ends with it loaded stays that way. ServerCommand runs next
	// frame, long before anyone spawns; the balance scan below may still list
	// it, which the site ignores (balance/knobs.json "ignored").
	if ((g_State == MS_Pending || g_State == MS_Live) && g_bSpecStaysWasOff && SpecStaysLoaded())
		ServerCommand("sm plugins unload l4d2_spec_stays_spec.smx");

	BalanceScanStatic();
}

/** Fill the roster arrays from whoever is on a team right now, WITHOUT starting
 *  a match.
 *
 *  This is what lets standalone recording reuse the sampler unchanged: the frame
 *  writer already resolves players through g_iClientRoster and names the header's
 *  slot table from g_sRosterId, so populating those is the whole job.
 *
 *  Safe to do at MS_None because nothing else in this plugin acts on a roster
 *  while there is no tracked match. The team lock, the stat counters,
 *  EmitEvent and chat are each gated on match state, so none of them can
 *  observe what this writes. A real match overwrites all of it:
 *  Cmd_LoadPug calls ResetMatchState first, and Cmd_Match rebuilds the roster. */
void RplFillStandaloneRoster()
{
	for (int i = 0; i <= MAXPLAYERS; i++) g_iClientRoster[i] = -1;
	g_iRosterCount = 0;
	for (int i = 1; i <= MaxClients && g_iRosterCount < MAX_ROSTER; i++)
	{
		if (!IsClientInGame(i) || IsFakeClient(i)) continue;
		int team = GetClientTeam(i);
		if (team != TEAM_SURVIVOR && team != TEAM_INFECTED) continue;
		char id[32];
		// Unauthenticated clients simply go unrecorded, exactly as they go
		// unscored in a real match. Never a kick, never an error.
		if (!GetClientAuthId(i, AuthId_SteamID64, id, sizeof(id))) continue;
		int slot = g_iRosterCount++;
		strcopy(g_sRosterId[slot], 32, id);
		g_iRosterTeam[slot] = (team == TEAM_SURVIVOR) ? 1 : 2;
		g_iClientRoster[i] = slot;
	}
}

/** Roster watchdog, run once per live half. A rostered player starting a
 *  second consecutive half on the other pug team's side means the recorded
 *  roster no longer matches who is playing with whom. Scores still go to the
 *  right side (they follow the observed survivors), but stats, the site's
 *  team lists and the ratings follow the roster, so say so once, in chat and
 *  the error log, while the match is young enough to abort and redo. */
void CheckRosterMismatch()
{
	// Saferoom mentors can deliberately reassign players after go-live.
	if (Book_PanelLock()) return;
	if (g_iPugSide[1] == 0 || g_iPugSide[2] == 0) return;
	for (int c = 1; c <= MaxClients; c++)
	{
		int slot = g_iClientRoster[c];
		if (slot == -1 || !IsClientInGame(c) || Tourney_SlotOut(slot)) { continue; }
		int have = GetClientTeam(c);
		if (have != TEAM_SURVIVOR && have != TEAM_INFECTED) continue;
		if (have == g_iPugSide[g_iRosterTeam[slot]]) { g_iMismatchHalves[c] = 0; continue; }
		g_iMismatchHalves[c]++;
		if (g_iMismatchHalves[c] >= 2 && !g_bMismatchWarned)
		{
			g_bMismatchWarned = true;
			PrintToChatAll("[PUG] %N is playing on the other team from the recorded roster. Scores follow the real sides; stats and ratings follow the roster. Abort and reload if the teams changed.", c);
			LogError("[pug] roster mismatch: %N (slot %d, pug %s) has started two halves on the other side",
				c, slot, g_iRosterTeam[slot] == 1 ? "a" : "b");
		}
	}
}

/** Rotoblin ready-up go-live signal (global forward; fires even if we never call
 *  the readyup natives). First live round flips Pending -> Live. */
/** 0.3.49: l4dready's forward at the start of the go-live countdown, while
 *  ready-up is still on (sm_resetscores only works in ready-up). */
public void OnRoundIsLivePre()
{
	if (FreshTallyReset()) ServerCommand("sm_resetscores");
}

/** 0.3.49: a site-started game on a tournament box, with no carry and not
 *  resumed, starts l4dscores' tally from 0 to 0. l4dscores only clears its
 *  tally if the engine's campaign scores read 0 to 0 a tenth of a second
 *  after ClearTeamScores on a first map, which is a race; a series box plays
 *  game 2 without a restart, and twice on Draft Tourney #2 game 2 kept game
 *  1's totals, on the wrong teams, so l4dscores sent the wrong team out first
 *  on later maps. sm_resetscores (ResetCampaignScores + ResetRoundScores)
 *  clears the tally AND the shadow health-run tally, so !scoresalt stays
 *  whole; the sm_l4dscores_seed used for carry and resume marks it partial,
 *  which is only true there. First chapter, half 1 only: later the tally
 *  holds this game's own scores. Not a queue PUG (the box restarts before
 *  every match) and not a self-started game. */
bool FreshTallyReset()
{
	if (g_State != MS_Pending && g_State != MS_Live) return false;
	if (g_bSelfStarted || !TourneyOn() || g_bResumed || HasCarry()) return false;
	if (g_iMapCount != 0 || view_as<bool>(GameRules_GetProp("m_bInSecondHalfOfRound"))) return false;
	LogMessage("[pug] fresh match %d going live: l4dscores tally reset (sm_resetscores)", g_iMatchId);
	return true;
}

public void OnRoundIsLive()
{
	g_bHalfWasLive = true;

	// Auto-track (sm_pug_auto_track): nobody typed anything, a round of an
	// untracked campaign is going live with a full lobby, so this IS the match.
	if (g_cvAutoTrack.BoolValue && (g_State == MS_None || g_State == MS_Ended))
	{
		// Ended means a result the backend has not collected yet (it aborts the
		// plugin right after pulling the dump). Same campaign: leave it, this is
		// a replayed map or the finale. New campaign: the result must not block
		// the night, so log it in dump form and move on.
		bool blocked = (g_State == MS_Ended && SameCampaign(g_sCurrentMap, g_sCampaign));
		if (!blocked && HumansOnTeams() >= g_cvAutoMinPlayers.IntValue)
		{
			if (g_State == MS_Ended) LogUncollectedResult();
			// Auto-track adoption is a new match, so a kick armed by the match
			// that just ended must not fire into it. Only a backend-driven
			// match can have armed one (EndMatchNow skips the arming for
			// self-started matches), and that is exactly the case where the
			// window is real: people staying on the box after a website match
			// and simply playing on.
			CancelEndKick();
			CancelTeardown();
			ResetMatchState();
			// ResetMatchState clears g_bHalfWasLive, but we are INSIDE the go-live
			// forward: this half is live. Left false, Event_RoundEnd returned early
			// for half 1 of every auto-tracked match (no score, no ROUND_END, no
			// half-1 calibration), and half 2's read then failed for want of that
			// calibration, so map 1 stored 0 to 0 (matches 16 and 17, 2026-09-13).
			g_bHalfWasLive = true;
			g_bSelfStarted = true;
			g_iMatchId = 0;
			GenerateToken(g_sToken, sizeof(g_sToken));
			GetCurrentMap(g_sCurrentMap, sizeof(g_sCurrentMap));
			strcopy(g_sCampaign, sizeof(g_sCampaign), g_sCurrentMap);
			g_State = MS_Pending;
			int n = SnapshotRoster();
			EmitRosterBurst();
			StartMatchDemo();
			PugDebug("auto-track: match started token=%s roster=%d map=%s", g_sToken, n, g_sCurrentMap);
			PrintToChatAll("[PUG] Tracking this campaign: %d players.", n);
		}
	}

	if (g_State == MS_Pending && g_bSelfStarted && g_iRosterCount == 0)
	{
		// sm_pug_roster_at_live: the roster is whoever is on a side at this
		// moment, after any !mix that happened during ready-up.
		int n = SnapshotRoster();
		if (n == 0)
		{
			PrintToChatAll("[PUG] Nobody was on a team at go-live; the match is not tracked.");
			ResetMatchState();
			return;
		}
		EmitRosterBurst();
		PrintToChatAll("[PUG] Teams recorded: %d players.", n);
	}
	if (g_State == MS_Pending)
	{
		g_State = MS_Live;
		SampleSkillDetect();
		EmitPug("MATCH_START map=%s", g_sCurrentMap);
	}
	if (g_State == MS_Live) TankPlanGoLive();	// 0.3.48: who tanks which map, once per match

	// Plan T6 Ruling 7: a map restart after go-live clears l4dscores' tally on
	// a first map (L4D_OnClearTeamScores -> OnNewMission), so seed it again at
	// every half-1 go-live of the first chapter this instance plays. Half 1
	// only: l4dscores adds each half's round score to its tally at that half's
	// round_end, so a seed at half 2's go-live would wipe half 1's score.
	//
	// A fresh tournament game (no carry, not resumed) is not seeded: it is
	// cleared in OnRoundIsLivePre instead, see FreshTallyReset.
	if (g_State == MS_Live && (g_bResumed || HasCarry()))
	{
		if (g_iCarrySeedMaps == -1) g_iCarrySeedMaps = g_iMapCount;
		if (g_iMapCount == g_iCarrySeedMaps && !view_as<bool>(GameRules_GetProp("m_bInSecondHalfOfRound")))
			SeedL4dscoresTally();
	}
	// 0.3.49: the series score in chat at every first-half go-live of a later
	// game of a total-score series (sm_pug_series), so nobody has to ask.
	if (g_State == MS_Live && g_iSeriesGame >= 2 && !view_as<bool>(GameRules_GetProp("m_bInSecondHalfOfRound")))
		SeriesPrint(0);

	// readyup's go-live forward fires for every round on the box, PUG match or
	// not, so gate this on an actually-tracked match.
	if (g_State == MS_Live)
	{
		// Derived from the engine, never counted. This used to be g_iHalf++,
		// which walked past 2 whenever the go-live forward re-fired (an admin
		// restarting a live round mid-half is enough). The backend accepts
		// only half 1 or 2, so from that point on the map's ROUND_START and
		// ROUND_END were dropped AND every EVENT carried half=-1, the sentinel
		// for "no round timing", silently poisoning the rest of the timeline.
		// m_bInSecondHalfOfRound is the same property Event_RoundEnd already
		// trusts for the `second` flag that drives FinalizeMap, so reading it
		// here makes the round row's half agree with it by construction.
		g_iHalf = view_as<bool>(GameRules_GetProp("m_bInSecondHalfOfRound")) ? 2 : 1;
		g_fRoundLiveAt = GetGameTime();
		// Where this half starts in the match demo, so the site can turn any
		// moment of the replay (t_ms) into a demo_gototick target. Absent when
		// this plugin did not open the demo, e.g. pug_record_demos 0.
		g_iRoundDemoTick = DemoTickNow();
		DemoShiftReset();
		char demo[320];
		DemoTickArgs(demo, sizeof(demo));
		char surv[2];
		SurvPugTeam(surv, sizeof(surv));
		// An empty side means the orientation mapping has not settled. Emit
		// the line WITHOUT surv= rather than guessing "a": ROUND_END is one UDP
		// datagram with no retransmit, so a guess here survives as a fabricated
		// side marked reliable whenever that datagram is lost. The backend
		// accepts a sideless ROUND_START, records the round unreliable, and
		// promotes it when ROUND_END supplies the real side. The line still
		// goes out so the round keeps a started_at, which every event's t is
		// measured against.
		if (surv[0] == '\0') EmitPug("ROUND_START map=%s half=%d%s", g_sCurrentMap, g_iHalf, demo);
		else EmitPug("ROUND_START map=%s half=%d surv=%s%s", g_sCurrentMap, g_iHalf, surv, demo);

		EmitBalance();
		RoundStatsBegin();
		g_fTankSpawnedAt = 0.0;    // a tank from the half before is never this half's
		g_iTankPasses = 0;
		g_iTanksInWindow = 0;
		WitchRecapReset();
		DataFeeds_RoundLive();

		RosterLateJoiners();
		CheckRosterMismatch();
		RplOpen();
		Tourney_OnRoundLive();
	}
	else if (g_State == MS_None && g_cvReplayStandalone.BoolValue)
	{
		// A round went live with no tracked match: a !mix night, a scrim,
		// anything that readyup drives without this plugin being told about
		// it. Record it anyway. Nothing here emits to the backend, creates a
		// match, or changes g_State, so the plugin stays exactly as inert as
		// it was; the only product is a file on disk.
		//
		// A fresh session token per CAMPAIGN, so a night's files group into
		// campaign-sized units instead of accumulating under one token for
		// thirty maps. g_iRplMapSeq restarts with it, so ordinals read as
		// chapter numbers within the campaign.
		//
		// L4D_IsFirstMapInScenario is registered optional by left4dhooks, and
		// calling an unbound native throws. A throw here would unwind the
		// go-live forward, which is the one place in this plugin that must
		// never fail, so it is feature-checked rather than trusted. Absent, the
		// session simply keeps its existing token, which is the old behaviour.
		GetCurrentMap(g_sCurrentMap, sizeof(g_sCurrentMap));
		bool firstMap = GetFeatureStatus(FeatureType_Native, "L4D_IsFirstMapInScenario") == FeatureStatus_Available
			&& L4D_IsFirstMapInScenario();
		if (g_sToken[0] == '\0' || (firstMap && !g_bRplFirstMapSeen))
		{
			GenerateToken(g_sToken, sizeof(g_sToken));
			g_iRplMapSeq = 0;
			PugDebug("replay: new standalone session %s on %s", g_sToken, g_sCurrentMap);
		}
		g_bRplFirstMapSeen = firstMap;
		RplFillStandaloneRoster();
		g_iHalf = view_as<bool>(GameRules_GetProp("m_bInSecondHalfOfRound")) ? 2 : 1;
		g_fRoundLiveAt = GetGameTime();
		RplOpen();
	}
	else if (g_State == MS_Ended && g_cvReplayAfterEnd.BoolValue)
	{
		// Recording only, past the finale. Deliberately emits NO ROUND_START
		// and touches no score, side or roster state: the match result has
		// already been reported and a late round row would corrupt a record
		// the backend considers final. The only things set are the two values
		// the recorder itself needs, the half and the round's time origin that
		// every frame's t_ms is measured from.
		g_iHalf = view_as<bool>(GameRules_GetProp("m_bInSecondHalfOfRound")) ? 2 : 1;
		g_fRoundLiveAt = GetGameTime();
		RplOpen();
	}
}

public void Event_RoundStart(Event event, const char[] name, bool dontBroadcast)
{
	g_bRoundEnded = false;
	g_bHalfWasLive = false;
	for (int i = 0; i <= MAXPLAYERS; i++)
	{
		g_iLockAttempts[i] = 0;
		g_iLastHealth[i] = 0;
		g_iPinnedBy[i] = 0;
		ClearPinRelease(i);
	}
	// A candidate cannot outlive the round it was set in: the pins it was
	// built from are being cleared on the line above.
	QuadReset();
	// Anything still pending belongs to the round that just finished and has
	// already been flushed by Event_RoundEnd. Dropping it here rather than
	// carrying it forward keeps a stale pair from being stamped with the new
	// round's clock.
	ClearFriendlyFire();
}

/** End-of-half scoring.
 *
 *  Primary path: read the score SYNCHRONOUSLY, right here in the round_end
 *  handler. l4dscores.sp reads GetTeamRoundScore synchronously in its own
 *  round_end handler, and our Post hook runs after its Pre-hook recompute, so
 *  the score is normally already final by the time we get here. This avoids
 *  racing a changelevel against the delayed retry chain below (that chain used
 *  TIMER_FLAG_NO_MAPCHANGE, so a race could silently drop the last map's score
 *  before the finale. See g_bPendingFinalize / the OnMapStart failsafe for the
 *  backstop if this synchronous read genuinely isn't ready yet).
 *
 *  Fallback path: only if the sync read returns -1, fall back to the delayed
 *  0.0s+2.0s retry chain (versus map transitions take ~10s; safe) with up to 3
 *  retries while the score reads -1.
 *
 *  Self-calibration (avoids the logical-team relabeling trap, see plan header):
 *  at half-1 end exactly one logical team has played, so its score != -1.
 *  that index IS the half-1 survivor team. Half 2's survivors are the other. */
public void Event_RoundEnd(Event event, const char[] name, bool dontBroadcast)
{
	if (g_State != MS_Live || g_bRoundEnded || !g_bHalfWasLive)
	{
		// Recording past the finale: no scoring happens here, but the file
		// still has to be closed so it gets its keyframe index and frame
		// count rather than being left in the never-closed state.
		if (g_State != MS_Live && g_hReplay != null)
		{
			g_fRoundLiveAt = 0.0;
			RplClose();
		}
		return;
	}
	// Settle a pending quad FIRST, while StatsActive() is still true. It used
	// to be settled in EmitRoundEnd, which runs after the latch below, so
	// AddStat's StatsActive() gate threw every confirmed quad away: from the
	// round-end rewrite (836dfec, 2026-09-18) to this fix, not one quad cap
	// or times_quadded was recorded on any server. It must also precede
	// EmitRoundStats, so the quad lands in this round's ROUND_STAT delta.
	QuadSettle();
	// The same window for a tank still up at round end (a wipe, or the
	// survivors made it past it): its recap goes out while StatsActive().
	TankRecapRoundEnd();
	g_bRoundEnded = true;
	bool second = view_as<bool>(GameRules_GetProp("m_bInSecondHalfOfRound"));
	int survPug = ObserveSurvivorPugTeam();
	if (second) g_bPendingFinalize = true;

	// Captured now, not re-derived in the timer: the next half's go-live
	// rewrites g_iHalf and the team lock timer can flip g_iPugSide before
	// Timer_ReadScore's retry chain (2-8s out) ever fires. See EmitRoundEnd.
	int half = g_iHalf;
	EmitRoundStats(half);
	DataFeeds_RoundEnd(half);
	char survEnd[2];
	SurvSideOf(survPug, survEnd, sizeof(survEnd));
	// Captured here for the same reason as half and survEnd: by the time the
	// retry chain runs, the next half may already have a living survivor team.
	int alive = CountAliveSurvivors();

	// Flush here, while this round's clock is still valid: g_iHalf still names
	// this half and EmitRoundEnd has not yet zeroed g_fRoundLiveAt. Left to
	// the periodic sweep, the last burst of a round would be stamped t=-1.
	FlushFriendlyFire();

	if (second) CaptureNextMapOrder(survPug);

	// Health-run mode and its hr2 total, read now while l4dscores holds them.
	RealScore_CaptureHalf();
	int score = TryReadRoundScore(second);
	if (score >= 0)
	{
		score = RealScore_Settle(half, score);
		AttributeScore(survPug, score, second);

		// The survivor team's own score for this half. g_iHalfScoreA/B are
		// already the per-half accumulators.
		int mine = (survEnd[0] != '\0') ? (StrEqual(survEnd, "a") ? g_iHalfScoreA : g_iHalfScoreB) : 0;
		EmitRoundEnd(half, survEnd, mine, alive);
		EmitRoundParts(half, score);

		// Shadow alt half: read after the real round-end work, so a fault in
		// the cross-plugin native cannot cost the real score.
		AltScore_Capture(half, survEnd);
		AltScore_SendPending();
		if (second) FinishSecondHalf();
		return;
	}

	g_bScoreReadPending = true;
	DataPack pack;
	CreateDataTimer(2.0, Timer_ReadScore, pack, TIMER_FLAG_NO_MAPCHANGE);
	pack.WriteCell(second ? 1 : 0);
	pack.WriteCell(survPug);
	pack.WriteCell(0); // retry counter
	pack.WriteCell(half);
	pack.WriteCell(alive);
	pack.WriteString(survEnd);
	// Shadow alt half, last: read now, in this frame, because l4dscores clears
	// it at the next round_start, which can come before Timer_ReadScore sends
	// it. After the retry timer exists, so a fault here cannot cost the real
	// score.
	AltScore_Capture(half, survEnd);
}

/** 0.3.51: the parts the engine computed this half's round score from, read
 *  in the same frame as the score itself (TryReadRoundScore succeeded just
 *  before, after l4dscores' round_end Pre pass), so the site can recompute it
 *  (src/scoreCheck.ts, versusRoundScore):
 *
 *    ROUND_PARTS map=<map> half=<h> score=<raw half score> comp=<n> dist=<n>
 *                hb=<n> mult=<n> mapmult=<x.xxxx>|unknown [mapbits=<int>] rule=std
 *
 *  CTerrorGameRules::RecomputeTeamScores scores
 *      ceil(float((m_iVersusCompletion + m_iVersusHealthBonus)
 *                 x (m_iVersusSurvivalMultiplier, when not 0) x VersusModifier))
 *  and those three are netprops it writes in the same call as the score.
 *  m_flMapVersusScoreMultiplier is not networked: the engine reads it from the
 *  mission file's VersusModifier with KeyValues::GetFloat, which is exactly
 *  how !gg's loader reads it (pug-gg.inc; l4dscores reads the same key but has
 *  no native for it). mapbits= is that float's bit pattern so the site can
 *  redo the float rounding exactly; mapmult=unknown (and no mapbits) when the
 *  map is in no mission file or two files disagree. score= is the raw number
 *  read for this half, never the running total ROUND_END carries. rule=std
 *  names that formula. 0.3.53: on a health-run map (l4d_score_mode 1) it is
 *  rule=hr2 stock=<n> instead (stock= absent when l4dscores cannot give it):
 *  score= is the hr2 total, the parts stay the engine's stock netprops and
 *  stock= is what they scored, and the site checks score= against the half's
 *  ALT_ROUND instead of the formula. 0.3.54: in mode 1 the four parts are
 *  Score_GetStockParts' (the engine's own stock numbers, which l4dscores keeps
 *  when the board shows the team health % in the health bonus netprop), the
 *  netprops when l4dscores lacks it. One UDP datagram, not
 *  match-critical: a lost one costs only the check. */
void EmitRoundParts(int half, int score)
{
	int comp = GameRules_GetProp("m_iVersusCompletion");
	int dist = GameRules_GetProp("m_iVersusDistance");
	int hb = GameRules_GetProp("m_iVersusHealthBonus");
	int mult = GameRules_GetProp("m_iVersusSurvivalMultiplier");
	// 0.3.54: in mode 1 the health bonus netprop can hold the team health %
	// (l4d_score_board_health), so the parts come from l4dscores' own copy of
	// the engine's stock breakdown when it has one.
	RealScore_StockParts(comp, dist, hb, mult);
	char mm[64];
	float f;
	if (Gg_CurrentModifier(f))
	{
		// +0.00005 only for the display value: SourcePawn truncates.
		Format(mm, sizeof(mm), "mapmult=%.4f mapbits=%d", f + 0.00005, view_as<int>(f));
	}
	else strcopy(mm, sizeof(mm), "mapmult=unknown");
	char rule[40];
	RealScore_PartsTail(rule, sizeof(rule));
	EmitPug("ROUND_PARTS map=%s half=%d score=%d comp=%d dist=%d hb=%d mult=%d %s%s",
		g_sCurrentMap, half, score, comp, dist, hb, mult, mm, rule);
}

/** One read attempt of the current half's survivor round score. Returns the
 *  score (>=0), or -1 if the engine hasn't written it yet. Shared by the
 *  synchronous primary path (Event_RoundEnd) and the delayed retry chain
 *  (Timer_ReadScore) so the calibration logic lives in exactly one place. */
int TryReadRoundScore(bool second)
{
	int survLogical;
	if (!second)
	{
		int s1 = L4D_GetTeamScore(1, false);
		int s2 = L4D_GetTeamScore(2, false);
		if (s1 != -1 && s2 != -1)
		{
			// Should be impossible per the plan's self-calibration design (exactly
			// one logical team has played by half-1 end), so surface it on staging.
			LogError("[pug] half-1 calibration: both logical teams have scores (s1=%d s2=%d)", s1, s2);
		}
		survLogical = (s1 != -1) ? 1 : (s2 != -1) ? 2 : 0;
		if (survLogical != 0) g_iRound1Logical = survLogical;
	}
	else
	{
		survLogical = (g_iRound1Logical != 0) ? (3 - g_iRound1Logical) : 0;
		// No half-1 calibration (the match started mid-map, or half 1's read
		// failed): ask the engine directly. Logical team 1 begins as survivors
		// and the sides swap for half 2, so the flipped flag names them.
		if (survLogical == 0)
		{
			survLogical = view_as<bool>(GameRules_GetProp("m_bAreTeamsFlipped")) ? 2 : 1;
			LogError("[pug] half-2 score read without half-1 calibration; using m_bAreTeamsFlipped (logical %d)", survLogical);
		}
	}
	int score = (survLogical != 0) ? L4D_GetTeamScore(survLogical, false) : -1;
	if (survLogical != 0) g_iLastSurvLogical = survLogical;
	PugDebug("score read half=%d logical=%d score=%d (round1Logical=%d)",
		second ? 2 : 1, survLogical, score, g_iRound1Logical);
	return score;
}

/** Credit a read round score to the observed pug team's half accumulator.
 *
 *  Observation stays primary; that is the locked design decision (plan 2b,
 *  decision 1): credit whoever is actually standing on the survivor side, never
 *  a predicted flip. But ObserveSurvivorPugTeam() returns 0 whenever it cannot
 *  see, which happens two ways: nobody rostered is on survivors (short-handed,
 *  or solo testing), or the count is tied because the team-lock timer is
 *  mid-move at round_end. Both silently discarded the round. A half-2 score of
 *  50 vanished exactly this way on 2026-09-06.
 *
 *  Last-resort fallback, half 2 only: in versus the teams swap sides between
 *  the halves of one map, so half 2's survivors are whichever pug team was NOT
 *  survivors in half 1 of this same map. That is a rule of the game mode rather
 *  than a guess, and it is scoped inside one map (reset in OnMapStart next to
 *  g_iRound1Logical), so it never re-opens the cross-map logical-team
 *  relabeling problem decision 1 was defending against.
 *
 *  Deliberately LogError, not PugDebug: in a real 4v4 the observation path
 *  should always see four survivors, so this firing means something is wrong
 *  and it should be loud even with sm_pug_debug 0. */
void AttributeScore(int survPug, int score, bool second)
{
	if (!second && survPug != 0) g_iRound1SurvPug = survPug;
	else if (second && survPug == 0 && g_iRound1SurvPug != 0)
	{
		survPug = 3 - g_iRound1SurvPug;
		LogError("[pug] half-2 score %d unobserved, attributing to pug team %s by half-1 inversion",
			score, survPug == 1 ? "a" : "b");
	}

	// Logical-team mapping: learned from every decisive observation, spent on
	// the ones that are not. The engine keeps a player's logical team across
	// maps and halves (sm_swap and friends move people BETWEEN logical teams,
	// which is exactly what an observation then re-learns), so this is the
	// same fact the vote measures, remembered.
	if (survPug != 0 && g_iLastSurvLogical != 0)
	{
		int learned = (survPug == 1) ? g_iLastSurvLogical : 3 - g_iLastSurvLogical;
		if (g_iLogicalOfPugA != 0 && g_iLogicalOfPugA != learned)
		{
			PugDebug("logical-team mapping changed: pug a was logical %d, now %d", g_iLogicalOfPugA, learned);
		}
		g_iLogicalOfPugA = learned;
	}
	else if (survPug == 0 && g_iLogicalOfPugA != 0 && g_iLastSurvLogical != 0)
	{
		survPug = (g_iLastSurvLogical == g_iLogicalOfPugA) ? 1 : 2;
		LogError("[pug] round score %d attributed to pug team %s by logical-team mapping (vote tied or empty)",
			score, survPug == 1 ? "a" : "b");
		if (!second) g_iRound1SurvPug = survPug;
	}

	if (survPug == 1) { g_iHalfScoreA += score; PugDebug("credit %d to pug team a (half total %d)", score, g_iHalfScoreA); }
	else if (survPug == 2) { g_iHalfScoreB += score; PugDebug("credit %d to pug team b (half total %d)", score, g_iHalfScoreB); }
	else LogError("[pug] round score %d unattributable: no rostered survivors observed", score);
}

/** Which pug team currently holds the survivor side, by majority of rostered
 *  in-game players. 0 if unknown (no rostered survivors visible). */
int ObserveSurvivorPugTeam()
{
	bool panel = Book_PanelLock();
	int count[3];
	for (int c = 1; c <= MaxClients; c++)
	{
		if (!IsClientInGame(c) || GetClientTeam(c) != TEAM_SURVIVOR) continue;
		int pug = Book_LiveTeam(c, panel);
		if (pug != 0) count[pug]++;
	}
	if (count[1] > count[2]) return 1;
	if (count[2] > count[1]) return 2;
	return 0;
}

public Action Timer_ReadScore(Handle timer, DataPack pack)
{
	pack.Reset();
	bool second = pack.ReadCell() != 0;
	int survPug = pack.ReadCell();
	int attempt = pack.ReadCell();
	int half = pack.ReadCell();
	int alive = pack.ReadCell();
	char survEnd[2];
	pack.ReadString(survEnd, sizeof(survEnd));
	if (g_State != MS_Live) { g_bScoreReadPending = false; return Plugin_Stop; }

	int score = TryReadRoundScore(second);
	if (score < 0)
	{
		if (attempt < 3)
		{
			DataPack retry;
			CreateDataTimer(2.0, Timer_ReadScore, retry, TIMER_FLAG_NO_MAPCHANGE);
			retry.WriteCell(second ? 1 : 0);
			retry.WriteCell(survPug);
			retry.WriteCell(attempt + 1);
			retry.WriteCell(half);
			retry.WriteCell(alive);
			retry.WriteString(survEnd);
		}
		else
		{
			LogError("[pug] could not read round score after retries (half %d)", second ? 2 : 1);
			g_bScoreReadPending = false;
			// Finalize now (prompt MAP_RESULT) if the map hasn't changed yet.
			// If it HAS already changed, this TIMER_FLAG_NO_MAPCHANGE timer never
			// runs at all. g_bPendingFinalize is still set in that case, so the
			// OnMapStart failsafe finalizes with whatever was accumulated,
			// guaranteeing the map is recorded either way.
			//
			// Emit ROUND_END anyway, with score=-1: the side is real and worth
			// recording, the score is unknown. The backend stores the round
			// unreliable and the site says "not recorded". This used to send
			// the half accumulator, which is 0 here, and 0 looked like a real
			// result (matches 16 and 17, 2026-09-13).
			// alive is still carried even though the score is unknown: the two
			// readings are independent, and a round whose score never landed
			// still tells us truthfully whether anyone survived it.
			EmitRoundEnd(half, survEnd, -1, alive);
			AltScore_SendPending();
			if (second) FinishSecondHalf();
		}
		return Plugin_Stop;
	}

	score = RealScore_Settle(half, score);
	AttributeScore(survPug, score, second);
	g_bScoreReadPending = false;
	int mine = (survEnd[0] != '\0') ? (StrEqual(survEnd, "a") ? g_iHalfScoreA : g_iHalfScoreB) : 0;
	EmitRoundEnd(half, survEnd, mine, alive);
	EmitRoundParts(half, score);
	AltScore_SendPending();
	if (second) FinishSecondHalf();
	return Plugin_Stop;
}

/** A map's second half has been scored at round_end: record the map, and end
 *  the match if the next map is the finale.
 *
 *  The finale is never scored, so the match is over the moment the map before
 *  it finishes. Ending here instead of when the finale loads puts the result
 *  kick on screen before the map 5 load, not after it, and lets the backend's
 *  rcon land before srcds starts the changelevel. OnMapStart's finale check
 *  stays as the backstop if this misses.
 *
 *  Every round_end scoring path must come through here. The first version put
 *  the check in the retry timer only, which runs just when the synchronous
 *  score read fails, so match 34 (2026-09-17) never reached it. Not called from
 *  the OnMapStart failsafe or EndMatchNow: by then the map has changed or the
 *  match is already ending. */
void FinishSecondHalf()
{
	// Copied rather than compared against g_sCurrentMap directly below: defensive
	// against FinalizeMap ever growing a reason to write that global. It only
	// reads it today, so this local is not load bearing, but the stop-map
	// comparison should not have to be re-audited if that ever changes.
	char justPlayed[64];
	strcopy(justPlayed, sizeof(justPlayed), g_sCurrentMap);

	FinalizeMap();
	if (g_State != MS_Live) return;

	// A backend-supplied stop map wins outright. It is the whole point of the
	// argument: it can name the finale, which NextMapIsFinale() can never
	// report because chapter == chapters - 1 is false on the last chapter.
	if (g_sStopAfterMap[0] != '\0')
	{
		// Same per-map instrumentation NextMapIsFinale() carries below, kept alive
		// on this branch: once a backend stop map exists, NextMapIsFinale() never
		// runs, and this line is the only way an operator sees per-map progress or
		// notices the backend's chapter count disagreeing with the game's.
		LogMessage("[pug] half-2 end on %s: stop map %s, maps scored %d",
			justPlayed, g_sStopAfterMap, g_iMapCount);
		if (StrEqual(justPlayed, g_sStopAfterMap, false)) EndMatchNow("stop map done");
		return;
	}

	if (NextMapIsFinale()) EndMatchNow("last scored map done");
}

/** True when the map that just finished is the one right before the finale.
 *
 *  left4dhooks 1.168 on L4D1 reads the chapter from the director and counts
 *  the mode's maps from the mission file. Both are sanity checked, because a
 *  bad read here ends a live match early: anything implausible answers false
 *  and leaves the finale-loaded path to end it as before. Logged either way so
 *  the values can be checked against a real night. */
bool NextMapIsFinale()
{
	int chapter = L4D_GetCurrentChapter();
	int chapters = L4D_GetMaxChapters();
	LogMessage("[pug] half-2 end on %s: chapter %d of %d, maps scored %d",
		g_sCurrentMap, chapter, chapters, g_iMapCount);
	if (chapters < 3 || chapter < 2 || chapter >= chapters) return false;
	return chapter == chapters - 1;
}

void FinalizeMap()
{
	g_bPendingFinalize = false;
	// Advanced BEFORE the MAX_MAPS guard below, and never capped, so replay
	// filenames keep getting fresh ordinals after the score table stops
	// growing. Below the cap this stays equal to g_iMapCount.
	g_iRplMapSeq++;
	if (g_iMapCount >= MAX_MAPS) return;
	g_bCurMapFiled = true;
	strcopy(g_sMapName[g_iMapCount], 64, g_sCurrentMap);
	g_iMapScoreA[g_iMapCount] = g_iHalfScoreA;
	g_iMapScoreB[g_iMapCount] = g_iHalfScoreB;
	g_iMapCount++;
	// The core counters and the full skill set for this map's live snapshot,
	// before MAP_RESULT so the backend's end-of-map snapshot (taken on
	// MAP_RESULT) already holds them as they stood at the end of the map.
	EmitCoreLive();
	EmitSkillLive();
	// No g_iHalf reset here any more. It was needed while the half was a
	// counter that had to restart at each map; it is now read from
	// m_bInSecondHalfOfRound every time a half goes live, so zeroing it would
	// only create a window where events carry half=0.
	EmitPug("MAP_RESULT map=%s a=%d b=%d", g_sCurrentMap, g_iHalfScoreA, g_iHalfScoreB);
	EmitScoreCheck();
}

/** 0.3.50: what the "[pug] map %s end:" log line only logged, sent so the site
 *  can alert staff when the score keepers disagree (src/scoreCheck.ts).
 *
 *    SCORE_CHECK map=<map> pug=<a>,<b> l4dscores=<a>,<b> engine=<x>,<y>
 *                engine_map=pug|slot carry=<a>,<b> first=<a|b>
 *
 *  pug= is this plugin's totals including this map plus any carried game-1
 *  score, which is what l4dscores' tally is seeded with (SeedL4dscoresTally),
 *  so the two compare like for like. l4dscores= is its campaign pair from
 *  CaptureNextMapOrder in pug-team order. engine= is L4D_GetTeamScore(n, true),
 *  read now: in pug-team order (engine_map=pug) when the logical-team mapping
 *  has been learned (g_iLogicalOfPugA), otherwise as logical team 1, 2
 *  (engine_map=slot). That mapping is the same thing that went wrong in match
 *  1193, so the site only reports the engine pair, never alerts on it alone.
 *  first= is the pug team l4dscores will send out first on the next map. */
void EmitScoreCheck()
{
	if (g_sScoreCheckMap[0] == '\0' || !StrEqual(g_sScoreCheckMap, g_sCurrentMap)) return;
	g_sScoreCheckMap[0] = '\0';
	int a, b;
	TotalScores(a, b);
	a += g_iCarryA;
	b += g_iCarryB;
	int e1 = L4D_GetTeamScore(1, true);
	int e2 = L4D_GetTeamScore(2, true);
	bool mapped = (g_iLogicalOfPugA == 1 || g_iLogicalOfPugA == 2);
	int ex = (mapped && g_iLogicalOfPugA == 2) ? e2 : e1;
	int ey = (mapped && g_iLogicalOfPugA == 2) ? e1 : e2;
	EmitPug("SCORE_CHECK map=%s pug=%d,%d l4dscores=%d,%d engine=%d,%d engine_map=%s carry=%d,%d first=%s",
		g_sCurrentMap, a, b, g_iScoreCheckL4dsA, g_iScoreCheckL4dsB, ex, ey, mapped ? "pug" : "slot",
		g_iCarryA, g_iCarryB, g_iNextFirstL4ds == 1 ? "a" : g_iNextFirstL4ds == 2 ? "b" : "none");
}

void TotalScores(int &a, int &b)
{
	a = 0;
	b = 0;
	for (int i = 0; i < g_iMapCount; i++)
	{
		a += g_iMapScoreA[i];
		b += g_iMapScoreB[i];
	}
}

/** A resumed match goes live on a fresh srcds whose l4dscores tally is 0-0,
 *  and that tally decides who survives first on the next map. Seed it with
 *  the real totals of whichever pug team is on survivors right now (counted
 *  from the rostered players actually standing there). Game 2 of a best of 2
 *  that carries the score (plan T6, sm_pug_carry) adds game 1's totals, so a
 *  fresh game 2 is seeded the same way. l4dscores 8.5.9-riverside3 has the
 *  command; an older one ignores it, logged. */
void SeedL4dscoresTally()
{
	int onSurv[3];
	for (int c = 1; c <= MaxClients; c++)
	{
		if (!IsClientInGame(c) || GetClientTeam(c) != TEAM_SURVIVOR) continue;
		int r = g_iClientRoster[c];
		if (r >= 0) onSurv[g_iRosterTeam[r]]++;
	}
	int survPug = (onSurv[2] > onSurv[1]) ? 2 : 1;
	int a, b;
	TotalScores(a, b);
	a += g_iCarryA;
	b += g_iCarryB;
	int surv = (survPug == 1) ? a : b;
	int inf = (survPug == 1) ? b : a;
	ServerCommand("sm_l4dscores_seed %d %d %d", surv, inf, g_iMapCount + 1);
	LogMessage("[pug] %s match %d live: l4dscores seeded survivors=%d infected=%d (pug team %s on survivors, carry a=%d b=%d)",
		g_bResumed ? "resumed" : "carried", g_iMatchId, surv, inf, survPug == 1 ? "a" : "b", g_iCarryA, g_iCarryB);
}

void WinnerOf(int a, int b, char[] out, int maxlen)
{
	if (a > b) strcopy(out, maxlen, "a");
	else if (b > a) strcopy(out, maxlen, "b");
	else strcopy(out, maxlen, "draw");
}

// ---------- stats (l4dcompstats.sp port, core five, keyed by roster slot) ----------

bool StatsActive()
{
	return g_State == MS_Live && !g_bRoundEnded && !InReadyUp();
}

bool IsSurvivorClient(int client)
{
	return client > 0 && client <= MaxClients && IsClientInGame(client) && GetClientTeam(client) == TEAM_SURVIVOR;
}

bool IsInfectedClient(int client)
{
	return client > 0 && client <= MaxClients && IsClientInGame(client) && GetClientTeam(client) == TEAM_INFECTED;
}

bool IsTankClient(int client)
{
	return IsInfectedClient(client) && GetEntProp(client, Prop_Send, "m_zombieClass") == ZC_TANK;
}

public void Event_PlayerHurt(Event event, const char[] name, bool dontBroadcast)
{
	if (!StatsActive()) return;
	int victim = GetClientOfUserId(event.GetInt("userid"));
	int attacker = GetClientOfUserId(event.GetInt("attacker"));
	if (attacker <= 0 || attacker > MaxClients) return;
	int damage = event.GetInt("dmg_health");
	if (damage <= 0) return;

	// Infected-side capture MUST sit above the survivor-only guard: this handler
	// used to return at line 810 for any non-survivor attacker, which is why
	// nothing has ever recorded the infected half of a match. An infected
	// attacker contributes nothing to the survivor stats below, so return here.
	if (IsInfectedClient(attacker) && !IsFakeClient(attacker) && IsSurvivorClient(victim))
	{
		AddStat(attacker, PS_DamageAsSi, damage);
		DataFeeds_SiHit(attacker, victim, damage);

		int zc = GetEntProp(attacker, Prop_Send, "m_zombieClass");

		// The same damage, split by what it actually ate. Damage to a survivor
		// already down only drains a bleedout pool, runs into the thousands and
		// says nothing about the play; damage to one still standing is the real
		// output. Both are recorded rather than the first being discarded, so
		// that the parts sum to damage_as_si exactly:
		//
		//   dmg_as_hunter + dmg_as_smoker + dmg_as_boomer + dmg_as_tank
		//     + dmg_to_incapped == damage_as_si
		//
		// That invariant is the point of keeping boomer, whose direct damage is
		// otherwise negligible: a drifting total means a class going
		// unaccounted, which is checkable rather than merely hoped for.
		if (GetEntProp(victim, Prop_Send, "m_isIncapacitated") != 0)
		{
			AddStat(attacker, PS_DmgToIncapped, damage);
		}
		else
		{
			switch (zc)
			{
				case ZC_HUNTER: AddStat(attacker, PS_DmgAsHunter, damage);
				case ZC_SMOKER: AddStat(attacker, PS_DmgAsSmoker, damage);
				case ZC_BOOMER: AddStat(attacker, PS_DmgAsBoomer, damage);
				case ZC_TANK:   AddStat(attacker, PS_DmgAsTank, damage);
			}
		}

		if (zc == ZC_TANK)
		{
			char wpn[32];
			event.GetString("weapon", wpn, sizeof(wpn));
			if (StrEqual(wpn, "tank_claw")) AddStat(attacker, PS_TankPunches);
		}
		return;
	}

	// Restores the behaviour the original line-810 guard had for every path below.
	if (!IsSurvivorClient(attacker)) return;

	// Tank damage stays out of sidmg on purpose: the compstats convention exists so
	// tank damage does not distort survivor damage totals. But the hook already runs
	// for tanks and the existing siVictim check just discards it, so route it to its
	// own key instead of dropping it.
	if (IsInfectedClient(victim) && GetEntProp(victim, Prop_Send, "m_zombieClass") == ZC_TANK)
	{
		AddStat(attacker, PS_TankDamage, damage);
		char wpnT[32];
		event.GetString("weapon", wpnT, sizeof(wpnT));
		RoundWpnAdd(attacker, wpnT, WS_TankDmg, damage);
	}

	// SI damage: player-controlled smoker/boomer/hunter. Tank excluded
	// (compstats convention). Overkill remainder is granted on player_death.
	bool siVictim = IsInfectedClient(victim) && !IsFakeClient(victim)
		&& GetEntProp(victim, Prop_Send, "m_zombieClass") != ZC_TANK;
	int remaining = siVictim ? event.GetInt("health") : 0;
	if (siVictim && remaining > 0)
	{
		// Track remaining health for the death-time overkill-remainder credit for
		// ANY survivor attacker (rostered or not), not just the one we're about
		// to credit stats to below. If un-rostered/bot damage were skipped here,
		// g_iLastHealth would go stale (too high) and inflate the remainder later
		// credited to whichever rostered player actually lands the kill.
		g_iLastHealth[victim] = remaining;
	}

	int slot = g_iClientRoster[attacker];
	if (slot == -1) return;

	if (IsSurvivorClient(victim))
	{
		g_iStatFf[slot] += damage;      // friendly fire dealt (includes self-damage, matching l4dcompstats)
		// Accumulated, not emitted here. player_hurt fires once per bullet and
		// once per shotgun pellet, and every recorded event makes the backend
		// broadcast 'live', which makes every connected spectator refetch the
		// whole /api/live payload. Emptying an SMG into a teammate used to
		// mean ~20 log lines on the game thread, 20 upserts and 20 full
		// refetches per viewer. One burst now produces one event carrying the
		// total. The counter above still moves per hit and stays
		// authoritative; only the EVENT is coalesced.
		AccumulateFriendlyFire(attacker, victim, damage);
	}
	else if (siVictim && remaining > 0)
	{
		g_iStatSiDmg[slot] += damage;
		char wpnS[32];
		event.GetString("weapon", wpnS, sizeof(wpnS));
		RoundWpnAdd(attacker, wpnS, WS_SiDmg, damage);
	}
}

/** Add one friendly fire hit to its attacker/victim pair, emitting early if
 *  the pair has already piled up enough damage to be worth reporting now.
 *  Called only from the StatsActive-gated part of Event_PlayerHurt. */
void AccumulateFriendlyFire(int attacker, int victim, int damage)
{
	if (attacker < 1 || attacker > MaxClients || victim < 1 || victim > MaxClients) return;
	g_iFfPending[attacker][victim] += damage;
	if (g_iFfPending[attacker][victim] >= FF_FLUSH_DAMAGE) EmitPendingFf(attacker, victim);
}

/** Emit one pair's accumulated friendly fire as a single event and clear it.
 *
 *  EmitEvent rather than EmitClientEvent on purpose: the damage was accrued
 *  under the StatsActive gate at the time it happened, and this may run from
 *  the sweep or from Event_RoundEnd, by which point that gate reads false. Its
 *  roster and MS_Live checks still apply, so an unrostered attacker is still
 *  dropped. */
void EmitPendingFf(int attacker, int victim)
{
	int total = g_iFfPending[attacker][victim];
	if (total <= 0) return;
	g_iFfPending[attacker][victim] = 0;
	EmitEvent("ff", attacker, victim, total);
}

/** Sweep every pending pair out as events. Bounded by MaxClients squared,
 *  which on this box is a few hundred integer reads. */
void FlushFriendlyFire()
{
	for (int a = 1; a <= MaxClients; a++)
	{
		for (int v = 1; v <= MaxClients; v++)
		{
			if (g_iFfPending[a][v] > 0) EmitPendingFf(a, v);
		}
	}
}

void ClearFriendlyFire()
{
	for (int a = 0; a <= MAXPLAYERS; a++)
		for (int v = 0; v <= MAXPLAYERS; v++)
			g_iFfPending[a][v] = 0;
}

public Action Timer_FlushFf(Handle timer)
{
	if (g_State == MS_Live) FlushFriendlyFire();
	return Plugin_Continue;
}

public void Event_PlayerDeath(Event event, const char[] name, bool dontBroadcast)
{
	if (!StatsActive()) return;
	int victim = GetClientOfUserId(event.GetInt("userid"));
	int attacker = GetClientOfUserId(event.GetInt("attacker"));
	// A tank killed by the world (fall, fire with no owner) has no attacker;
	// its recap must still go out, so it is ended here, ahead of that return.
	if (victim > 0 && IsTankClient(victim)) TankRecapEnd(victim);
	DataFeeds_OnDeath(event, victim, attacker);
	if (attacker <= 0 || victim <= 0) return;

	// Timeline emissions live here, ahead of the SI-kill stat guards below,
	// because those guards return early for exactly the cases (a survivor
	// dying, a fake-client tank dying) that "death" and "tank_death" need to
	// see. Nothing below this block is reordered or altered.
	//
	// Free anyone this player was pinning, and credit whoever killed them.
	// PinCreditable also accepts a link released a moment ago, which is the
	// whole smoker case: tongue_release reaches the link before this handler.
	int freed = 0;
	for (int i = 1; i <= MaxClients; i++)
	{
		if (!PinCreditable(i, victim)) continue;
		g_iPinnedBy[i] = 0;
		ClearPinRelease(i);
		// A pinned survivor killing their own pinner is a self-clear, which
		// skill_detect counts under its own key. Emitting "cleared" for it
		// would read as clearing a teammate with actor and target identical.
		if (attacker == i) continue;
		freed++;
		EmitClientEvent("cleared", attacker, i, 0);
		// Freed from a tongue before the choking began, so they were never
		// dragged in. Hunters are excluded by construction: they do not choke,
		// so g_bChokeStarted would be false for every pounce clear too.
		if (g_bPinIsTongue[i] && !g_bChokeStarted[i]) AddStat(attacker, PS_TongueClears);
	}

	if (g_cvDebug.BoolValue && IsInfectedClient(victim))
	{
		PugDebug("SI death: victim=%d attacker=%d attackerSlot=%d freed=%d",
			victim, attacker, (attacker <= MaxClients) ? g_iClientRoster[attacker] : -1, freed);
	}
	if (GetClientTeam(victim) == TEAM_SURVIVOR) EmitClientEvent("death", victim, attacker, 0);
	else if (IsTankClient(victim)) EmitClientEvent("tank_death", attacker, 0, 0);

	int slot = (attacker <= MaxClients) ? g_iClientRoster[attacker] : -1;
	if (slot == -1 || !IsSurvivorClient(attacker) || !IsInfectedClient(victim) || IsFakeClient(victim)) return;
	if (GetEntProp(victim, Prop_Send, "m_zombieClass") == ZC_TANK) return;
	g_iStatSiKill[slot]++;
	char wpnK[32];
	event.GetString("weapon", wpnK, sizeof(wpnK));
	RoundWpnAdd(attacker, wpnK, WS_SiKill, 1);
	g_iStatSiDmg[slot] += g_iLastHealth[victim]; // overkill remainder
	// Credited to the killing weapon too, before the remainder is zeroed, so
	// the per-weapon w_*_sidmg columns sum to sidmg exactly, matching the
	// invariant already kept for PS_DamageAsSi's dmg_as_* split.
	RoundWpnAdd(attacker, wpnK, WS_SiDmg, g_iLastHealth[victim]);
	g_iLastHealth[victim] = 0;
}

public void Event_InfectedDeath(Event event, const char[] name, bool dontBroadcast)
{
	if (!StatsActive()) return;
	int attacker = GetClientOfUserId(event.GetInt("attacker"));
	if (attacker <= 0 || attacker > MaxClients) return;
	int slot = g_iClientRoster[attacker];
	if (slot == -1 || !IsSurvivorClient(attacker)) return;
	g_iStatCk[slot]++;
	if (event.GetBool("blast")) RoundWpnAdd(attacker, "pipe_bomb", WS_CiKill, 1);
	else RoundWpnAddActive(attacker, WS_CiKill, 1);
}

public void Event_ReviveSuccess(Event event, const char[] name, bool dontBroadcast)
{
	if (!StatsActive()) return;
	int reviver = GetClientOfUserId(event.GetInt("userid"));
	if (reviver <= 0 || reviver > MaxClients) return;
	int slot = g_iClientRoster[reviver];
	if (slot == -1) return;
	g_iStatRev[slot]++;
	// "subject" is the revived survivor (verified against l4d_dynamic_light.sp's
	// own revive_success handler); "userid" above is the reviver.
	EmitClientEvent("revive", reviver, GetClientOfUserId(event.GetInt("subject")), 0);
}

public void Event_PlayerSpawn(Event event, const char[] name, bool dontBroadcast)
{
	int client = GetClientOfUserId(event.GetInt("userid"));
	if (client <= 0 || client > MaxClients) return;
	g_iLastHealth[client] = 0;
	// A fresh one-shot SI (e.g. a hunter that gets skeeted before ever taking
	// non-lethal damage through player_hurt) needs its full spawn health latched
	// as the "remainder" up front, per l4dcompstats.sp's Event_PlayerSpawn. Otherwise
	// such kills would credit sidmg += 0 despite a full-health SI going down.
	if (IsInfectedClient(client) && !IsFakeClient(client)
		&& GetEntProp(client, Prop_Send, "m_zombieClass") != ZC_TANK)
	{
		g_iLastHealth[client] = GetClientHealth(client);
	}

	// Boomer bookkeeping, mirroring l4dcompstats.sp's Event_PlayerSpawn.
	// An AI boomer spawning while g_iBoomerClient is set means a human's
	// boomer went AI, and the human keeps the credit, so the pointer is only
	// reassigned for a human spawn (or when nothing is tracked yet).
	if (IsInfectedClient(client)
		&& GetEntProp(client, Prop_Send, "m_zombieClass") == ZC_BOOMER)
	{
		if (!IsFakeClient(client) || !g_iBoomerClient)
		{
			g_bHasBoomLanded = false;
			g_iBoomerClient = client;
		}
		// Denominator for the success rate: every boomer life a human played,
		// including the ones that died to a shot at range having landed
		// nothing. Deriving this from pops instead would miss those.
		if (!IsFakeClient(client) && StatsActive()) AddStat(client, PS_BoomerSpawns);
	}

	if (GetClientTeam(client) == TEAM_INFECTED)
		EmitClientEvent("si_spawn", client, 0, GetEntProp(client, Prop_Send, "m_zombieClass"));
}

/** player_now_it: a survivor just became "it". Fires once per survivor caught,
 *  so the per-life success is latched while the per-survivor counters are not.
 *  `exploded` distinguishes the death explosion (proxy) from a direct vomit. */
public void Event_PlayerBoomed(Event event, const char[] name, bool dontBroadcast)
{
	// Only when the plugin was loaded mid-map with a boomer already alive.
	if (!g_iBoomerClient) g_iBoomerClient = GetClientOfUserId(event.GetInt("attacker"));
	if (g_iBoomerClient < 1 || g_iBoomerClient > MaxClients) return;

	if (!g_bHasBoomLanded)
	{
		AddStat(g_iBoomerClient, PS_BoomSuccesses);
		g_bHasBoomLanded = true;
	}
	AddStat(g_iBoomerClient, event.GetBool("exploded") ? PS_BoomedProxy : PS_BoomedVomit);

	// The feed's "boom". Emitted from here rather than from skill_detect's
	// OnBoomerVomitLanded for two reasons: player_now_it is one of pug-match's
	// own hooks, so this kind is present even on a server with no skill_detect
	// loaded (which is the current state of the box), and it names the
	// survivor caught, which the forward's (boomer, amount) signature cannot.
	// One line per survivor caught, bounded by the four survivors and latched
	// by boomer life, so this cannot become a per-hit stream.
	EmitClientEvent("boom", g_iBoomerClient, GetClientOfUserId(event.GetInt("userid")), 0);
}

// ---------- live timeline: pin cycle, tank cycle, map hazards ----------

/** lunge_pounce: a hunter pins a survivor. */
public void Event_Pounce(Event event, const char[] name, bool dontBroadcast)
{
	int hunter = GetClientOfUserId(event.GetInt("userid"));
	int victim = GetClientOfUserId(event.GetInt("victim"));
	if (victim > 0 && victim <= MaxClients)
	{
		g_iPinnedBy[victim] = hunter;
		g_bPinIsTongue[victim] = false;
		g_bChokeStarted[victim] = false;
	}
	PugDebug("pin set (pounce): victim=%d pinner=%d", victim, hunter);
	EmitClientEvent("pinned", hunter, victim, 0);
	CheckQuadCap();
}

/** tongue_grab: a smoker pins a survivor. */
public void Event_TongueGrab(Event event, const char[] name, bool dontBroadcast)
{
	int smoker = GetClientOfUserId(event.GetInt("userid"));
	int victim = GetClientOfUserId(event.GetInt("victim"));
	if (victim > 0 && victim <= MaxClients)
	{
		g_iPinnedBy[victim] = smoker;
		g_bPinIsTongue[victim] = true;
		g_bChokeStarted[victim] = false;
	}
	PugDebug("pin set (tongue): victim=%d pinner=%d", victim, smoker);
	EmitClientEvent("pinned", smoker, victim, 0);
	CheckQuadCap();
}

/** True when `pinner` is really holding `survivor` right now.
 *
 *  g_iPinnedBy alone is not enough to call a quad: a survivor who died pinned
 *  keeps a stale link until the next map, so a quad counted off the links
 *  could include somebody who is not there. The engine's own victim props are
 *  the authority; a prop this engine lacks falls back to trusting the link.
 *
 *  INCAPACITATED IS NOT EXCLUDED, and used to be. That cost a real quad:
 *  match 38 map 1 half 2 had three survivors pinned on 1 and 2 health with the
 *  fourth incapped AND pinned, and the plugin counted three and recorded
 *  nothing. Being incapped while held is the NORMAL shape of a quad, because
 *  the first victims are often put down by the pounce before the fourth cap
 *  lands. Excluding them means the commonest form can never register.
 *
 *  Recovery is still judged on incap: Timer_QuadWatch cancels a candidate only
 *  when a survivor is up AND not incapped AND not held, which is the right
 *  place for that test. */
bool IsHoldingNow(int pinner, int survivor)
{
	if (pinner < 1 || pinner > MaxClients || !IsClientInGame(pinner)) return false;
	if (GetClientTeam(pinner) != TEAM_INFECTED || !IsPlayerAlive(pinner)) return false;
	if (!IsClientInGame(survivor) || GetClientTeam(survivor) != TEAM_SURVIVOR || !IsPlayerAlive(survivor)) return false;
	char prop[20];
	strcopy(prop, sizeof(prop), g_bPinIsTongue[survivor] ? "m_tongueVictim" : "m_pounceVictim");
	if (!HasEntProp(pinner, Prop_Send, prop)) return true;
	return GetEntPropEnt(pinner, Prop_Send, prop) == survivor;
}

/**
 * A quad cap: all four survivors held at once, AND none of them gets back on
 * their feet before the round ends.
 *
 * THE SECOND HALF IS NOT A REFINEMENT, it is what makes the stat mean
 * anything. A survivor is marked pinned the instant a smoker tongue CONNECTS,
 * while they can still shoot. So four simultaneous pins is not yet evidence of
 * a quad: in one observed round a survivor, mid-pull, cleared a team mate off
 * another survivor, and ten seconds later all three hunters were dead and all
 * four survivors were up. Credited on the pin, that scored as a quad.
 *
 * Nothing observable at pin time separates that from the real thing, so the
 * OUTCOME is the only honest disambiguator. Measured over 237 recorded rounds,
 * requiring that nobody recovers rejects 2 of 15 candidates, and it rejects
 * them for the right reason: both had a survivor back up seconds later.
 *
 * Duration deliberately plays no part. One real quad lasted 0.1 s and stood,
 * because nobody got up and the round ended four seconds later. Being answered
 * fast is not the same as not happening.
 */
void CheckQuadCap()
{
	if (g_bQuadPending) return;
	int pinners[4], victims[4];
	int held = 0;
	for (int i = 1; i <= MaxClients; i++)
	{
		if (g_iPinnedBy[i] == 0 || !IsHoldingNow(g_iPinnedBy[i], i)) continue;
		if (held < 4) { pinners[held] = g_iPinnedBy[i]; victims[held] = i; }
		held++;
	}
	if (held < 4) return;

	PugDebug("quad cap candidate: %d survivors held", held);
	g_bQuadPending = true;
	for (int i = 0; i < 4; i++)
	{
		g_iQuadPinners[i] = pinners[i];
		g_iQuadVictims[i] = victims[i];
	}
	// Cheap, and only while a candidate is open. 0.2 s is twice the resolution
	// the replay analysis used to derive this rule.
	if (g_hQuadTimer == null)
		g_hQuadTimer = CreateTimer(0.2, Timer_QuadWatch, _, TIMER_REPEAT | TIMER_FLAG_NO_MAPCHANGE);
}

/** Any survivor back on their feet cancels the candidate. Same three states
 *  CountAliveSurvivors excludes, for the same reason. */
public Action Timer_QuadWatch(Handle timer)
{
	if (!g_bQuadPending) { g_hQuadTimer = null; return Plugin_Stop; }
	for (int i = 1; i <= MaxClients; i++)
	{
		if (!IsClientInGame(i) || GetClientTeam(i) != TEAM_SURVIVOR || !IsPlayerAlive(i)) continue;
		if (GetEntProp(i, Prop_Send, "m_isIncapacitated") != 0) continue;
		if (GetEntProp(i, Prop_Send, "m_isHangingFromLedge") != 0) continue;
		if (g_iPinnedBy[i] > 0) continue;
		PugDebug("quad cap cancelled: a survivor is back on their feet");
		QuadReset();
		return Plugin_Stop;
	}
	return Plugin_Continue;
}

/** Settle a pending candidate at round end: nobody got up, so it was a quad.
 *  Called from the round-end path, which is the earliest moment the answer is
 *  actually known. */
void QuadSettle()
{
	if (!g_bQuadPending) return;
	PugDebug("quad cap confirmed at round end");
	for (int i = 0; i < 4; i++)
	{
		if (g_iQuadPinners[i] > 0) AddStat(g_iQuadPinners[i], PS_QuadCaps);
		if (g_iQuadVictims[i] > 0) AddStat(g_iQuadVictims[i], PS_TimesQuadded);
	}
	QuadReset();
}

void QuadReset()
{
	g_bQuadPending = false;
	for (int i = 0; i < 4; i++) { g_iQuadPinners[i] = 0; g_iQuadVictims[i] = 0; }
	if (g_hQuadTimer != null) { KillTimer(g_hQuadTimer); g_hQuadTimer = null; }
}

/** Forget both the live link and any pending release for one client. */
void ClearPinRelease(int client)
{
	g_iPinReleasedFrom[client] = 0;
	g_fPinReleasedAt[client] = 0.0;
}

/** True when `victim` was being held by `pinner` recently enough that a kill
 *  landing now is what ended it. Covers the smoker case, where tongue_release
 *  beats player_death to the link by up to a second. */
bool PinCreditable(int victim, int pinner)
{
	if (victim < 1 || victim > MaxClients) return false;
	if (g_iPinnedBy[victim] == pinner) return true;
	return g_iPinReleasedFrom[victim] == pinner
		&& (GetGameTime() - g_fPinReleasedAt[victim]) <= PIN_RELEASE_GRACE;
}

/** tongue_release: the pull ended, for any reason including the smoker being
 *  shot off. The event carries no cause (userid, victim, distance only), so it
 *  cannot say which, and it arrives BEFORE the death that caused it. Record the
 *  release instead of erasing it and let Event_PlayerDeath decide; see
 *  g_iPinReleasedFrom. A release nobody kills for simply ages out. */
public void Event_TongueRelease(Event event, const char[] name, bool dontBroadcast)
{
	int victim = GetClientOfUserId(event.GetInt("victim"));
	if (victim > 0 && victim <= MaxClients)
	{
		if (g_iPinnedBy[victim] != 0)
		{
			g_iPinReleasedFrom[victim] = g_iPinnedBy[victim];
			g_fPinReleasedAt[victim] = GetGameTime();
		}
		g_iPinnedBy[victim] = 0;
	}
}

/** player_incapacitated_start: the bare player_incapacitated does not fire on
 *  this engine. */
public void Event_Incap(Event event, const char[] name, bool dontBroadcast)
{
	int victim = GetClientOfUserId(event.GetInt("userid"));
	int attacker = GetClientOfUserId(event.GetInt("attacker"));
	if (attacker == 0 && StatsActive()) WitchIncapped(event.GetInt("attackerentid"));
	if (victim > 0 && victim <= MaxClients)
	{
		// A hard forget, not a recorded release: someone who has gone down was
		// not cleared, so a kill on their pinner afterwards earns no credit.
		g_iPinnedBy[victim] = 0;
		ClearPinRelease(victim);
	}
	DataFeeds_OnIncap(event, victim, attacker);
	// Actor is the survivor it happened to, so the feed reads
	// "<name> was incapped by <attacker>".
	EmitClientEvent("incap", victim, attacker, 0);
}

public void Event_WitchAggro(Event event, const char[] name, bool dontBroadcast)
{
	int client = GetClientOfUserId(event.GetInt("userid"));
	WitchStartled(event.GetInt("witchid"), client);
	EmitClientEvent("witch_aggro", client, 0, 0);
}

public void Event_WitchKilled(Event event, const char[] name, bool dontBroadcast)
{
	int client = GetClientOfUserId(event.GetInt("userid"));
	WitchRecapEnd(event.GetInt("witchid"), client, event.GetBool("oneshot"));
	EmitClientEvent("witch_killed", client, 0, 0);
}

/** triggered_car_alarm: userid may be absent or 0 when the director trips an
 *  alarm with nobody responsible. EmitClientEvent (via EmitEvent) drops an
 *  unrostered/invalid actor, which is correct: an unattributed alarm is not
 *  a blame stat. */
public void Event_CarAlarm(Event event, const char[] name, bool dontBroadcast)
{
	EmitClientEvent("car_alarm", GetClientOfUserId(event.GetInt("userid")), 0, 0);
}

public void Event_TankSpawn(Event event, const char[] name, bool dontBroadcast)
{
	TankRecapBegin();
	EmitClientEvent("tank_spawn", GetClientOfUserId(event.GetInt("userid")), 0, 0);
}

/** bot_player_replace: a human takes over a bot. When the bot being taken
 *  over was the tank, this human has just TAKEN the tank.
 *
 *  No target: the party on the other side of the swap is the bot, which is
 *  never rostered and has no name worth putting in the feed. */
public void Event_BotPlayerReplace(Event event, const char[] name, bool dontBroadcast)
{
	int player = GetClientOfUserId(event.GetInt("player"));
	if (IsTankClient(player)) EmitClientEvent("tank_take", player, 0, 0);
}

/** player_bot_replace: a human is replaced by a bot, handing the tank back to
 *  the AI. The opposite direction from the above, and a different kind: one
 *  verb cannot honestly describe both taking and giving up control. */
public void Event_PlayerBotReplace(Event event, const char[] name, bool dontBroadcast)
{
	int player = GetClientOfUserId(event.GetInt("player"));
	if (IsTankClient(player)) EmitClientEvent("tank_give", player, 0, 0);
}

/** Authoritative match record over the RCON response body. Idempotent:
 *  the backend may call sm_pug_dump repeatedly.
 *
 *  `tail` rides on the first and the last line: the caller's nonce when one
 *  was given, and always the match state. Appended after the existing keys,
 *  which a backend that predates them reads past (its parser is key=value and
 *  ignores keys it does not know). */
void WriteDump(const char[] nonce)
{
	char tail[64];
	if (nonce[0] != '\0') Format(tail, sizeof(tail), " nonce=%s state=%s", nonce, StateName(g_State));
	else Format(tail, sizeof(tail), " state=%s", StateName(g_State));

	DumpLine("DUMP match=%d skilldetect=%d%s", g_iMatchId, g_bSkillDetect ? 1 : 0, tail);
	for (int i = 0; i < g_iMapCount; i++)
	{
		DumpLine("MAP map=%s a=%d b=%d", g_sMapName[i], g_iMapScoreA[i], g_iMapScoreB[i]);
	}
	for (int i = 0; i < g_iRosterCount; i++)
	{
		DumpLine("STAT steamid=%s team=%s joined_map=%d sidmg=%d sikill=%d ck=%d ff=%d rev=%d",
			g_sRosterId[i], g_iRosterTeam[i] == 1 ? "a" : "b", g_iRosterJoinedMap[i],
			g_iStatSiDmg[i], g_iStatSiKill[i], g_iStatCk[i], g_iStatFf[i], g_iStatRev[i]);
	}
	WriteSkillLines();
	LeaveDumpLines();
	int a, b;
	TotalScores(a, b);
	char winner[8];
	WinnerOf(a, b, winner, sizeof(winner));
	Gg_ForfeitWinner(winner, sizeof(winner));
	char ff[48];
	Gg_ForfeitTail(ff, sizeof(ff));
	char ab[48];
	LeaveAbandonTail(ab, sizeof(ab));
	AltScore_WriteDump();
	char sm[24];
	RealScore_EndTail(sm, sizeof(sm));
	DumpLine("END winner=%s a=%d b=%d%s%s%s%s", winner, a, b, ff, ab, sm, tail);
}

/** choke_start: the smoker has stopped dragging and started choking. The
 *  boundary a tongue clear is measured against; see g_bChokeStarted. */
public void Event_ChokeStart(Event event, const char[] name, bool dontBroadcast)
{
	int victim = GetClientOfUserId(event.GetInt("victim"));
	if (victim >= 1 && victim <= MaxClients) g_bChokeStarted[victim] = true;
}

/** pounce_stopped: a hunter's pounce ended and the event names who ended it.
 *
 *  This is the credit path for BOTH shove clears and kill clears on hunters.
 *  For a kill it fires just ahead of player_death, and because it clears the
 *  link here, the death handler then finds nothing and cannot double count.
 *
 *  Guarded three ways: the victim must actually have been pinned by this
 *  hunter (the event also fires with victim=0), a survivor already incapped was
 *  not cleared but lost, and freeing yourself is a self-clear that
 *  skill_detect counts under its own key. */
public void Event_PounceStopped(Event event, const char[] name, bool dontBroadcast)
{
	int stopper = GetClientOfUserId(event.GetInt("userid"));
	int victim = GetClientOfUserId(event.GetInt("victim"));
	if (victim < 1 || victim > MaxClients || stopper < 1 || stopper > MaxClients) return;
	if (g_iPinnedBy[victim] == 0) return;

	g_iPinnedBy[victim] = 0;
	ClearPinRelease(victim);

	if (stopper == victim) return;
	if (GetEntProp(victim, Prop_Send, "m_isIncapacitated") != 0) return;
	EmitClientEvent("cleared", stopper, victim, 0);
}

#include "pug-leave.inc"
#include "pug-rates.inc"
// After pug-leave.inc: this module reads its pause state and its absence check.
#include "pug-pause.inc"
#include "pug-modcall.inc"
#include "pug-staffchat.inc"
#include "pug-gg.inc"
// Last: reads pug-leave.inc's pause state and pug-modcall.inc's cooldown.
#include "pug-tourney.inc"
// Booked scrims: each booking side on its own team (reads the roster and g_iPugSide).
#include "pug-booking.inc"
// Flow, cause, SI lives and the connection funnel (docs/data-feeds-2026-10-10.md).
#include "pug-datafeeds.inc"
// Per-player end-of-match notes and !rq (reads the roster and the end kick).
#include "pug-endnote.inc"
// Tank order by SR rank for l4d_tank_control (reads the roster and g_iMapCount).
#include "pug-tankplan.inc"

/** pain_pills_decay_rate (temp health lost per second), looked up once. */
float PillsDecayRate()
{
	static ConVar cv = null;
	if (cv == null) cv = FindConVar("pain_pills_decay_rate");
	return cv == null ? 0.0 : cv.FloatValue;
}

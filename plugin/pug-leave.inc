// ---------- leavers: auto pause, per-player reconnect allowance, abandon ----------
//
// The owner's rule (2026-09-17): when a rostered player really disconnects
// mid-match the game pauses, and they have a reconnect allowance to get back.
// The allowance is per player for the WHOLE match, not per disconnect, so
// dropping for four minutes, rejoining, and dropping again cannot be used to
// stall the game indefinitely. Run out, and the match is over: the plugin
// reports ABANDON and the backend aborts the match and bans the leaver.
//
// Only matches the backend set up (the web queue) are policed. A self-started
// or auto-tracked match is a friendly night, not a ranked queue pop.
//
// Detection uses the player_disconnect GAME EVENT, not OnClientDisconnect.
// SourceMod calls OnClientDisconnect for every client across a changelevel
// (they "reconnect" through the map load), but the engine only fires
// player_disconnect when a client actually leaves the server, crashes or
// times out included.
//
// 0.3.57: a crash is caught before it becomes a disconnect. A crashed game
// sends nothing, but the engine only drops the client at sv_timeout, or when
// the restarted game connects again (match 1411, 2026-12-07: adam's frozen
// hunter stayed in the round until his relaunch reconnected, and nothing
// paused). The engine marks a client "timing out" once 4.0 s pass with no
// packet (CNetChan::IsTimingOut, the client's "connection problem" warning;
// constant read from engine.so). A rostered player on a team who stays timing
// out for sm_pug_lag_pause seconds more (default 2, so ~5-6 s of silence) is
// "lagged out": the game pauses as for a disconnect, their allowance is not
// charged, and it unpauses when packets come back. If they really drop, the
// disconnect takes over from there. Why 2: see the cvar below.

native bool IsInPause();   // rotoblin-az, optional
// rotoblin-az 8.6.4-riverside3, optional: a one-shot chat line for the next
// sm_pause, so a pause issued through a borrowed player does not name them.
native void RotoblinSetPauseNotice(const char[] text);

ConVar g_cvLeaveBudget;
ConVar g_cvLeaveAutoUnpause;
ConVar g_cvLeaveHoldMax;
ConVar g_cvDcTeamSeconds;
ConVar g_cvLagPause;

// 0.3.57: timing-out players (see the top of this file).
int g_iLagTicks[MAX_ROSTER];        // consecutive seconds seen timing out
bool g_bLagOut[MAX_ROSTER];         // lagged out: the game waits for them
float g_fLagSince[MAX_ROSTER];      // engine time they lagged out

// Plan T5: on a tournament box the reconnect time is the team's, per game.
float g_fTeamDcUsed[3];             // [1] pug team a, [2] pug team b: seconds spent this game
int g_iTeamDcWarned[3];             // the last warning threshold announced, per team

float g_fAbsentSince[MAX_ROSTER];   // engine time they left; 0.0 = present
float g_fAbsentUsed[MAX_ROSTER];    // seconds of allowance already spent
float g_fHoldSince[MAX_ROSTER];     // engine time an admin hold began; 0.0 = not held
int g_iLeaveWarned[MAX_ROSTER];     // the last warning threshold announced
char g_sLeaveName[MAX_ROSTER][MAX_NAME_LENGTH];
bool g_bLeavePaused;                // this module paused the game
bool g_bLeaveUnpausing;
int g_iLeaveUnpauseSerial;          // the countdown Timer_LeaveUnpause may act for
char g_sAbandoner[32];              // steamid64 of the FIRST player who ran out, else ""
// Owner ruling 2026-10-10: every player who runs out is an abandoner, not only
// the first. Tracking goes on until the match ends, and each one is reported.
bool g_bSlotAbandoned[MAX_ROSTER];
// Owner ruling 2026-10-10: was the match already decided (the !gg rule, see
// Gg_DecidedNow) when the abandoner ran out? Judged once, at that moment.
int g_iAbandonLeader;               // pug team leading past the line (1 = a, 2 = b); 0 = not decided
int g_iAbandonGap = -1;             // the trailing team's deficit then; -1 = never worked out
int g_iAbandonBest = -1;            // and its ceiling over the halves it had left
bool g_bAbandonJudged;              // a definite answer was reached (else judged again when asked)
bool g_bAbandonEnded;               // sm_pug_abandon_end ended the match as decided

public APLRes AskPluginLoad2(Handle myself, bool late, char[] error, int err_max)
{
	MarkNativeAsOptional("IsInPause");
	MarkNativeAsOptional("RotoblinSetPauseNotice");
	MarkNativeAsOptional("Score_GetTeamCampaignScore");
	MarkNativeAsOptional("GetTankPercent");
	MarkNativeAsOptional("GetWitchPercent");
	MarkNativeAsOptional("Score_GetLiveScores");
	MarkNativeAsOptional("Score_GetAltHalf");
	MarkNativeAsOptional("Score_GetAltCurve");
	MarkNativeAsOptional("Score_GetAltHalf2");
	MarkNativeAsOptional("Score_GetAltHold");
	MarkNativeAsOptional("Score_GetHrConfig");
	RealScore_MarkOptional();
	// REST in Pawn is optional: see pug-livepush.inc.
	LivePushMarkOptional();
	TankPlanRegisterNatives();
	return APLRes_Success;
}

void LeaveInit()
{
	g_cvLeaveBudget = CreateConVar("sm_pug_leave_budget", "300",
		"Seconds each rostered player may spend disconnected over a whole backend match before it ends as an abandon. 0 disables leave tracking.",
		FCVAR_NOTIFY, true, 0.0, true, 3600.0);
	g_cvLeaveAutoUnpause = CreateConVar("sm_pug_leave_autounpause", "1",
		"1 = unpause on a countdown once every disconnected player is back. 0 = both teams type !ready, as for any pause.",
		FCVAR_NOTIFY, true, 0.0, true, 1.0);
	// An admin can freeze one player's allowance (sm_pug_leave ... hold) while
	// they sort out a reconnect. The ceiling is enforced here and not only by
	// the backend, so a release that never arrives cannot pin a server paused.
	g_cvLeaveHoldMax = CreateConVar("sm_pug_leave_hold_max", "1800",
		"Longest an admin hold may freeze one player's reconnect allowance, in seconds. The hold releases itself after this.",
		FCVAR_NOTIFY, true, 10.0, true, 7200.0);
	// Plan T5 Ruling 8: the site pushes this from the ruleset to a tournament
	// box only. 0, the default, leaves tracking to sm_pug_leave_budget, which
	// the site pushes as 0 there, so a box that predates this cvar keeps leave
	// tracking off exactly as before.
	g_cvDcTeamSeconds = CreateConVar("sm_pug_dc_team_seconds", "0",
		"Tournament box: reconnect seconds each team has per game while a rostered player is disconnected; at zero the team forfeits the game. 0 = off.",
		FCVAR_NOTIFY, true, 0.0, true, 3600.0);
	// 2: the pause lands 4-6 s after the last packet. Measured on a private
	// rig, 2026-12-07 (Proton client on the runner box, two-way iptables cuts
	// of exactly 7, 8 and 9 s, 4 interleaved runs each with the feature off
	// and at 2): the client came back healthy 4/12 off and 7/12 at 2 (8 s
	// cuts: 0/4 off, 4/4 at 2). A cut of 7 s or more often leaves the client
	// stuck ("send reliable stream overflow", only a reconnect clears it)
	// whatever the server does, so an early pause costs nothing there and
	// the stuck client is lagged out again ~5 s after it wedges. An earlier
	// draft used 6 on single runs that looked like a late pause (6.5 s+)
	// broke a client; the controls above show that was the cut, not the
	// pause. Lower (1) would also pause for 4-5 s hiccups.
	g_cvLagPause = CreateConVar("sm_pug_lag_pause", "2",
		"Seconds a rostered player on a team may stay timing out (the engine marks it after 4 s with no packets, as from a crashed game) before the game pauses for them. Default 2 pauses about 5 s after a crash. 0 = off.",
		FCVAR_NOTIFY, true, 0.0, true, 60.0);
	HookEvent("player_disconnect", Event_LeaveDisconnect, EventHookMode_Pre);
	RegServerCmd("sm_pug_abandon_end", Cmd_AbandonEnd,
		"sm_pug_abandon_end <token> <steamid64>: end a match whose abandoner left it already decided; the leading team wins.");
#if defined AB_TEST
	RegServerCmd("sm_pug_abtest", Cmd_AbTest, "RIG ONLY (AB_TEST=1 build): sm_pug_abtest <slot>: force the match live and make that roster slot the abandoner.");
#endif
	CreateTimer(1.0, Timer_LeaveClock, _, TIMER_REPEAT);
}

void LeaveReset()
{
	// A match that ends (abort after an abandon, or any other reset) must not
	// leave the server frozen.
	if (g_bLeavePaused) LeaveUnpauseNow();
	for (int i = 0; i < MAX_ROSTER; i++)
	{
		g_fAbsentSince[i] = 0.0;
		g_fAbsentUsed[i] = 0.0;
		g_fHoldSince[i] = 0.0;
		g_iLeaveWarned[i] = 0;
		g_sLeaveName[i][0] = '\0';
		g_iLagTicks[i] = 0;
		g_bLagOut[i] = false;
		g_fLagSince[i] = 0.0;
	}
	for (int t = 0; t < 3; t++)
	{
		g_fTeamDcUsed[t] = 0.0;
		g_iTeamDcWarned[t] = 0;
	}
	g_bLeavePaused = false;
	g_bLeaveUnpausing = false;
	g_sAbandoner[0] = '\0';
	for (int i = 0; i < MAX_ROSTER; i++) g_bSlotAbandoned[i] = false;
	g_iAbandonLeader = 0;
	g_iAbandonGap = -1;
	g_iAbandonBest = -1;
	g_bAbandonJudged = false;
	g_bAbandonEnded = false;
}

bool LeaveTracking()
{
	return (g_State == MS_Pending || g_State == MS_Live)
		// 0.3.29: a resumed tournament game is the site's game, so its drops
		// count as they did before the restart (pause, team pool, forfeit, sub).
		// Any other resumed booking game stays untracked, as it was.
		&& (!g_bSelfStarted || (g_bResumed && TourneyOn()))
		// 0.3.31: not stopped by the first abandon. Anyone else still away
		// keeps running down their own clock until the match ends.
		&& !g_bAbandonEnded
		&& (LeaveTeamMode() || g_cvLeaveBudget.IntValue > 0);
}

/** A tournament box with team reconnect time (plan T5): the pool replaces
 *  the per-player allowance and a forfeit replaces the abandon. */
bool LeaveTeamMode()
{
	return TourneyOn() && g_cvDcTeamSeconds != null && g_cvDcTeamSeconds.IntValue > 0;
}

int LeaveTeamUsed(int team)
{
	if (team != 1 && team != 2) return 0;
	return RoundToFloor(g_fTeamDcUsed[team]);
}

int LeaveTeamLeft(int team)
{
	if (team != 1 && team != 2) return 0;
	int left = g_cvDcTeamSeconds.IntValue - LeaveTeamUsed(team);
	return left < 0 ? 0 : left;
}

/** The first rostered slot that is disconnected now, or -1. */
int LeaveFirstAbsent()
{
	for (int i = 0; i < g_iRosterCount; i++)
	{
		if (g_fAbsentSince[i] > 0.0) return i;
	}
	return -1;
}

/** An emergency sub's cost (plan T5 Ruling 10): never takes the pool to
 *  zero by itself, so the charge alone forfeits nothing. */
void LeaveCharge(int team, int secs)
{
	if (!LeaveTeamMode() || secs <= 0 || (team != 1 && team != 2)) return;
	float cap = float(g_cvDcTeamSeconds.IntValue - 1);
	float next = g_fTeamDcUsed[team] + float(secs);
	if (next > cap) next = g_fTeamDcUsed[team] > cap ? g_fTeamDcUsed[team] : cap;
	// The chat line states what was actually charged after the cap, not what was asked.
	int charged = RoundToFloor(next) - RoundToFloor(g_fTeamDcUsed[team]);
	g_fTeamDcUsed[team] = next;
	int left = LeaveTeamLeft(team);
	PrintToChatAll("\x04[Match]\x01 The emergency sub costs Team %s %d seconds of reconnect time (\x05%d:%02d\x01 left).",
		team == 1 ? "A" : "B", charged, left / 60, left % 60);
}

int LeaveRemaining(int slot)
{
	// Plan T5: the team's pool on a tournament box.
	if (LeaveTeamMode()) return LeaveTeamLeft(g_iRosterTeam[slot]);
	float used = g_fAbsentUsed[slot];
	// A held slot spends nothing: LeaveHold banked what had been used, and
	// LeaveRelease restarts the running span from the moment of the release.
	// used can be negative after an admin add, which is how the allowance
	// grows past the budget.
	if (g_fAbsentSince[slot] > 0.0 && g_fHoldSince[slot] <= 0.0) used += GetEngineTime() - g_fAbsentSince[slot];
	int left = g_cvLeaveBudget.IntValue - RoundToFloor(used);
	return left < 0 ? 0 : left;
}

bool LeaveAnyAbsent()
{
	for (int i = 0; i < g_iRosterCount; i++)
	{
		// An abandoner counts as away: the game stays paused until the site
		// ends or aborts the match. So does a lagged-out player (0.3.57): every
		// "someone is away" rule (no unpause, pause clocks held) applies.
		if (g_fAbsentSince[i] > 0.0 || g_bSlotAbandoned[i] || g_bLagOut[i]) return true;
	}
	return false;
}

public Action Event_LeaveDisconnect(Event event, const char[] name, bool dontBroadcast)
{
	if (!LeaveTracking()) return Plugin_Continue;
	int client = GetClientOfUserId(event.GetInt("userid"));
	int slot = -1;
	if (client > 0 && client <= MaxClients)
	{
		if (IsFakeClient(client)) return Plugin_Continue;
		slot = g_iClientRoster[client];
	}
	// 0.3.57: when a crashed player's restarted game connects again, the
	// engine drops the old slot ("Connection closing") with OnClientDisconnect
	// run BEFORE this event, so the client is gone and its roster slot already
	// cleared (match 1411: CONN drop pre=1 secs=-1, and no LEAVE). The event's
	// networkid still names them.
	bool gone = slot < 0;
	if (gone)
	{
		char networkid[64];
		event.GetString("networkid", networkid, sizeof(networkid));
		slot = DfSlotOfNetworkId(networkid);
	}
	if (slot < 0 || g_fAbsentSince[slot] > 0.0 || Tourney_SlotOut(slot)) return Plugin_Continue;

	// A real drop now: whatever lag-out it began as becomes an absence, and
	// the allowance runs from here.
	g_bLagOut[slot] = false;
	g_iLagTicks[slot] = 0;
	g_fAbsentSince[slot] = GetEngineTime();
	if (gone) event.GetString("name", g_sLeaveName[slot], sizeof(g_sLeaveName[]));
	else GetClientName(client, g_sLeaveName[slot], sizeof(g_sLeaveName[]));
	g_iLeaveWarned[slot] = 0;
	int left = LeaveRemaining(slot);
	if (LeaveTeamMode())
		PrintToChatAll("\x04[Match]\x01 %s disconnected. Team %s has \x05%d:%02d\x01 of reconnect time left this game; the game pauses for them.",
			g_sLeaveName[slot], g_iRosterTeam[slot] == 1 ? "A" : "B", left / 60, left % 60);
	else
		PrintToChatAll("\x04[PUG]\x01 %s disconnected. They have \x05%d:%02d\x01 of reconnect time left for this match.",
			g_sLeaveName[slot], left / 60, left % 60);
	EmitPug("LEAVE steamid=%s remaining=%d", g_sRosterId[slot], left);
	g_bLeaveUnpausing = false;
	LeaveTryPause();
	return Plugin_Continue;
}

/** Called from OnClientPostAdminCheck once a rostered client is matched to its slot. */
void LeaveOnReturn(int slot)
{
	if (slot < 0 || g_fAbsentSince[slot] <= 0.0) return;
	// Back while held: the hold ends with nothing left to hold, and the held
	// span is not charged, because LeaveHold already banked everything before it.
	if (g_fHoldSince[slot] <= 0.0) g_fAbsentUsed[slot] += GetEngineTime() - g_fAbsentSince[slot];
	g_fHoldSince[slot] = 0.0;
	g_fAbsentSince[slot] = 0.0;
	int left = LeaveRemaining(slot);
	PrintToChatAll("\x04[PUG]\x01 %s is back (\x05%d:%02d\x01 of reconnect time left).",
		g_sLeaveName[slot], left / 60, left % 60);
	EmitPug("RETURN steamid=%s remaining=%d", g_sRosterId[slot], left);
	LeaveResumeIfClear();
}

/** Nobody is away any more and this module's pause still holds: unpause on
 *  the countdown, or hand it to the teams' !ready. */
void LeaveResumeIfClear()
{
	if (LeaveAnyAbsent() || !g_bLeavePaused) return;

	if (g_cvLeaveAutoUnpause.BoolValue)
	{
		if (g_bLeaveUnpausing) return; // a countdown already runs
		PrintToChatAll("\x04[PUG]\x01 Everyone is back. Unpausing in 10 seconds.");
		g_bLeaveUnpausing = true;
		// 0.3.57: the countdown carries its serial. A lag-out cancels a
		// countdown by clearing g_bLeaveUnpausing, and a quick return starts a
		// new one; the old timer must not unpause 10 s after the OLD return.
		CreateTimer(10.0, Timer_LeaveUnpause, ++g_iLeaveUnpauseSerial, TIMER_FLAG_NO_MAPCHANGE);
	}
	else
	{
		PrintToChatAll("\x04[PUG]\x01 Everyone is back. Both teams type \x05!ready\x01 to unpause.");
		g_bLeavePaused = false;
	}
}

public Action Timer_LeaveUnpause(Handle timer, any serial)
{
	// Someone dropped again during the countdown: stay paused.
	if (!g_bLeaveUnpausing || serial != g_iLeaveUnpauseSerial || LeaveAnyAbsent()) return Plugin_Stop;
	g_bLeaveUnpausing = false;
	LeaveUnpauseNow();
	return Plugin_Stop;
}

/** 0.3.57: once a second, find rostered players whose game has gone silent
 *  (see the top of this file), and let go of those whose packets are back. */
static void LeaveLagScan()
{
	int clientOf[MAX_ROSTER];
	bool timingOut[MAX_ROSTER];
	for (int i = 0; i < MAX_ROSTER; i++) clientOf[i] = 0;
	int humans = 0, silent = 0;
	for (int c = 1; c <= MaxClients; c++)
	{
		if (!IsClientInGame(c) || IsFakeClient(c)) continue;
		int slot = g_iClientRoster[c];
		if (slot < 0 || slot >= MAX_ROSTER) continue;
		int team = GetClientTeam(c);
		if (team != TEAM_SURVIVOR && team != TEAM_INFECTED) continue;
		clientOf[slot] = c;
		timingOut[slot] = IsClientTimingOut(c);
		humans++;
		if (timingOut[slot]) silent++;
	}
	// One crashed game silences one player. Half the lobby silent at once is
	// the server or its network stalling, and pausing would not help: wait.
	bool stall = humans >= 2 && silent * 2 >= humans;
	int need = g_cvLagPause.IntValue;
	// New lag-outs only while a round is in play; LeaveTryPause could not
	// pause anything else, and a real drop is still caught by the event.
	bool live = g_State == MS_Live && !g_bRoundEnded && !InReadyUp();

	for (int i = 0; i < g_iRosterCount; i++)
	{
		int c = clientOf[i];
		if (g_bLagOut[i])
		{
			// Packets again: back. No longer in game on a team without a
			// disconnect event (moved to spectators, or a map change the
			// players unpaused into): stop waiting, the event catches a drop.
			if (c == 0 || !timingOut[i]) LeaveLagEnd(i, c != 0);
			continue;
		}
		if (c == 0 || !timingOut[i] || stall || need <= 0 || !live
			|| g_fAbsentSince[i] > 0.0 || g_bSlotAbandoned[i] || Tourney_SlotOut(i))
		{
			g_iLagTicks[i] = 0;
			continue;
		}
		if (++g_iLagTicks[i] < need) continue;

		g_bLagOut[i] = true;
		g_fLagSince[i] = GetEngineTime();
		GetClientName(c, g_sLeaveName[i], sizeof(g_sLeaveName[]));
		PrintToChatAll("\x04[PUG]\x01 %s lost connection (nothing from their game for %d seconds). The game pauses until they are back.",
			g_sLeaveName[i], 4 + need);
		EmitPug("LAGOUT steamid=%s", g_sRosterId[i]);
		LogMessage("pug-match: %s (%s) lagged out in match %d", g_sLeaveName[i], g_sRosterId[i], g_iMatchId);
		g_bLeaveUnpausing = false;
		LeaveTryPause();
	}
}

/** A lagged-out slot stops being waited for: its packets came back (`back`),
 *  or it left the teams without a disconnect. Unpauses when nobody is away. */
static void LeaveLagEnd(int slot, bool back)
{
	g_bLagOut[slot] = false;
	g_iLagTicks[slot] = 0;
	int secs = RoundToFloor(GetEngineTime() - g_fLagSince[slot]);
	g_fLagSince[slot] = 0.0;
	EmitPug("LAGBACK steamid=%s secs=%d back=%d", g_sRosterId[slot], secs, back ? 1 : 0);
	if (back) PrintToChatAll("\x04[PUG]\x01 %s's connection is back.", g_sLeaveName[slot]);
	LeaveResumeIfClear();
}

/** The first lagged-out slot, or -1. */
int LeaveFirstLagOut()
{
	for (int i = 0; i < g_iRosterCount; i++)
	{
		if (g_bLagOut[i]) return i;
	}
	return -1;
}

public Action Timer_LeaveClock(Handle timer)
{
	if (!LeaveTracking())
	{
		// The match ended or stopped tracking: nobody is waited for.
		for (int i = 0; i < MAX_ROSTER; i++)
		{
			g_bLagOut[i] = false;
			g_iLagTicks[i] = 0;
		}
		return Plugin_Continue;
	}
	LeaveLagScan();
	if (!LeaveAnyAbsent()) return Plugin_Continue;

	// A disconnect during ready-up or between rounds cannot pause (there is
	// nothing to pause), so keep trying until a round is live.
	if (!g_bLeavePaused) LeaveTryPause();

	// Plan T5: the team's pool, and a forfeit instead of an abandon.
	if (LeaveTeamMode())
	{
		LeaveTeamTick();
		return Plugin_Continue;
	}

	for (int i = 0; i < g_iRosterCount; i++)
	{
		if (g_fAbsentSince[i] <= 0.0) continue;
		if (g_fHoldSince[i] > 0.0)
		{
			// Nothing is spent and nothing is warned about while held. The
			// ceiling is checked here, on the one repeating timer this module
			// already owns, so the hold has no handle of its own for a map
			// change to free (the g_hTeardown trap in OnMapEnd). GetEngineTime
			// does not reset across a changelevel, so a hold survives one.
			if (GetEngineTime() - g_fHoldSince[i] < g_cvLeaveHoldMax.FloatValue) continue;
			LeaveRelease(i);
			char held[MAX_NAME_LENGTH];
			LeaveNameOf(i, held, sizeof(held));
			PrintToChatAll("\x04[PUG]\x01 The hold on %s's reconnect time ran out. Their clock is running again.", held);
			LeaveEmitState(i, true);
		}
		int left = LeaveRemaining(i);
		if (left <= 0)
		{
			// Every slot that ran out this tick, not only the first: two
			// players who left together run out together.
			LeaveAbandon(i);
			continue;
		}
		int threshold = left <= 10 ? 10 : left <= 30 ? 30 : left <= 60 ? 60 : 0;
		if (threshold != 0 && g_iLeaveWarned[i] != threshold)
		{
			g_iLeaveWarned[i] = threshold;
			PrintToChatAll("\x04[PUG]\x01 %s has \x05%d seconds\x01 left to reconnect.", g_sLeaveName[i], left);
		}
	}
	return Plugin_Continue;
}

/** Once a second while someone is away on a tournament box (plan T5 Ruling
 *  8): a team whose rostered player is disconnected and not held spends one
 *  second, however many of its players are away. A hold still ends at
 *  sm_pug_leave_hold_max, as for a PUG. */
static void LeaveTeamTick()
{
	bool spending[3];
	for (int i = 0; i < g_iRosterCount; i++)
	{
		if (g_fAbsentSince[i] <= 0.0) continue;
		if (g_fHoldSince[i] > 0.0)
		{
			if (GetEngineTime() - g_fHoldSince[i] < g_cvLeaveHoldMax.FloatValue) continue;
			LeaveRelease(i);
			char held[MAX_NAME_LENGTH];
			LeaveNameOf(i, held, sizeof(held));
			PrintToChatAll("\x04[PUG]\x01 The hold on %s's reconnect time ran out. Their clock is running again.", held);
			LeaveEmitState(i, true);
		}
		int team = g_iRosterTeam[i];
		if (team == 1 || team == 2) spending[team] = true;
	}
	for (int team = 1; team <= 2; team++)
	{
		if (!spending[team]) continue;
		g_fTeamDcUsed[team] += 1.0;
		int left = LeaveTeamLeft(team);
		if (left <= 0)
		{
			LeaveTeamForfeit(team);
			return;
		}
		int threshold = left <= 10 ? 10 : left <= 30 ? 30 : left <= 60 ? 60 : 0;
		if (threshold != 0 && g_iTeamDcWarned[team] != threshold)
		{
			g_iTeamDcWarned[team] = threshold;
			PrintToChatAll("\x04[Match]\x01 Team %s has \x05%d seconds\x01 of reconnect time left. At zero it forfeits this game.", team == 1 ? "A" : "B", left);
		}
	}
}

/** The pool ran out (plan T5 Ruling 9): the team forfeits this game. No
 *  ABANDON, no abort, no ban; the absences are forgotten so nothing waits on
 *  anyone any more. */
static void LeaveTeamForfeit(int team)
{
	g_fTeamDcUsed[team] = float(g_cvDcTeamSeconds.IntValue);
	for (int i = 0; i < g_iRosterCount; i++)
	{
		g_fAbsentSince[i] = 0.0;
		g_fHoldSince[i] = 0.0;
	}
	g_bLeavePaused = false;
	g_bLeaveUnpausing = false;
	PrintToChatAll("\x04[Match]\x01 Team %s ran out of reconnect time and forfeits this game.", team == 1 ? "A" : "B");
	LogMessage("pug-match: team %s ran out of reconnect time in match %d", team == 1 ? "a" : "b", g_iMatchId);
	Tourney_Forfeit(team, "disconnect");
}

void LeaveAbandon(int slot)
{
	if (g_sAbandoner[0] == '\0') strcopy(g_sAbandoner, sizeof(g_sAbandoner), g_sRosterId[slot]);
	g_bSlotAbandoned[slot] = true;
	g_fAbsentUsed[slot] = float(g_cvLeaveBudget.IntValue);
	g_fAbsentSince[slot] = 0.0;
	LeaveJudgeAbandon();
	// The site makes the call (src/abandon.ts), from the same judgement read
	// back over rcon; this only tells the players what it will be.
	if (g_iAbandonLeader != 0)
		PrintToChatAll("\x04[PUG]\x01 %s did not reconnect in time. The match was already decided, so Team %s wins and it is rated. %s takes a loss and a ban.",
			g_sLeaveName[slot], g_iAbandonLeader == 1 ? "A" : "B", g_sLeaveName[slot]);
	else
		PrintToChatAll("\x04[PUG]\x01 %s did not reconnect in time. The match is over and counts as an abandon. Nobody else's rating changes; %s takes a loss and a ban.",
			g_sLeaveName[slot], g_sLeaveName[slot]);
	LogMessage("pug-match: %s (%s) abandoned match %d", g_sLeaveName[slot], g_sRosterId[slot], g_iMatchId);
	// Repeated from the heartbeat until the backend aborts the match: the UDP
	// log stream is lossy, and this line ends a match.
	EmitPug("ABANDON steamid=%s", g_sRosterId[slot]);
}

/** For Timer_Heartbeat. */
void LeaveHeartbeat()
{
	// Not once the site has ended the match as decided: MATCH_END carries it
	// from there, and a repeat would only make the site ask again.
	if (g_bAbandonEnded) return;
	for (int i = 0; i < g_iRosterCount; i++)
		if (g_bSlotAbandoned[i]) EmitPug("ABANDON steamid=%s", g_sRosterId[i]);
}

/** Whether `steamid` ran out of reconnect time in this match. */
bool LeaveIsAbandoner(const char[] steamid)
{
	int slot = RosterIndexOfId(steamid);
	return slot != -1 && g_bSlotAbandoned[slot];
}

/** ABANDON lines for the dump, one per abandoner, before END: the site's
 *  final word on who quit (pug-match 0.3.31; older sites skip the verb). */
void LeaveDumpLines()
{
	for (int i = 0; i < g_iRosterCount; i++)
		if (g_bSlotAbandoned[i]) DumpLine("ABANDON steamid=%s", g_sRosterId[i]);
}

/** Judge, once, whether the match was decided when the abandoner ran out.
 *  An answer that could not be worked out (a score read in flight) is tried
 *  again on the next call, which the site's STATUS read makes. */
void LeaveJudgeAbandon()
{
	if (g_bAbandonJudged || g_bAbandonEnded || g_sAbandoner[0] == '\0') return;
	g_bAbandonJudged = Gg_DecidedNow(g_iAbandonLeader, g_iAbandonGap, g_iAbandonBest);
	if (!g_bAbandonJudged) g_iAbandonLeader = 0;
}

/** sm_pug_abandon_end <token> <steamid64>
 *
 *  The site's answer to a confirmed abandon in a decided match (owner ruling
 *  2026-10-10): end the match here, like a !gg forfeit, with the score as it
 *  stands. The leading team wins on the score itself, and MATCH_END and the
 *  dump's END line carry abandon=<steamid64> so the site can word it.
 *
 *  Refused unless this server itself recorded that player as the abandoner
 *  AND judged the match decided at that moment AND the same team still leads.
 *  Idempotent: asked again after it worked, it answers PUGOK. */
public Action Cmd_AbandonEnd(int args)
{
	if (!TokenArgOk(args)) return Plugin_Handled;
	if (args < 2)
	{
		PrintToServer("PUGERR usage: sm_pug_abandon_end <token> <steamid64>");
		return Plugin_Handled;
	}
	char id[32];
	GetCmdArg(2, id, sizeof(id));
	if (!LeaveIsAbandoner(id))
	{
		PrintToServer("PUGERR not the abandoner");
		return Plugin_Handled;
	}
	if (g_bAbandonEnded)
	{
		PrintToServer("PUGOK already ended");
		return Plugin_Handled;
	}
	if (g_State != MS_Live)
	{
		PrintToServer("PUGERR not live");
		return Plugin_Handled;
	}
	LeaveJudgeAbandon();
	if (!g_bAbandonJudged || g_iAbandonLeader == 0)
	{
		PrintToServer("PUGERR not decided");
		return Plugin_Handled;
	}
	int a, b;
	Gg_Totals(a, b);
	int leadNow = a > b ? 1 : b > a ? 2 : 0;
	if (leadNow != g_iAbandonLeader)
	{
		PrintToServer("PUGERR leader changed");
		return Plugin_Handled;
	}
	g_bAbandonEnded = true;
	LogMessage("[pug] match %d: ended as decided after %s abandoned, team %s wins at a=%d b=%d on %s",
		g_iMatchId, g_sAbandoner, g_iAbandonLeader == 1 ? "a" : "b", a, b, g_sCurrentMap);
	// As Gg_ForfeitAs: a half already scored on this map is kept as a partial
	// map, and a technical pause is closed so nothing runs on in the ended game.
	if (!g_bPendingFinalize && !Gg_CurrentMapFinalized() && g_iRound1SurvPug != 0) FinalizeMap();
	Tech_CloseForForfeit();
	if (g_bLeavePaused) LeaveUnpauseNow();
	g_bLeavePaused = false;
	g_bLeaveUnpausing = false;
	EndMatchNow("abandon");
	PrintToServer("PUGOK ended winner=%s", g_iAbandonLeader == 1 ? "a" : "b");
	return Plugin_Handled;
}

#if defined AB_TEST
/** Rig-only test build: the cfgfp rig has no clients to disconnect, so this
 *  makes a roster slot the abandoner directly (and a resumed match live, which
 *  needs a ready-up otherwise). Never stage an AB_TEST build. */
public Action Cmd_AbTest(int args)
{
	char buf[8];
	GetCmdArg(1, buf, sizeof(buf));
	int slot = StringToInt(buf);
	if (slot < 0 || slot >= g_iRosterCount)
	{
		PrintToServer("PUGERR bad slot");
		return Plugin_Handled;
	}
	if (g_State == MS_Pending) g_State = MS_Live;
	strcopy(g_sLeaveName[slot], sizeof(g_sLeaveName[]), g_sRosterId[slot]);
	LeaveAbandon(slot);
	PrintToServer("PUGOK abtest abandoner=%s", g_sAbandoner);
	return Plugin_Handled;
}
#endif

/** " abandon=<steamid64>" for MATCH_END and the dump's END line once the
 *  match was ended as decided; empty otherwise, so older sites see the line
 *  they always did. */
void LeaveAbandonTail(char[] out, int maxlen)
{
	if (g_bAbandonEnded && g_sAbandoner[0] != '\0') Format(out, maxlen, " abandon=%s", g_sAbandoner);
	else out[0] = '\0';
}

/** The abandoner's name when the match was ended as decided, for the
 *  end-of-match text; false when it was not. */
bool LeaveEndedAsDecided(char[] name, int maxlen)
{
	if (!g_bAbandonEnded) return false;
	int slot = RosterIndexOfId(g_sAbandoner);
	if (slot == -1) strcopy(name, maxlen, g_sAbandoner);
	else LeaveNameOf(slot, name, maxlen);
	return true;
}

/** Whether this match ended because someone ran out of reconnect time. Read by
 *  the teardown to word its announcement; a function because the .sp includes
 *  this file last and never reads its globals directly. */
bool LeaveHasAbandoner()
{
	return g_sAbandoner[0] != '\0';
}

bool LeaveRotoblinPaused()
{
	return GetFeatureStatus(FeatureType_Native, "IsInPause") == FeatureStatus_Available && IsInPause();
}

/** Pause through Rotoblin's own !pause, so its pause panel, !ready flow and
 *  frozen-smoker-victim fix all apply. Rotoblin blocks a raw setpause from
 *  anyone else. */
void LeaveTryPause()
{
	if (g_bLeavePaused) return;
	if (g_State != MS_Live || g_bRoundEnded || InReadyUp()) return;
	if (LeaveRotoblinPaused())
	{
		// Already paused by a player: count it as ours so the return logic
		// still unpauses (or asks for !ready) when everyone is back.
		g_bLeavePaused = true;
		return;
	}
	int c = LeaveAnyTeamClient(0);
	if (c == -1) return;
	// Rotoblin would announce "<c> called a pause!", naming whoever was
	// borrowed. Say who disconnected instead (older Rotoblin: unchanged).
	char notice[192];
	int away = LeaveFirstAbsent();
	int lagged = away >= 0 ? -1 : LeaveFirstLagOut();
	if (away >= 0 || lagged >= 0)
	{
		if (away >= 0) FormatEx(notice, sizeof(notice), "Game paused: %s disconnected.", g_sLeaveName[away]);
		else FormatEx(notice, sizeof(notice), "Game paused: %s lost connection.", g_sLeaveName[lagged]);
		ReplaceString(notice, sizeof(notice), "{", "("); // no color tags from a name
	}
	else strcopy(notice, sizeof(notice), "Game paused for a disconnected player.");
	bool noticeOk = GetFeatureStatus(FeatureType_Native, "RotoblinSetPauseNotice") == FeatureStatus_Available;
	if (noticeOk) RotoblinSetPauseNotice(notice);
	// Exempt from the pause budget and the pause ceiling: this is a disconnect,
	// not a team spending one of its pauses. See pug-pause.inc.
	PauseAllowInternal();
	FakeClientCommand(c, "sm_pause");
	// Rotoblin clears it itself; clear again in case sm_pause never reached it.
	if (noticeOk) RotoblinSetPauseNotice("");
	g_bLeavePaused = true;
}

void LeaveUnpauseNow()
{
	// The staff freeze holds the pause; Tourney_Lift calls this once lifted, so nothing is lost.
	if (TourneyFrozen()) return;
	g_bLeavePaused = false;
	if (!LeaveRotoblinPaused()) return;
	// Rotoblin unpauses on a short countdown once both teams are ready.
	int surv = LeaveAnyTeamClient(TEAM_SURVIVOR);
	int inf = LeaveAnyTeamClient(TEAM_INFECTED);
	if (surv != -1) FakeClientCommand(surv, "sm_ready");
	if (inf != -1) FakeClientCommand(inf, "sm_ready");
}

/** A connected human on `team`, or on either side when team is 0. */
int LeaveAnyTeamClient(int team)
{
	for (int c = 1; c <= MaxClients; c++)
	{
		if (!IsClientInGame(c) || IsFakeClient(c)) continue;
		int t = GetClientTeam(c);
		if (team == 0 ? (t == TEAM_SURVIVOR || t == TEAM_INFECTED) : t == team) return c;
	}
	return -1;
}

// ---------- admin control of one player's allowance ----------
//
// The owner lost a ranked match to this clock while trying to stop it for a
// player who was seconds from reconnecting (2026-09-21). These four verbs are
// what the website's live board sends over rcon.

void LeaveHold(int slot)
{
	// A second hold is a no-op and does NOT restart the ceiling.
	if (g_fHoldSince[slot] > 0.0) return;
	float now = GetEngineTime();
	g_fAbsentUsed[slot] += now - g_fAbsentSince[slot];
	g_fAbsentSince[slot] = now;
	g_fHoldSince[slot] = now;
}

void LeaveRelease(int slot)
{
	if (g_fHoldSince[slot] <= 0.0) return;
	g_fHoldSince[slot] = 0.0;
	if (g_fAbsentSince[slot] > 0.0) g_fAbsentSince[slot] = GetEngineTime();
	// So the 60, 30 and 10 second warnings are announced again if they had
	// already been before the hold.
	g_iLeaveWarned[slot] = 0;
}

/** A slot subbed out (pug-tourney.inc): whatever it was spending or holding
 *  is forgotten, so a replaced player who never comes back is not an
 *  abandon. If the pause was waiting for them alone, it is handed to the
 *  teams to lift. */
void LeaveForget(int slot)
{
	if (slot < 0 || slot >= MAX_ROSTER) return;
	g_fAbsentSince[slot] = 0.0;
	g_fHoldSince[slot] = 0.0;
	g_iLeaveWarned[slot] = 0;
	if (g_bLeavePaused && !LeaveAnyAbsent())
	{
		g_bLeavePaused = false;
		g_bLeaveUnpausing = false;
		PrintToChatAll("\x04[PUG]\x01 Nobody is missing any more. Both teams type \x05!ready\x01 to unpause.");
	}
}

/** Seconds until the ceiling releases this slot's hold, 0 when not held. */
int LeaveHoldLeft(int slot)
{
	if (g_fHoldSince[slot] <= 0.0) return 0;
	int left = RoundToCeil(g_cvLeaveHoldMax.FloatValue - (GetEngineTime() - g_fHoldSince[slot]));
	return left < 0 ? 0 : left;
}

/** A name for chat. g_sLeaveName is only set at a disconnect, and a backend
 *  match leaves g_sRosterName empty, so a connected player is asked directly. */
void LeaveNameOf(int slot, char[] out, int maxlen)
{
	int client = ClientOfSlot(slot);
	if (client != -1) GetClientName(client, out, maxlen);
	else if (g_sLeaveName[slot][0] != '\0') strcopy(out, maxlen, g_sLeaveName[slot]);
	else strcopy(out, maxlen, g_sRosterId[slot]);
}

/** The new state, on the log stream, so the website's board updates the same
 *  way it does for a real disconnect. LEAVE for someone who is gone, with the
 *  optional keys a parser older than 0.3.4 ignores; RETURN for someone who is
 *  here, because "connected, this much left" is exactly what RETURN says. */
void LeaveEmitState(int slot, bool autoRelease)
{
	int left = LeaveRemaining(slot);
	if (g_fAbsentSince[slot] <= 0.0)
	{
		EmitPug("RETURN steamid=%s remaining=%d", g_sRosterId[slot], left);
		return;
	}
	EmitPug("LEAVE steamid=%s remaining=%d held=%d hold_left=%d auto=%d",
		g_sRosterId[slot], left, g_fHoldSince[slot] > 0.0 ? 1 : 0, LeaveHoldLeft(slot), autoRelease ? 1 : 0);
}

/** The rcon answer. The backend writes its board from THIS, not from the log
 *  line above, which rides lossy UDP. */
void LeaveReply(int slot)
{
	PrintToServer("PUGOK leave steamid=%s absent=%d remaining=%d held=%d hold_left=%d",
		g_sRosterId[slot], g_fAbsentSince[slot] > 0.0 ? 1 : 0, LeaveRemaining(slot),
		g_fHoldSince[slot] > 0.0 ? 1 : 0, LeaveHoldLeft(slot));
}

/** sm_pug_leave <token> <steamid64> hold|release|add <seconds>|end
 *
 *  hold    freeze a dropped player's allowance until release, their return, or
 *          sm_pug_leave_hold_max. Refused for someone who is connected.
 *  release resume it. Idempotent: releasing nothing answers PUGOK with the
 *          state as it is, so a retried release is harmless.
 *  add     more allowance, for anyone rostered, connected or not, so an admin
 *          can grant time before a flaky player drops again. Capped so the
 *          allowance never exceeds an hour.
 *  end     the allowance is gone: Timer_LeaveClock sees zero on its next tick
 *          and the ordinary ABANDON path runs. Refused for someone connected;
 *          ending a match with everyone present is a cancel, not an abandon.
 *
 *  Nothing the caller typed is ever printed back. */
public Action Cmd_Leave(int args)
{
	if (!TokenArgOk(args)) return Plugin_Handled;
	if (args < 3)
	{
		PrintToServer("PUGERR usage: sm_pug_leave <token> <steamid64> hold|release|add <seconds>|end");
		return Plugin_Handled;
	}
	if (g_sAbandoner[0] != '\0')
	{
		PrintToServer("PUGERR match already abandoned");
		return Plugin_Handled;
	}
	if (!LeaveTracking())
	{
		PrintToServer("PUGERR leave tracking is off");
		return Plugin_Handled;
	}
	char id[32];
	char verb[16];
	GetCmdArg(2, id, sizeof(id));
	GetCmdArg(3, verb, sizeof(verb));
	int slot = RosterIndexOfId(id);
	if (slot == -1)
	{
		PrintToServer("PUGERR not rostered");
		return Plugin_Handled;
	}
	bool absent = g_fAbsentSince[slot] > 0.0;
	char name[MAX_NAME_LENGTH];
	LeaveNameOf(slot, name, sizeof(name));

	if (StrEqual(verb, "hold"))
	{
		if (!absent)
		{
			PrintToServer("PUGERR not dropped");
			return Plugin_Handled;
		}
		if (g_fHoldSince[slot] <= 0.0)
		{
			LeaveHold(slot);
			PrintToChatAll("\x04[PUG]\x01 An admin put %s's reconnect clock on hold.", name);
		}
	}
	else if (StrEqual(verb, "release"))
	{
		if (g_fHoldSince[slot] > 0.0)
		{
			LeaveRelease(slot);
			int left = LeaveRemaining(slot);
			PrintToChatAll("\x04[PUG]\x01 %s's reconnect clock is running again (\x05%d:%02d\x01 left).", name, left / 60, left % 60);
		}
	}
	else if (StrEqual(verb, "add"))
	{
		if (args < 4)
		{
			PrintToServer("PUGERR usage: sm_pug_leave <token> <steamid64> hold|release|add <seconds>|end");
			return Plugin_Handled;
		}
		char buf[16];
		GetCmdArg(4, buf, sizeof(buf));
		int secs = StringToInt(buf);
		if (secs < 1 || secs > 3600)
		{
			PrintToServer("PUGERR bad seconds");
			return Plugin_Handled;
		}
		int room = 3600 - LeaveRemaining(slot);
		if (room <= 0)
		{
			PrintToServer("PUGERR allowance is already at its maximum");
			return Plugin_Handled;
		}
		if (secs > room) secs = room;
		// Plan T5: on a tournament box the time is the team's.
		if (LeaveTeamMode()) g_fTeamDcUsed[g_iRosterTeam[slot]] -= float(secs);
		else g_fAbsentUsed[slot] -= float(secs);
		g_iLeaveWarned[slot] = 0;
		int left = LeaveRemaining(slot);
		PrintToChatAll("\x04[PUG]\x01 An admin gave %s more reconnect time (\x05%d:%02d\x01 left).", name, left / 60, left % 60);
	}
	else if (StrEqual(verb, "end"))
	{
		if (!absent)
		{
			PrintToServer("PUGERR not dropped");
			return Plugin_Handled;
		}
		g_fHoldSince[slot] = 0.0;
		if (LeaveTeamMode()) g_fTeamDcUsed[g_iRosterTeam[slot]] = float(g_cvDcTeamSeconds.IntValue);
		else g_fAbsentUsed[slot] = float(g_cvLeaveBudget.IntValue);
		g_fAbsentSince[slot] = GetEngineTime();
		PrintToChatAll("\x04[PUG]\x01 An admin ended %s's reconnect time.", name);
	}
	else
	{
		PrintToServer("PUGERR unknown action");
		return Plugin_Handled;
	}

	LeaveReply(slot);
	LeaveEmitState(slot, false);
	return Plugin_Handled;
}

/** STATUS lines for sm_pug_status, which the backend reads to confirm an abandon. */
void LeaveStatus()
{
	DumpLine("STATUS leave abandoner=%s budget=%d autounpause=%d paused=%d holdmax=%d",
		g_sAbandoner[0] == '\0' ? "none" : g_sAbandoner,
		g_cvLeaveBudget.IntValue, g_cvLeaveAutoUnpause.IntValue, g_bLeavePaused ? 1 : 0,
		g_cvLeaveHoldMax.IntValue);
	// 0.3.57: a line of its own, so src/abandon.ts's "STATUS leave slot=" match is untouched.
	for (int i = 0; i < g_iRosterCount; i++)
		if (g_bLagOut[i] || g_iLagTicks[i] > 0)
			DumpLine("STATUS lagout slot=%d steamid=%s out=%d ticks=%d secs=%d", i, g_sRosterId[i],
				g_bLagOut[i] ? 1 : 0, g_iLagTicks[i], g_bLagOut[i] ? RoundToFloor(GetEngineTime() - g_fLagSince[i]) : 0);
	for (int i = 0; i < g_iRosterCount; i++)
	{
		// != rather than <=: an admin add takes used below zero, and that slot
		// is exactly one worth seeing here.
		if (g_fAbsentUsed[i] == 0.0 && g_fAbsentSince[i] <= 0.0) continue;
		DumpLine("STATUS leave slot=%d steamid=%s absent=%d remaining=%d held=%d hold_left=%d",
			i, g_sRosterId[i], g_fAbsentSince[i] > 0.0 ? 1 : 0, LeaveRemaining(i),
			g_fHoldSince[i] > 0.0 ? 1 : 0, LeaveHoldLeft(i));
	}
	// 0.3.31: every abandoner, the first included (the line above is the first
	// only, kept for sites older than 0.3.31).
	for (int i = 0; i < g_iRosterCount; i++)
		if (g_bSlotAbandoned[i]) DumpLine("STATUS abandon steamid=%s", g_sRosterId[i]);
	// Owner ruling 2026-10-10: src/abandon.ts reads this in the same confirm.
	// With an abandoner it is the judgement made when they ran out (at=abandon),
	// otherwise what the rule says right now (at=now), for staff.
	int leader, gap, best;
	bool known;
	if (g_sAbandoner[0] != '\0')
	{
		LeaveJudgeAbandon();
		leader = g_iAbandonLeader;
		gap = g_iAbandonGap;
		best = g_iAbandonBest;
		known = g_bAbandonJudged;
	}
	else known = Gg_DecidedNow(leader, gap, best);
	DumpLine("STATUS gg decided=%s gap=%d ceiling=%d known=%d at=%s ended=%d",
		leader == 1 ? "a" : leader == 2 ? "b" : "none", gap, best, known ? 1 : 0,
		g_sAbandoner[0] != '\0' ? "abandon" : "now", g_bAbandonEnded ? 1 : 0);
	// Plan T5. Not "STATUS leave abandoner=", which src/abandon.ts reads.
	DumpLine("STATUS leave team mode=%d seconds=%d used_a=%d used_b=%d",
		LeaveTeamMode() ? 1 : 0, g_cvDcTeamSeconds.IntValue, LeaveTeamUsed(1), LeaveTeamUsed(2));
}

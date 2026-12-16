// Run with plugin/test-saferoom-lock.sh. Stub the engine and the committed
// panel lookup. Count attempted joins even when a full team refuses them.
#pragma semicolon 1
#pragma newdecls required
#define MaxClients 10
#define TEAM_SPEC 1
#define TEAM_SURVIVOR 2
#define TEAM_INFECTED 3
#define BOOK_SIDE_A 1
#define BOOK_SIDE_B 2
#define BOOK_WATCH 3
#define BOOK_UNKNOWN -1
#define INVALID_ADMIN_ID -1
#define BOOK_PLACE_TRIES 8
#define LOCK_ATTEMPT_CAP 6
#define SEED_HOLD_SECS 10.0

enum { MS_None, MS_Pending, MS_Live, MS_Ended }
enum { Plugin_Continue }
enum struct Cvar
{
	bool BoolValue;
	int IntValue;
}
Cvar g_cvTeamLock, g_cvMinOrient;
bool g_bSelfStarted = true, g_bSeedHold, saferoomMode = true, g_bBookPlace[11];
int g_iBookFirst = 1, g_iClientRoster[11], g_iRosterTeam[11], g_iPugSide[3];
int g_iLockAttempts[11], g_iBookTries[11], g_iBookRole[11], g_State = MS_Live;
int roles[11], teams[11], moves[11];
float g_fSeedHoldUntil;

bool Book_Active() { return true; }
bool Book_Saferoom() { return saferoomMode; }
bool IsClientInGame(int c) { return true; }
bool IsFakeClient(int c) { return false; }
bool IsClientSourceTV(int c) { return false; }
bool TeamLockActive() { return g_cvTeamLock.BoolValue; }
bool Tourney_SlotOut(int slot) { return false; }
int GetClientTeam(int c) { return teams[c]; }
int Book_RoleOf(int c) { return roles[c]; }
int GetUserAdmin(int c) { return c == 1 ? 1 : INVALID_ADMIN_ID; }
int Book_TeamOfSide(int r) { return g_iPugSide[r]; }
bool Book_HasRoom(int t)
{
	int n;
	for (int i = 1; i <= MaxClients; i++) if (teams[i] == t) n++;
	return n < 4;
}
void Book_Tell(int c, const char[] txt) {}
void ChangeClientTeam(int c, int t) { teams[c] = t; moves[c]++; }
void FakeClientCommand(int c, const char[] cmd)
{
	int t = cmd[3] == 's' ? TEAM_SURVIVOR : TEAM_INFECTED;
	if (Book_HasRoom(t)) teams[c] = t;
	moves[c]++;
}
bool RatesHold(int c, int t) { return false; }
float GetEngineTime() { return 1.0; }
void SweepUnrostered() {}
void PugDebug(const char[] fmt, any ...) {}

#include "lock.inc"

public int main()
{
	g_cvMinOrient.IntValue = 3;
	g_cvTeamLock.BoolValue = true;
	g_iPugSide[1] = 2;
	g_iPugSide[2] = 3;
	for (int i = 1; i <= MaxClients; i++)
	{
		roles[i] = i % 2 ? 1 : 2;
		teams[i] = roles[i] + 1;
		g_iRosterTeam[i] = roles[i];
		g_iClientRoster[i] = i;
	}
	// Match 1509. Two coaches (one admin) sit out and two new subs arrive.
	roles[1] = roles[2] = 0;
	teams[1] = teams[2] = teams[9] = teams[10] = TEAM_SPEC;
	g_iClientRoster[9] = g_iClientRoster[10] = -1;
	g_bBookPlace[9] = g_bBookPlace[10] = true;
	Timer_TeamLock(0);
	if (moves[1] || moves[2]) return 1;
	if (teams[9] != 2 || teams[10] != 3) return 2;

	// Next map auto-seats the coaches first. Both subs have stats now.
	g_iClientRoster[9] = 9;
	g_iClientRoster[10] = 10;
	teams[1] = 2;
	teams[2] = 3;
	teams[9] = teams[10] = TEAM_SPEC;
	g_bSeedHold = true;
	Timer_TeamLock(0);
	Timer_TeamLock(0);
	if (teams[1] != 1 || teams[2] != 1 || teams[9] != 2 || teams[10] != 3) return 3;
	g_bSeedHold = false;
	for (int i = 3; i <= 10; i++) teams[i] = 5 - teams[i];
	Timer_TeamLock(0);
	if (g_iPugSide[1] != 3 || teams[9] != 3 || teams[10] != 2) return 4;

	// Swap two players at 4v4, then bring one coach back on a different side.
	roles[9] = 2;
	roles[10] = 1;
	Timer_TeamLock(0);
	Timer_TeamLock(0);
	if (teams[9] != 2 || teams[10] != 3 || g_iRosterTeam[9] != 1) return 5;
	roles[9] = 0;
	roles[1] = 2;
	Timer_TeamLock(0);
	Timer_TeamLock(0);
	if (teams[9] != 1 || teams[1] != 2) return 6;

	// Empty commit, then start with side B first and everyone spectating.
	for (int i = 1; i <= 10; i++) roles[i] = 0;
	Timer_TeamLock(0);
	for (int i = 1; i <= 10; i++) if (teams[i] != 1) return 7;
	g_iBookFirst = 2;
	roles[1] = 2;
	roles[2] = 1;
	Timer_TeamLock(0);
	if (teams[2] != 2 || teams[1] != 3 || ObserveSurvivorPugTeam() != 2) return 8;

	// Disabled lock, ordinary scrim, backend-issued match.
	g_cvTeamLock.BoolValue = false;
	roles[1] = 0;
	Timer_TeamLock(0);
	if (teams[1] != 3) return 9;
	g_cvTeamLock.BoolValue = true;
	saferoomMode = false;
	teams[1] = 1;
	Timer_TeamLock(0);
	if (teams[1] != 3) return 10;
	saferoomMode = true;
	g_bSelfStarted = false;
	teams[1] = 1;
	Timer_TeamLock(0);
	if (teams[1] != 3) return 11;
	return 0;
}

// pug-realscore.inc: health-run scoring as the real score (0.3.53).
//
// l4dscores 8.5.9-riverside12 can run a map under rule hr2 for real
// (l4d_score_mode 1, latched per map at the first half's start): its score
// board writes the hr2 total into the engine's round score, so everything here
// that reads the engine score already reads hr2. This file only adds what the
// design (docs/superpowers/specs/2026-12-03-health-run-scoring-real-mode-design.md)
// asks of pug-match:
//
//  - per half, the effective mode (Score_GetScoreMode, missing = 0 stock);
//  - in mode 1, a check of the engine score against the held hr2 half
//    (Score_GetAltHalf2 walk + tank + door). When they differ the board lost
//    its hold, so the hr2 total is the score and a line goes to the site:
//      SCORE_NOTE kind=board_lost map=<map> half=<h> engine=<n> hr2=<n>
//    In mode 1 with no hr2 half held at all the engine score stands and
//      SCORE_NOTE kind=hr2_missing map=<map> half=<h> engine=<n>
//    goes out instead;
//  - ROUND_PARTS rule=hr2 with stock=<n> (Score_GetStockHalf) in mode 1, and
//    (0.3.54) the parts from Score_GetStockParts when l4dscores has it;
//  - scoring=std|hr2|mixed on MATCH_END and the dump END line, from the modes
//    of the halves this server scored (absent when it scored none);
//  - the !gg / abandon ceiling and LIVEHUD sc=hr2: in mode 1.
//
// Every native here is optional and feature-checked. With an l4dscores that
// has none of them (riverside11 and older) the mode is always 0 and every line
// is exactly 0.3.52's.

// The modes of the halves scored this match: bit 1 stock, bit 2 health-run.
int g_iRealModesSeen;
// The half read at round_end: its mode, and in mode 1 the hr2 total and the
// stock score l4dscores reports for it (-1 when unknown).
int g_iRealHalfMode;
int g_iRealHalfHr2 = -1;
int g_iRealHalfStock = -1;
// The half read at round_end had gone live (g_bHalfWasLive then).
bool g_bRealHalfLive;

/** The most a survivor half can score under hr2: 1100 walking + 300 tank + 500 door. */
#define REAL_HR2_HALF_MAX 1900

void RealScore_MarkOptional()
{
	MarkNativeAsOptional("Score_GetScoreMode");
	MarkNativeAsOptional("Score_GetStockHalf");
	MarkNativeAsOptional("Score_GetLiveHealthRun");
	MarkNativeAsOptional("Score_GetHalfCeiling");
	MarkNativeAsOptional("Score_GetStockParts");
}

/** ROUND_PARTS in mode 1 (0.3.54): overwrite the netprop parts with
 *  Score_GetStockParts', the engine's own stock breakdown (the health bonus
 *  netprop may show the team health % there). Leaves them alone in stock mode
 *  or when l4dscores lacks the native. */
void RealScore_StockParts(int &comp, int &dist, int &hb, int &mult)
{
	if (g_iRealHalfMode != 1) return;
	if (GetFeatureStatus(FeatureType_Native, "Score_GetStockParts") != FeatureStatus_Available) return;
	int c, d, h, m;
	if (!Score_GetStockParts(c, d, h, m)) return;
	comp = c;
	dist = d;
	hb = h;
	mult = m;
}

/** The effective mode for the current map: 1 health-run, else 0 (stock), and
 *  0 whenever l4dscores has no Score_GetScoreMode. */
int RealScore_Mode()
{
	if (GetFeatureStatus(FeatureType_Native, "Score_GetScoreMode") != FeatureStatus_Available) return 0;
	return Score_GetScoreMode() == 1 ? 1 : 0;
}

/** A half has ended: read its mode and, in mode 1, its hr2 total and stock
 *  score, while l4dscores still holds them (until the next round_start). Called
 *  from Event_RoundEnd once per half, before the score is used. */
void RealScore_CaptureHalf()
{
	g_iRealHalfMode = RealScore_Mode();
	g_bRealHalfLive = g_bHalfWasLive;
	g_iRealHalfHr2 = -1;
	g_iRealHalfStock = -1;
	if (g_iRealHalfMode != 1) return;
	if (GetFeatureStatus(FeatureType_Native, "Score_GetAltHalf2") == FeatureStatus_Available)
	{
		int walk, tank, door, tdp;
		float len, pool, share;
		if (Score_GetAltHalf2(walk, tank, door, tdp, len, pool, share)) g_iRealHalfHr2 = walk + tank + door;
	}
	if (GetFeatureStatus(FeatureType_Native, "Score_GetStockHalf") == FeatureStatus_Available)
	{
		int stockScore;
		if (Score_GetStockHalf(stockScore) && stockScore >= 0) g_iRealHalfStock = stockScore;
	}
}

/** The score to credit for the half just read from the engine. Stock mode:
 *  the engine's, untouched. Mode 1: the engine's when it equals the held hr2
 *  total, else the hr2 total with a SCORE_NOTE (the board lost its hold). Also
 *  records the half's mode for scoring=. Called once per scored half. */
int RealScore_Settle(int half, int engine)
{
	g_iRealModesSeen |= (g_iRealHalfMode == 1) ? 2 : 1;
	if (g_iRealHalfMode != 1) return engine;
	if (g_iRealHalfHr2 < 0)
	{
		// A half that never went live scores 0 and l4dscores holds no half for
		// it: nothing to report.
		if (engine == 0 && !g_bRealHalfLive) return engine;
		EmitPug("SCORE_NOTE kind=hr2_missing map=%s half=%d engine=%d", g_sCurrentMap, half, engine);
		LogError("[pug] health-run map with no hr2 half held (half %d, engine score %d kept)", half, engine);
		return engine;
	}
	if (engine == g_iRealHalfHr2) return engine;
	EmitPug("SCORE_NOTE kind=board_lost map=%s half=%d engine=%d hr2=%d", g_sCurrentMap, half, engine, g_iRealHalfHr2);
	LogError("[pug] health-run half %d: engine score %d is not the hr2 total %d, using %d", half, engine, g_iRealHalfHr2, g_iRealHalfHr2);
	return g_iRealHalfHr2;
}

/** ROUND_PARTS' rule word and, in mode 1, the stock= field. */
void RealScore_PartsTail(char[] out, int maxlen)
{
	if (g_iRealHalfMode != 1) strcopy(out, maxlen, " rule=std");
	else if (g_iRealHalfStock >= 0) FormatEx(out, maxlen, " rule=hr2 stock=%d", g_iRealHalfStock);
	else strcopy(out, maxlen, " rule=hr2");
}

/** " scoring=std|hr2|mixed" for MATCH_END and the dump END line, or "" when no
 *  half was scored on this server. */
void RealScore_EndTail(char[] out, int maxlen)
{
	switch (g_iRealModesSeen)
	{
		case 1: strcopy(out, maxlen, " scoring=std");
		case 2: strcopy(out, maxlen, " scoring=hr2");
		case 3: strcopy(out, maxlen, " scoring=mixed");
		default: out[0] = '\0';
	}
}

/** !gg / abandon: could any remaining half of this match be scored under
 *  health-run scoring? True when a half of it already was (bit 2), the current
 *  map runs it, or l4d_score_mode reads 1 now (l4dscores may latch it on a
 *  later map). Errs towards true: the ceiling only grows. */
bool RealScore_MatchMayBeHealthRun()
{
	if (g_iRealModesSeen & 2) return true;
	if (RealScore_Mode() == 1) return true;
	ConVar cv = FindConVar("l4d_score_mode");
	return cv != null && cv.IntValue == 1;
}

/** !gg / abandon: the health-run ceiling for a survivor half on the current
 *  map: Score_GetHalfCeiling() when it gives one (> 0), else the rule's
 *  maximum 1900. */
int RealScore_CurrentMapHalfCeiling()
{
	if (GetFeatureStatus(FeatureType_Native, "Score_GetHalfCeiling") == FeatureStatus_Available)
	{
		int c = Score_GetHalfCeiling();
		if (c > 0) return c;
	}
	return REAL_HR2_HALF_MAX;
}

/** !gg / abandon (0.3.54): the health-run ceiling for a survivor half on a
 *  later map: the most a half can score under the hr2 settings in force
 *  (Score_GetHrConfig): the larger of the walk cap and the walk fallback (a
 *  map with no valid length pays the fallback), plus the tank damage and
 *  tank health parts and the door, each rounded on its own as l4dscores pays
 *  them. Never below the default rule's 1900, so the ceiling only grows;
 *  1900 when l4dscores lacks the native. Later maps read the cvars again, so
 *  a set below the default is not trusted to stay. */
int RealScore_LaterMapHalfCeiling()
{
	if (GetFeatureStatus(FeatureType_Native, "Score_GetHrConfig") != FeatureStatus_Available) return REAL_HR2_HALF_MAX;
	float v[11];
	char token[8];
	Score_GetHrConfig(v, token, sizeof(token));
	float walk = v[1] > v[2] ? v[1] : v[2];
	int c = RoundToNearest(walk) + RoundToNearest(v[3]) + RoundToNearest(v[4]) + RoundToNearest(v[5]);
	return c > REAL_HR2_HALF_MAX ? c : REAL_HR2_HALF_MAX;
}

/** LIVEHUD's sc= in mode 1: " sc=hr2:<walk>,<tank>,<door>,<banked>,<ifFinish>,<toBeat>",
 *  or "" (the caller then sends the stock sc= as before). */
void RealScore_LiveHud(char[] out, int maxlen)
{
	out[0] = '\0';
	if (RealScore_Mode() != 1) return;
	if (GetFeatureStatus(FeatureType_Native, "Score_GetLiveHealthRun") != FeatureStatus_Available) return;
	int walk, tank, door, banked, ifFinish, toBeat;
	if (!Score_GetLiveHealthRun(walk, tank, door, banked, ifFinish, toBeat)) return;
	FormatEx(out, maxlen, " sc=hr2:%d,%d,%d,%d,%d,%d", walk, tank, door, banked, ifFinish, toBeat);
}

void RealScore_Reset()
{
	g_iRealModesSeen = 0;
	g_iRealHalfMode = 0;
	g_iRealHalfHr2 = -1;
	g_iRealHalfStock = -1;
	g_bRealHalfLive = false;
}

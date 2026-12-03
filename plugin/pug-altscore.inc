// pug-altscore.inc: health-run scoring (rules hr1 and hr2), shadow only.
//
// l4dscores computes each half under the alt rule and holds the result from its
// round_end Pre hook until the next round_start (Score_GetAltHalf). This file
// reads it once per finished half in pug-match's own round_end handler (the
// delayed score read runs 2 to 8 seconds later, possibly after round_start has
// cleared it), holds it as the pending record, and sends it as one ALT_ROUND
// line where the half is finished, keeping a copy for the dump's ALT lines, so
// a lost datagram is filled in when the backend collects the result. Nothing
// here feeds a real score: the native is optional and feature-checked, and when
// it is missing (today's l4dscores) or returns false (l4d_score_alt 0, or no
// finished half held) nothing is sent and nothing is stored.
//
// The health curve (0.3.47): when l4dscores also has Score_GetAltCurve (checked
// on its own, so a l4dscores with only Score_GetAltHalf still sends the rest),
// the same body ends with
//   curve=<21 comma separated ints, team health % at 0, 5, .., 100% of the map, -1 not reached>
//   tankat=<open>,<close>   (the covered figure 0..100 at the tank window, -1 none)
// Without the native the two fields are absent, as an older site expects.
//
// Rule hr2 (0.3.52): when l4dscores also has Score_GetAltHalf2 (checked on its
// own) and it returns true, the line goes out as rule=hr2 with walk=, tank= and
// door= the hr2 integers, and four fields after in= and before curve=:
//   len=<map length, %.1f> wp=<walking pool, %.2f> td=<tank damage share 0..1, %.3f> tdp=<tank damage points>
// Everything else (the nine raw components, wm=, dm=, the tank fields, in=)
// still comes from Score_GetAltHalf, which keeps returning hr1's numbers, so one
// line carries what the site needs to work out both rules. Without the native,
// or when it returns false, the line is exactly the rule=hr1 line above.
//
// Hold finales and settings (0.3.54): on a rule=hr2 line, after tdp= and
// before curve=, two more fields, each only when l4dscores has its native
// (checked on its own):
//   hold=<horde ground in units, %.1f>   (Score_GetAltHold; 0.0 off a hold
//                                         finale; len= is then the effective
//                                         length, the map's own plus this)
//   cfg=<the 11 hr2 rule numbers>       (Score_GetHrConfig's token, as is:
//                                         walk_rate,walk_cap,walk_fallback,
//                                         tank_damage,tank_health,door,
//                                         temp_weight,revive_weight,pills_value,
//                                         hold_points,hold_secs)
// An older site ignores both (its key=value parser skips unknown keys).
//
// The line format is pinned by src/logParse.ts parseAltFields (UDP ALT_ROUND)
// and src/dumpParse.ts (dump ALT), which share the fields after the verb.

#define ALT_SLOTS 64
// The longest body is 699 characters: a 63 character map, every int at 11
// characters (-2147483648), every raw float at 14 (-2147483648.00, far beyond
// any real store), curve and tankat at their widest (21 x "100", "100,100",
// 105 characters with their spaces), and hr2's four fields at their widest
// (" len=" + 13, " wp=" + 14, " td=" + 15, " tdp=" + 11: 71 more, the rule name
// is the same length), then 0.3.54's " hold=" + 13 (19) and " cfg=" + a token
// of at most 99 (l4dscores documents 98; AltCfgField cuts it at
// ALT_CFG_TOKEN_LEN - 1 = 99 anyway): 105. 720 leaves room; the UDP line is
// "ALT_ROUND " + body (at most 709 of EmitPug's 768; PugLog then adds
// "PUG " + a 64 character token + " ", 778 of its 976) and the dump line
// "ALT " + body (at most 703 of DumpLine's 1024). The asserts below fail the
// build if a buffer here or there shrinks past that.
#define ALT_BODY_LEN 720
#define ALT_BODY_MAX 699
#define ALT_CFG_TOKEN_LEN 100
// EmitPug's and DumpLine's buffers (pug-match.sp), restated for the asserts.
#define ALT_EMITPUG_LEN 768
#define ALT_DUMPLINE_LEN 1024
#assert ALT_BODY_MAX < ALT_BODY_LEN
#assert ALT_BODY_LEN + 10 <= ALT_EMITPUG_LEN
#assert ALT_BODY_LEN + 4 <= ALT_DUMPLINE_LEN
#define ALT_CURVE_POINTS 21

// One record per finished half for the whole match, in the order played: the
// line's fields after the verb, exactly as they were sent.
char g_sAltBody[ALT_SLOTS][ALT_BODY_LEN];
int g_iAltCount;

// The half read at round_end and not yet sent: its line body, and whether one
// is held.
char g_sAltPending[ALT_BODY_LEN];
bool g_bAltPending;

/** The words parseAltFields accepts for Score_GetAltHalf's tankBy. */
void AltTankByName(int by, char[] out, int maxlen)
{
	switch (by)
	{
		case 1: strcopy(out, maxlen, "surv");
		case 2: strcopy(out, maxlen, "other");
		case 3: strcopy(out, maxlen, "gone");
		default: strcopy(out, maxlen, "none");
	}
}

/** A curve point or tank position as sent: -1..100 (anything else is -1, so a
 *  bad value can never make the backend refuse the field). */
int AltCurveValue(int v)
{
	if (v < 0) return -1;
	return v > 100 ? 100 : v;
}

/** " curve=a,b,..,u tankat=o,c" for the held half, or "" when l4dscores has no
 *  Score_GetAltCurve or holds no half. */
void AltCurveFields(char[] out, int maxlen)
{
	out[0] = '\0';
	if (GetFeatureStatus(FeatureType_Native, "Score_GetAltCurve") != FeatureStatus_Available) return;
	int curve[ALT_CURVE_POINTS];
	int tankOpen, tankClose;
	if (!Score_GetAltCurve(curve, tankOpen, tankClose)) return;
	strcopy(out, maxlen, " curve=");
	char v[8];
	for (int i = 0; i < ALT_CURVE_POINTS; i++)
	{
		FormatEx(v, sizeof(v), i == 0 ? "%d" : ",%d", AltCurveValue(curve[i]));
		StrCat(out, maxlen, v);
	}
	FormatEx(v, sizeof(v), "%d", AltCurveValue(tankOpen));
	StrCat(out, maxlen, " tankat=");
	StrCat(out, maxlen, v);
	FormatEx(v, sizeof(v), ",%d", AltCurveValue(tankClose));
	StrCat(out, maxlen, v);
}

/** " len=.. wp=.. td=.. tdp=.." for the held half under hr2, with the hr2
 *  walk, tank and door written over the hr1 ones, or "" (and the three left
 *  alone) when l4dscores has no Score_GetAltHalf2 or it returns false. The
 *  rule name to send follows from whether out is empty. */
void AltHr2Fields(int &walk, int &tank, int &door, char[] out, int maxlen)
{
	out[0] = '\0';
	if (GetFeatureStatus(FeatureType_Native, "Score_GetAltHalf2") != FeatureStatus_Available) return;
	int walk2, tank2, door2, tankDmgPts;
	float mapLength, walkPool, damageShare;
	if (!Score_GetAltHalf2(walk2, tank2, door2, tankDmgPts, mapLength, walkPool, damageShare)) return;
	walk = walk2;
	tank = tank2;
	door = door2;
	FormatEx(out, maxlen, " len=%.1f wp=%.2f td=%.3f tdp=%d", mapLength, walkPool, damageShare, tankDmgPts);
	AltHoldField(out, maxlen);
	AltCfgField(out, maxlen);
}

/** Appends " hold=<units>" (0.3.54) when l4dscores has Score_GetAltHold and it
 *  returns true: the horde ground inside the len= just sent, 0.0 off a hold
 *  finale. Nothing otherwise, as an older site expects. */
void AltHoldField(char[] out, int maxlen)
{
	if (GetFeatureStatus(FeatureType_Native, "Score_GetAltHold") != FeatureStatus_Available) return;
	int sections;
	float holdUnits, covered;
	if (!Score_GetAltHold(sections, holdUnits, covered)) return;
	if (holdUnits < 0.0) holdUnits = 0.0;
	char f[32];
	FormatEx(f, sizeof(f), " hold=%.1f", holdUnits);
	StrCat(out, maxlen, f);
}

/** Appends " cfg=<token>" (0.3.54) when l4dscores has Score_GetHrConfig: its
 *  token as is (the 11 rule numbers the held half was scored with). A token
 *  that is empty or holds anything but digits, '.', '-' and ',' is not sent,
 *  so it can never break the key=value line. */
void AltCfgField(char[] out, int maxlen)
{
	if (GetFeatureStatus(FeatureType_Native, "Score_GetHrConfig") != FeatureStatus_Available) return;
	float values[11];
	char token[ALT_CFG_TOKEN_LEN];
	Score_GetHrConfig(values, token, sizeof(token));
	if (token[0] == '\0') return;
	for (int i = 0; token[i] != '\0'; i++)
	{
		int c = token[i];
		if (!(IsCharNumeric(c) || c == '.' || c == '-' || c == ',')) return;
	}
	StrCat(out, maxlen, " cfg=");
	StrCat(out, maxlen, token);
}

/** A half has ended: read its alt numbers now, while l4dscores still holds
 *  them, and keep them as the pending record. Called from Event_RoundEnd only,
 *  once per half. `half` and `surv` are the values captured there, as
 *  EmitRoundEnd takes them. Any older pending record (a half whose send never
 *  ran) is dropped first, so it can never go out under a later half. */
void AltScore_Capture(int half, const char[] surv)
{
	g_bAltPending = false;
	if (surv[0] == '\0') return;
	if (GetFeatureStatus(FeatureType_Native, "Score_GetAltHalf") != FeatureStatus_Available) return;

	int walk, tank, door, wmX100, dmX100, tankPct, tankBy, tanks, survivorsIn;
	float raw[9];
	if (!Score_GetAltHalf(walk, tank, door, raw, wmX100, dmX100, tankPct, tankBy, tanks, survivorsIn)) return;

	char by[8];
	AltTankByName(tankBy, by, sizeof(by));
	// The backend refuses tankby=none with any tankpct but -1, and the others
	// outside 0..100: keep the pair consistent with the word sent.
	if (tankBy < 1 || tankBy > 3) tankPct = -1;
	else if (tankPct < 0) tankPct = 0;
	else if (tankPct > 100) tankPct = 100;

	char curveFields[128];
	AltCurveFields(curveFields, sizeof(curveFields));

	// hr2 replaces walk, tank and door only; the multipliers and raw components
	// above stay hr1's, so the site can work out hr1 from the same line.
	char hr2Fields[224];
	AltHr2Fields(walk, tank, door, hr2Fields, sizeof(hr2Fields));

	char body[ALT_BODY_LEN];
	FormatEx(body, sizeof(body),
		"map=%s half=%d surv=%s rule=%s walk=%d tank=%d door=%d wm=%d dm=%d "
		... "ws=%.2f wt=%.2f wr=%.2f ts=%.2f tt=%.2f tr=%.2f ds=%.2f dt=%.2f dr=%.2f "
		... "tankpct=%d tankby=%s tanks=%d in=%d%s%s",
		g_sCurrentMap, half, surv, hr2Fields[0] != '\0' ? "hr2" : "hr1", walk, tank, door, wmX100, dmX100,
		raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7], raw[8],
		tankPct, by, tanks, survivorsIn, hr2Fields, curveFields);

	strcopy(g_sAltPending, sizeof(g_sAltPending), body);
	g_bAltPending = true;
}

/** The half has been scored: send the pending record and keep it for the
 *  dump. Called before FinishSecondHalf, which can end the match in the same
 *  frame (a line after MATCH_END is dropped by the backend). Sends nothing
 *  when no record is pending, and at most once per capture. */
void AltScore_SendPending()
{
	if (!g_bAltPending) return;
	g_bAltPending = false;
	EmitPug("ALT_ROUND %s", g_sAltPending);
	if (g_iAltCount < ALT_SLOTS)
	{
		strcopy(g_sAltBody[g_iAltCount], ALT_BODY_LEN, g_sAltPending);
		g_iAltCount++;
	}
}

/** The dump's ALT lines, one per stored half. Called by WriteDump before END. */
void AltScore_WriteDump()
{
	for (int i = 0; i < g_iAltCount; i++)
		DumpLine("ALT %s", g_sAltBody[i]);
}

/** A new match: forget the last one's halves. Never called from EndMatchNow,
 *  since sm_pug_dump is read after the match has ended. */
void AltScore_Reset()
{
	g_iAltCount = 0;
	g_bAltPending = false;
}

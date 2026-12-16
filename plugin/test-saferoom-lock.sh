#!/usr/bin/env bash
# Run the production lock tick against simulated clients, without srcds.
# SPSHELL is the SourcePawn shell described in test-logauth.sh.
set -euo pipefail
cd "$(dirname "$0")"
: "${SPSHELL:?set SPSHELL to a built spshell binary}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Bring only the functions under test into the fixture. The shell has no
# SourceMod timer types, so use ints for its unused handle and Action.
{
  sed -n -e '/^void Book_Pass()/,/^}/p' -e '/^int Book_LiveTeam(/,/^}/p' \
    -e '/^bool Book_PanelLock(/,/^}/p' pug-booking.inc
  sed -n -e '/^void OrientationVote(/,/^}/p' -e '/^public Action Timer_TeamLock(/,/^}/p' \
    -e '/^int ObserveSurvivorPugTeam()/,/^}/p' pug-match.sp |
    sed 's/public Action Timer_TeamLock(Handle/public int Timer_TeamLock(int/'
} > "$work/lock.inc"
"${SPCOMP:-spcomp}" tests/saferoom_lock.sp -i"$work" -o"$work/test.smx" -w203
"$SPSHELL" "$work/test.smx" || { echo "Saferoom lock failed at check $?" >&2; exit 1; }
echo "Saferoom lock passed"

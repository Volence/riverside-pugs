# Test realm servers

A test realm is a game server kept for private in-house playtests of unreleased content. Mark a
server as one and the site treats it as if it were not there: nothing played on it is tracked,
rated, recorded or shown to anyone but an admin. Built 2026-12-04 for Riverside #8
(servers row 8).

The code is `src/testRealm.ts`. The flag is `servers.test_realm` (0 or 1).

## What the flag guarantees

From the moment it is on:

- **Nothing the server sends is taken in.** Game servers report over the UDP log stream. The
  listener drops every datagram from a test realm before it is even parsed, so:
  - no match started in game is adopted (no match row, no rating, no match page, no
    leaderboard, weekly award, clip or skeet post);
  - no LilAC, spray or cvar flag, no chat or name conduct flag, no staff chat line;
  - no in-game name is recorded, no connection hash, no IP-watch check;
  - no `!mod` call, no `!rq`, no booking command, no side game line, no SourceTV session;
  - nothing reaches the admin feed or Discord.
- **A second lock on adoption.** If a match-create burst ever got past the listener, adoption
  refuses a test realm anyway, quietly (a server log line, no admin feed post).
- **No live replay or demo push is accepted** for a match on a test realm: the push routes
  answer exactly as for an unknown token.
- **Its SourceMod error reports are dropped.** A box ops report (`/api/ops/report`) whose
  server name is the test realm's name or deploy slug is answered ok and posted nowhere.
- **Nothing claims it,** whatever `enabled` or `retired` say: not the matchmaker, not the
  ping-based server pick, not bookings or scrims, not practice leases or side games. Marking a
  server also takes it out of the pool, and it cannot be put back while the flag is on.
- **Only admins see it.** It is left out of the Live board's Servers table, the staff chat
  server list (and its chat drawer answers 404), the staff ping table's labels, the fleet tools
  and every public page. The one place that names it is the admin-only Test realm group.
- **A site restart leaves it alone.** The boot reconcile never dials a test realm.

## What it does not do

The flag is the site's side only. It cannot reach the box itself:

- **The Steam server browser** still lists the server if the box advertises itself. Keep a
  password on it.
- **SourceTV** on the box still runs and records if it is configured to.
- **The box's own files**: its local replay files, demos and logs stay on the box.
- **Rows from before the flag** stay as they were. Matches played on the server before it was
  marked keep their pages and ratings.
- **Belt and braces:** the box should also stop sending its log lines to the site (its log
  address). The site drops them either way, but a box that does not send them cannot have them
  mishandled by anything added later.

A detail on shared addresses: when a test realm shares a host with another server (Riverside
#7 and #8 do), lines are told apart by the sender's port, which is the game port. A line whose
port matches neither server is treated as the test realm's and dropped (fails closed).

## How to mark a server

Admin Live board, the **Test realm** group under the Servers table (admins only; moderators do
not see it):

1. Pick the server under "Mark a server as a test realm". Retired servers are listed too.
2. Press **Mark** and confirm.

It is refused while the server has a configuring or live match, or while a booking, practice
lease or side game holds it: let that finish first.

To turn it off, press **Turn off** on its row and confirm. The server is then heard again, but
stays out of the pool (and a retired one stays retired) until someone puts it back.

Both are recorded in the admin audit log as `server_test_realm`, without a post to the admin
feed or Discord.

## How to check it is working

Each row of the Test realm group shows how many lines the site has ignored from that server and
when the last one came, for example "Ignored 1,204 lines, last 12 s ago". Dropped ops reports
count too. The count is kept in memory: it starts again from 0 when the site restarts. Nothing
of a dropped line's content is kept.

If a playtest is running and the counter does not move, the box is not sending to the site (its
log address is cut), which is also fine.

## Deploying it

`servers.test_realm` is added by `openDb` on start (the usual `ensureColumn`), default 0, so the
deploy is the code plus a restart of the web. Nothing changes for any server until an admin marks
one.

## Next (not built)

- A **Playtest** entry tying a vault file (`/clearance`, `src/vault.ts`) to a test realm server
  and a time, showing the connect line to cleared, signed players. The password half of that
  line is `idlePasswordFor` in `src/serverPasswords.ts` (see `server-passwords.md`).
- **Plugin-side awareness:** a cvar telling pug-match it is on a test realm, so it stops trying
  to start and report matches at all.

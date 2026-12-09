# Saferoom Nights: owner runbook

A Saferoom Night is a casual evening of unrated 4v4 games for new players. Staff open the night in the back office, the site takes free pool servers for it, players join with one password, and staff put each player on Side A or Side B. Games are recorded as Saferoom matches (unrated scrims), not PUGs.

## Running a night from the panel

Everything is on **Admin > Live**, in the **Saferoom Night** box. Admins and mods can use it.

1. **Start the night.** Pick how many games to open (1 to the "Games at once" setting) and press **Start Saferoom Night**. The panel shows the night's password and one row per game.
2. **Wait for each game to be ready.** Each game takes a free server: the games opened by Start take the next free one in pick order (Dallas first when it is free). To choose a server, use the **Box** picker next to **+ Add game**, which appears once the night is open (Auto, or name one). A running game cannot move servers: End it and add a new one on the server you want. The server restarts and loads the PUG config, which takes about half a minute. The game shows "setting up", then "lobby". If no server is free, the game shows "waiting" and takes the next one that frees. It never takes a server from a PUG or a booking.
3. **Share the connect command.** Press **Copy connect command** on a game (it also shows the command as text) and post it where players are, such as Discord chat. Players paste it into the game console (the ~ key). It reads `password <password>; connect <ip>:<port>`, password first: the other order fails. Every game of the night uses the same password.
4. **Put players on sides.** Players who join show up under **Unassigned** within about 10 seconds. Press **A** or **B** next to a name. The game moves them in a few seconds. The picker next to a name can also send a person to another game of the night. Press **x** next to a name on a side to take them off it again.
5. **Load a campaign.** Pick a campaign for the game and press **Load**. The server changes to that campaign's first chapter. The players stay on their sides.
6. **Let them play.** Ready-up opens once there are 4 players on each side. The match is tracked on its own from the moment the round goes live, and the next campaign is a new match.
7. **Add or end games as the night goes.** **+ Add game** opens another game (up to "Games at once"). **End game** (with a "Really ...? Yes / No" check) says goodbye in game, kicks everyone, and gives the server back to the pool after a restart.
8. **Close the night.** **Close night** ends every game the same way and closes the night. The panel goes back to the start button.

## What players see in game

- They connect by pasting the connect command into the console. They start in spectator.
- If they try to join a team before staff place them, they are moved back to spectator with: "[Saferoom] Welcome! Hang tight, a mentor will put you on a side."
- Once placed: "[Saferoom] You are on Side A." (or Side B). If they pick the other team themselves: "[Saferoom] That is the other side. Moving you to yours." If their side's team is full: "[Saferoom] Your side is full, so you stay in spectator for now."
- Typing !ready with fewer than 4 on each side: "[Saferoom] Ready-up opens at 4v4 (now X v Y)."
- Pauses are off. Nobody is punished for leaving: there is no abandon timer on these games.
- When a game ends or the night closes: "[Saferoom] This game is closing. Thanks for playing!", then a kick with "Saferoom Night is over for this server. Thanks for playing!"
- Staff who are admins on the game server are never held or moved. They can join either team as they like.

## Limits

- **Chapter 1 only.** The campaign picker always loads the first chapter. The campaign then carries on through its chapters as usual.
- **Sides change between campaigns.** Side A survives first in the first campaign of a game, then the sides swap who survives first with each new campaign.
- **4v4 only.** Ready-up stays closed below 4 players on each side, and staff cannot override it. A match is only tracked with 8 players on the teams.
- **Voice channels are open to everyone.** When the Discord bot is connected, the night gets a meetup channel and each game gets a Side A and a Side B voice channel, open to anyone. They are removed when the game or night ends. If Discord is down or the bot is off, the panel says so and the night runs without channels.
- **Games at once** (setting, default 4, 1 to 6) caps how many games a night can have open.

## Empty games

- A game frees itself when nobody has been on its server for **"End an empty game after (minutes)"** (setting, default 15, 5 to 60).
- The clock only starts once someone has joined that game. A game opened ahead of the players stays held until they arrive, or until staff end it or close the night.
- When every game of the night has ended that way, the night closes itself.

Both settings are under **Admin > Setup > Settings**, group "Saferoom Night".

## If a server is lost

- If a game's server stops answering for 3 minutes, or cannot be set up after two tries, or keeps restarting, the game ends on its own and staff get an alert. Nothing is said in game (the server is not answering).
- To carry on, press **+ Add game**. It takes the next free server. Post the new connect command; the password is the same, and players can be put on sides again as they join.
- The lost server is given back with a forced restart. If it never comes back, it is marked gone and stays out of the pool until staff check it in the **Servers** table on the Live desk and press **Set idle**.
- If a server crashes and comes back on its own, the game sets it up again by itself (up to 3 times in a row before it counts as lost). Players just reconnect.

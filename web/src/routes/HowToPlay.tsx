import { Panel } from '../components/bits';
import { PageHeader } from '../components/PageHeader';
import { DocLayout } from '../components/DocLayout';
import { SetupChecklist } from '../components/SetupChecklist';
import type { Session } from '../hooks/useLiveState';
import { api } from '../api';
import { useFetch } from '../hooks/useFetch';

const SR_ANSWER = <>SR comes from an OpenSkill rating, updated after every match from whether your team won, lost or drew. Only winning moves it: your own stats never do. Each season you play <strong>5 placement matches</strong> first; your SR and rank show after the fifth. Ranks go Bronze, Silver, Gold, Platinum, Diamond and Master, each with three divisions (III, II, I). Silver starts at 1100 SR, Gold at 1600, Platinum at 2100, Diamond at 2700 and Master at 3300. You rank up the moment you cross a line, and only drop once you are 50 SR below it. The <strong>Top 10</strong> badge and a place in the final standings need 20 matches in the season. A new season starts everyone from a soft reset of their old rating, so you keep most of what you earned. If you join a match as a sub and play under half of it, your stats count but your rating does not change.</>;

const FAQ: { q: string; a: preact.ComponentChildren }[] = [
  {
    q: 'Why do I need Discord?',
    a: <>Queue pops, the ready check, the campaign vote, the connect info and your team voice channel all run through the Riverside Discord. Playing with your team in voice is a big part of what makes these games good, so being in the server is required to queue, and you have to be sitting in one of its voice channels to press Ready. Leaving voice during the ready check un-readies you.</>,
  },
  {
    q: 'How do matches work?',
    a: <>At 8 players the queue pops. Everyone has two minutes to press Ready, then there is a 30 second campaign vote. Teams are balanced by rating, a server is set up, and you get the connect line. A match is a full campaign minus the finale, each team playing every map as survivors and as infected.</>,
  },
  {
    q: 'Do I need to change any settings?',
    a: <>Two things the servers enforce during ready-up: keep your <strong>lerp at 10 ms or lower</strong> (<code>cl_interp 0; cl_interp_ratio 0</code>) and set <strong>Effect Detail to Medium or High</strong>. The servers force 128-tick network rates for you, but they cannot set your lerp or video settings. Download <a href="/autoexec.cfg" download="autoexec.cfg">autoexec.cfg</a> and drop it in <code>steamapps/common/left 4 dead/left4dead/cfg/</code> to set your lerp and useful match binds automatically. Note that it sets <code>cl_crosshair_alpha 0</code> (for custom crosshair users); change that line to <code>255</code> if you want the stock crosshair.</>,
  },
  {
    q: 'What launch options should I use?',
    a: <>At least <code>-lv</code>, which keeps hittables in line with their hitboxes. The full line is under <a href="#config">Your config</a>.</>,
  },
  {
    q: 'How do I connect to the server?',
    a: <>Press <strong>Copy</strong> on Play, or <strong>Connect</strong> on the Discord match card, and paste the line into the L4D console (enable the console in Options, open it with <code>~</code>). The password goes first, then the connect: <code>password pug_xxxx; connect ip:port</code>. The other way round fails with "Bad password". Play also has a <strong>join through Steam</strong> link; it fills the password in for you, but you still have to press Enter on it.</>,
  },
  {
    q: 'What happens if I miss a ready check or do not show up?',
    a: <>You get a queue timeout. A missed ready check costs 1 minute for each of the first three, then 5 minutes, then 15 minutes for each one after that. Not connecting to a match costs more: 1 hour, then 3 hours, then a day. The two are counted separately, and offenses older than a week stop counting. If it was a genuine accident, ask an admin to clear it.</>,
  },
  {
    q: 'What happens if I disconnect during a match?',
    a: <>The game pauses and you get 7 minutes to reconnect. That 7 minutes is for the <strong>whole match</strong>, not each disconnect, so every time you drop it keeps counting down from where it was. When everyone is back the game unpauses on its own after a 10 second countdown. If you run out, it is an abandon. You lose rating and are banned from the queue and the Riverside servers for a day (3 days for a second abandon within a month, then a week). If the match was already decided (the other team was far enough ahead to accept a <code>!gg</code>), the result stands and everyone else is rated as normal; otherwise the match ends with no rating change for the other seven. If you crashed, tell an admin straight away: they can put your clock on hold or give you more time.</>,
  },
  {
    q: 'I left the queue on purpose. Is that a penalty?',
    a: <>No. Leaving the queue before it pops is always fine. Only an ignored ready check or a no-show counts.</>,
  },
  {
    q: 'I linked Discord but it says I am not in the server.',
    a: <>Make sure the Discord account you linked is the one in the Riverside server (check your profile: it shows the linked name). If you linked the wrong one, Disconnect it on your profile and link again; you cannot do that while you are queued, in a match or banned. Joining the server lets you in within a few seconds; press Check again.</>,
  },
  {
    q: 'Can I get pinged when the queue is almost full?',
    a: <>Yes. Press <strong>Queue alerts (on/off)</strong> on the Discord queue panel, or type <code>/alerts on</code>. You get the Queue Alerts role, which stays on until you turn it off, and the bot pings it when the queue is a couple of players short of popping, at most once every 45 minutes. Old pings are edited once the queue pops or empties. <code>/alerts off</code> stops them.</>,
  },
  {
    q: 'How do I duo queue?',
    a: <>Type <code>/duo</code> in Discord and pick your friend; they get an <strong>Accept</strong> button. On the site, when you are both in the queue, click <strong>Duo</strong> on their slot on the Play page and they accept there. Once you are a duo, either of you joining the queue brings the other, and you always play on the same team. <code>/unduo</code> or <strong>End duo</strong> on the Play page splits you up. A high-rated duo counts as a little stronger than its two ratings, for team balance and for rating.</>,
  },
  {
    q: 'What bot commands are there?',
    a: <><code>/profile</code>, <code>/leaderboard</code>, <code>/matches</code>, <code>/queue</code>, <code>/link</code>, <code>/alerts</code>, <code>/duo</code>, <code>/unduo</code> and <code>/report</code>. The queue itself is the panel in Discord. When a match ends its result card has an <strong>Endorse</strong> button: you can endorse up to 2 players from it within 24 hours.</>,
  },
  {
    q: 'A match is stuck, or the server never came up.',
    a: <>If anyone has still not connected 7 minutes after the server is ready, the match is cancelled. Only the players who never connected get a no-show; everyone else goes free. A match with no round played 30 minutes after the server is ready is cancelled with no penalties at all. If something else is wrong, tell an admin in Discord: they can abort a match and free the server.</>,
  },
  {
    q: 'I was banned. Can I appeal?',
    a: <>Bans of an hour or longer can be appealed on the <a href="/appeal">Appeal</a> page. Sign in with Steam or Discord, say what happened, and staff answer you there. You get two appeals per ban.</>,
  },
  {
    q: 'I was dropped while loading with "Server is enforcing consistency for this file".',
    a: <>Your copy of the file it names has been modified, usually by a skin, a no-trees pack or a silenced-weapons pack. Remove that addon or verify your game files in Steam and you can connect straight away. <a href="/help/consistency">Step by step</a>.</>,
  },
  {
    q: 'My demo crashes when I play it back.',
    a: <>Load the demo's map in versus first (for example <code>map l4d_vs_hospital01_apartment versus</code>), then <code>playdemo</code>. Loading a versus demo from the main menu crashes the game. The match page has the full steps next to the downloads.</>,
  },
];

/** The page's sections in order, for the index at the top. Each id is the
 *  id on that section's Panel below. */
const SECTIONS: { id: string; label: string }[] = [
  { id: 'setup', label: 'Getting set up' },
  { id: 'config', label: 'Your config' },
  { id: 'fov', label: 'Field of view' },
  { id: 'hud', label: 'HUD and crosshair' },
  { id: 'playing', label: 'Playing a match' },
  { id: 'commands', label: 'In-game commands' },
  { id: 'allowed', label: "What's allowed" },
  { id: 'reporting', label: 'Reporting' },
  { id: 'watching', label: 'Watching and replays' },
  { id: 'streaming', label: 'Streaming and OBS' },
  { id: 'practice', label: 'Practice' },
  { id: 'events', label: 'Events and tournaments' },
  { id: 'map-pack', label: 'L4D2 and mirrored maps' },
  { id: 'faq', label: 'FAQ' },
];

export function HowToPlay({ session }: { session: Session }) {
  const me = session.kind === 'active' || session.kind === 'pending' ? session.me : null;
  const profileBase = me ? `/player/${encodeURIComponent(me.steamid)}` : null;
  // Where it always sat, right after connecting.
  const faq = [...FAQ.slice(0, 5), { q: 'How does SR work?', a: SR_ANSWER }, ...FAQ.slice(5)];
  // Health-run scoring as the real score (the admin setting, served with the
  // /scoring list, cached server side). Until it loads, or on an error, the
  // testing text shows.
  const scoring = useFetch((s) => api.scoringRecent(s), []);
  const scoringReal = scoring.data?.mode === 'all_pugs';
  // Selected: only matches staff pick are scored that way, for real.
  const scoringSelected = scoring.data?.mode === 'selected';
  return (
    <div class="page page--list">
      <PageHeader eyebrow="Riverside" title="How to play" />
      <DocLayout sections={SECTIONS}>
        <Panel id="setup">
          <h3>Getting set up</h3>
          {session.kind !== 'loading' && <SetupChecklist me={me} />}
        </Panel>
        {/* Its own panel rather than a checklist item or an FAQ line alone.
            Everything else on this page is something the site can check for
            you; this is the one step that happens on the player's own machine
            where nothing here can tell whether it worked, so it gets said
            plainly instead of being one entry in a list of eleven. */}
        <Panel id="config">
          <h3>Your config</h3>
          <p>
            Riverside runs at 128 tick and forces your network rates automatically, but it cannot
            set your lerp. <strong class="howto-warn">The servers require a lerp of 10 ms or lower</strong>{' '}
            (<code>cl_interp 0</code> and <code>cl_interp_ratio 0</code>): anyone over the limit is
            held in spectator during ready-up until it is fixed. Type <code>!myrates</code> in game
            to check your settings against the server's limits.
          </p>
          <ol class="howto">
            <li>
              <a href="/autoexec.cfg" download="autoexec.cfg"><strong>Download autoexec.cfg</strong></a>
            </li>
            <li>
              Put it in <code>steamapps/common/left 4 dead/left4dead/cfg/</code>. On Windows
              that is usually <code>C:\Program Files (x86)\Steam\steamapps\common\left 4 dead\left4dead\cfg</code>.
              If you already have one, keep a copy first.
            </li>
            <li>
              Restart L4D. It runs by itself, nothing to type. Check it took by holding
              TAB in a game (the net graph appears) or typing <code>!myrates</code> in chat.
            </li>
          </ol>
          <p class="muted">
            The rates and lerp block at the top is the part that matters. Everything below it is
            preference: change <code>sensitivity</code> to yours, and note that{' '}
            <code>cl_crosshair_alpha 0</code> hides the stock survivor crosshair (for players using
            a custom crosshair addon). Set it to <code>255</code> if you want the stock crosshair.
            To customize your glow colours with live in-game previews, use the{' '}
            <a href="/autoexec">Autoexec builder</a>.
          </p>

          {/* pug-match's rates gate (sm_pug_rates_min_cpu_level 1) and l4d_cvarwatch hold
              anyone on cpu_level 0 during ready-up. Set from the menu, not a cfg: the level
              applies a bundle of effect settings, and a console cpu_level may change the number
              the server reads without applying that bundle. */}
          <h4>Effect Detail</h4>
          <p>
            <strong class="howto-warn">Set Effect Detail to Medium or High.</strong>{' '}
            On Low, smoke, fire and the boomer cloud thin out enough to see infected through
            them, so the servers hold you in spectator during ready-up until you change it. In game:{' '}
            <strong>Options</strong>, then <strong>Video</strong>, then{' '}
            <strong>Advanced</strong>, then <strong>Effect Detail</strong>. The game remembers
            it, so you only do this once.
          </p>

          <h4>Launch options</h4>
          <p>
            One of these actually changes how the game plays. Without <code>-lv</code>,
            hittables drift out of line with their own hitboxes, so the car you are
            swinging at is not where the game thinks it is. Set it and forget it.
          </p>
          <p>
            In Steam, right-click <strong>Left 4 Dead</strong> →{' '}
            <strong>Properties</strong> → <strong>Launch Options</strong>, and paste:
          </p>
          <pre class="launch-opts"><code>-lv -novid -forcenovsync -mat_queue_mode 2 -useforcedmparms -noforcemaccel -noforcemspd -refresh 60</code></pre>
          <p class="muted">
            Change <code>-refresh 60</code> to your monitor's actual refresh rate.
            The rest: <code>-lv</code> keeps hittables honest, <code>-novid</code> skips
            the intro, <code>-forcenovsync</code> and <code>-mat_queue_mode 2</code> are
            frames, and the three mouse flags stop Windows applying its own acceleration
            on top of yours.
          </p>
        </Panel>
        {/* The server kicks a cl_fov outside 75 to 120 (l4d_texture_manager_block.cfg),
            so the range below is a rule, not advice. Keep them in step. */}
        <Panel id="fov">
          <h3>Field of view</h3>
          <p>
            L4D1 will not let you change your field of view on its own. A small client plugin
            fixes that and adds two console commands.
          </p>
          <ol class="howto">
            <li>
              Download both files:{' '}
              <a href="/fov/viewmodeloverride.dll" download="viewmodeloverride.dll"><strong>viewmodeloverride.dll</strong></a>
              {' '}and{' '}
              <a href="/fov/viewmodeloverride.vdf" download="viewmodeloverride.vdf"><strong>viewmodeloverride.vdf</strong></a>.
            </li>
            <li>
              Put them both in <code>steamapps/common/left 4 dead/left4dead/addons/</code>, then
              restart L4D.
            </li>
            <li>
              Set them in the console:
              <pre class="launch-opts"><code>{`fov_override 100
viewmodel_fov_override 70`}</code></pre>
              <code>fov_override</code> is your field of view. <code>viewmodel_fov_override</code>{' '}
              is how your hands and gun sit on screen. The numbers above are only a starting point.
            </li>
          </ol>
          <p>
            <strong class="howto-warn">Keep <code>fov_override</code> between 75 and 120.</strong>{' '}
            The servers kick anyone outside that range.
          </p>
          <p class="muted">
            To make them stick, add the two lines to the bottom of your{' '}
            <code>autoexec.cfg</code>. The plugin is the community Viewmodel FOV Changer by
            Applesauce. To remove it, delete the two files.
          </p>
        </Panel>
        <Panel id="hud">
          <h3>HUD and crosshair</h3>
          <p>
            Build your own in the browser and download it as an addon for your{' '}
            <code>addons</code> folder. All of these are allowed on every Riverside server.
          </p>
          <ul class="howto">
            <li><a href="/hud"><strong>HUD editor</strong></a>: move, resize and restyle both the survivor and infected HUDs, the Tab scoreboard and splatters, or import an existing HUD.</li>
            <li><a href="/crosshair"><strong>Crosshair maker</strong></a>: draw a crosshair and download it on its own, or send it into your HUD.</li>
            <li><a href="/autoexec"><strong>Autoexec builder</strong></a>: pick your survivor, item and infected glow colours on real in-game shots and save them as <code>glows.cfg</code>.</li>
            <li><a href="/community"><strong>Community</strong></a>: HUDs and crosshairs other players have shared, ready to download.</li>
          </ul>
          <p>
            <strong>Purple and black squares on your HUD?</strong> The game cannot find one of its pictures.
            A HUD made from the editor's Modern preset that shows them on the kill notices or the Tab
            score panel is an older download that missed some pictures: download it again. For any other
            HUD, import it in the <a href="/hud">HUD editor</a>: it lists the pictures the HUD needs but
            does not include.
          </p>
        </Panel>
        <Panel id="playing">
          <h3>Playing a match</h3>
          <ol class="howto">
            <li><strong>Queue</strong> on the Play page or with Join Queue on the Discord queue panel. Both are the same queue.</li>
            <li><strong>Ready up</strong> when it pops. You have two minutes, the bot pings you, and you need to be in a Discord voice channel to press Ready.</li>
            <li><strong>Vote a campaign.</strong> Teams are balanced by rating once the vote closes.</li>
            <li><strong>Connect</strong> with the button, and paste the line into your L4D console.</li>
            <li><strong>Hop in your team voice channel.</strong> The bot makes one per team and moves you in if you are already in voice.</li>
            <li><strong>Play it out.</strong> The result, SR changes and stats are posted when the match ends.</li>
          </ol>
          <p class="muted">
            <strong>While waiting or playing:</strong> when a partial queue has enough players, you can
            opt in on Play to an unrecorded 2v2 or 3v3 side game until the queue pops. During a match,
            check <strong>Queue again when this match ends</strong> on Play (or type <code>!rq</code> in
            game chat) to go straight back into the queue once the match finishes. Want to see exact
            tank health, weapon tweaks, and every balance rule compared to vanilla? Check{' '}
            <a href="/balance/values">Game values</a>.
          </p>
        </Panel>
        {/* Player commands only. The config, map and score votes (!load, !match,
            !changemap, !setscores, !voteboss, !mix, !slots) are left out on purpose:
            none of them belongs in a ranked match. */}
        <Panel id="commands">
          <h3>In-game commands</h3>
          <p>
            Type these in game chat (most <code>!</code> commands also work in the console or keybinds with{' '}
            <code>sm_</code> instead of <code>!</code>, for example <code>sm_noviewmodel</code>).
          </p>
          <dl class="howto-cmds">
            <dt><code>!ready</code> / <code>!unready</code></dt>
            <dd>Ready up, or take it back, before a round starts. F1 and F2 work too.</dd>
            <dt><code>!pause</code> / <code>!unpause</code></dt>
            <dd>Pause the game. Each team gets 3 pauses per campaign, and a pause ends by itself after 2 minutes. Both teams type <code>!unpause</code> (or <code>!ready</code>) to resume sooner.</dd>
            <dt><code>!gg</code> / <code>!ff</code></dt>
            <dd>Forfeit, once your team is too far behind to come back. Three of the four players on the team must agree within 30 seconds (all of them when three or fewer are in game). Counts as a normal loss; disabled in tournament matches.</dd>
            <dt><code>!boss</code> (or <code>!tank</code> / <code>!witch</code>)</dt>
            <dd>Where the tank and witch spawn this map, as a percentage of the way through, and who gets the tank.</dd>
            <dt><code>!tanks</code></dt>
            <dd>Who gets the tank on each map of the match.</dd>
            <dt><code>!scores</code> / <code>!bonus</code> (or <code>!health</code>)</dt>
            {scoringReal
              ? <dd>The scores so far, and your team's points this round: walking, tank and saferoom. See <a href="/scoring">Health-run scoring</a> for how matches are scored.</dd>
              : scoringSelected
                ? <dd>The scores so far, and this round's health bonus. Some matches, picked by staff, are scored with <a href="/scoring">Health-run scoring</a> for real; you are told before such a match starts, and there these commands show its points: walking, tank and saferoom.</dd>
                : <dd>The scores so far, and this round's health bonus. We are also testing a new way to score rounds next to the real score: see <a href="/scoring">Health-run scoring</a>.</dd>}
            <dt><code>!cur</code> (or <code>!current</code>)</dt>
            <dd>Current survivor progress percentage on the map.</dd>
            <dt><code>!mvp</code> / <code>!kills</code></dt>
            <dd>Round MVP and kill stats.</dd>
            <dt><code>!rq</code> / <code>!requeue</code></dt>
            <dd>Queue again automatically when this match ends (<code>!rq off</code> cancels).</dd>
            <dt><code>!noviewmodel</code> / <code>!viewmodel</code></dt>
            <dd>Hide your first-person gun and arms without hiding your HUD (pills and infected claws stay visible). Bare command toggles; <code>1</code> hides all weapons, <code>2</code> hides only your primary weapon so pistols still show, <code>0</code> shows everything again. Saved across matches. Console / keybind: <code>sm_noviewmodel</code> or <code>sm_viewmodel</code> (for example <code>sm_noviewmodel 2</code>).</dd>
            <dt><code>!tankhud</code> / <code>!spechud</code></dt>
            <dd>Turn the tank or spectator HUD on or off.</dd>
            <dt><code>!speaklist</code></dt>
            <dd>Turn the on-screen voice speaking indicator on or off.</dd>
            <dt><code>!warp</code></dt>
            <dd>As an infected ghost, jump to a survivor by number or name (right-click cycles survivors too).</dd>
            <dt><code>!myrates</code></dt>
            <dd>Check your own lerp and Effect Detail against the server's limits.</dd>
            <dt><code>!rates</code> / <code>!lerps</code></dt>
            <dd>Everyone's network rates and interp, if a hit looked wrong.</dd>
            <dt><code>/mod</code> (or <code>/calladmin</code>)</dt>
            <dd>Call a moderator. Only the moderators see it. See <a href="#reporting">Reporting</a>.</dd>
            <dt><code>/staff</code></dt>
            <dd>Send a private message to staff without paging moderators.</dd>
            <dt><code>!stuckwitch</code></dt>
            <dd>A witch is stuck in a wall or not moving. It records where she is so we can fix it.</dd>
          </dl>
        </Panel>
        {/* Only what the servers or the site actually enforce or review. Keep each
            line true to a check that exists: consistency, the fov, lerp and cpu_level
            checks, LilAC and the input-timing flags. */}
        <Panel id="allowed">
          <h3>What's allowed</h3>
          <div class="doc__split">
            <div class="doc__col doc__col--ok">
              <h4>Fine</h4>
              <ul class="howto">
                <li>The <a href="/autoexec.cfg" download="autoexec.cfg">autoexec.cfg</a> rates and any settings of your own.</li>
                <li>The <a href="#fov">FOV plugin</a>, with <code>fov_override</code> between 75 and 120.</li>
                <li>HUDs, crosshairs and glow configs, including everything from the <a href="#hud">HUD tools and Community</a>.</li>
                <li>The <a href="/custom-campaigns#l4d2-pack">L4D2 campaigns</a> and the <a href="/custom-campaigns#mirror-pack">mirrored campaigns</a>.</li>
                <li>Scroll-wheel binds for jump or attack.</li>
              </ul>
            </div>
            <div class="doc__col doc__col--no">
              <h4>Not fine</h4>
              <ul class="howto">
                <li>
                  Addons that change game files the servers check, like skins, no-trees packs and
                  silenced-weapon packs. You are dropped while loading;{' '}
                  <a href="/help/consistency">here is how to fix it</a>.
                </li>
                <li>Effect Detail on Low, or lerp above 10 ms. The servers hold you in spectator during ready-up until you fix them.</li>
                <li>Any language but English in voice or chat. Riverside is an English-speaking community.</li>
                <li>
                  Cheats, and macros or scripts that press buttons for you. The servers run
                  anticheat, and match data is reviewed for input no hand can make.
                </li>
              </ul>
            </div>
          </div>
        </Panel>
        <Panel id="reporting">
          <h3>Reporting</h3>
          <p>
            The player is never told who reported them. For anything that should stay
            private, pick <strong>Safety concern</strong> on the website: only admins see it.
          </p>
          <h4>During a match</h4>
          <p>
            Type <code>/mod</code> (or <code>/calladmin</code>) in game chat. Nobody else sees it.
          </p>
          <ol class="howto">
            <li>Pick a reason: cheating, toxic, griefing, AFK, not speaking English, something broke, or other.</li>
            <li>Pick who it is about: a player, your team, or the whole server.</li>
            <li>Type a line of detail within 30 seconds, or <code>/skip</code>.</li>
          </ol>
          <p>
            The moderators are pinged in Discord straight away, and a call about a player is
            filed as a report too. You can call again after 3 minutes.
          </p>
          <h4>After a match, or any time</h4>
          <ul class="howto">
            <li><code>/report</code> in Discord.</li>
            <li><strong>Report a player</strong> at the bottom of the match page.</li>
            <li><strong>Report this moment</strong> in the replay viewer, which pins the report to that point in the round so the moderators see exactly what you saw.</li>
            <li><strong>Report</strong> on the player's profile.</li>
          </ul>
          <p>
            You can file up to 5 reports a day, one per player per match. Follow yours
            under <strong>My reports</strong> on your profile, where you can also talk to the
            moderators about one.
          </p>
        </Panel>
        <Panel id="watching">
          <h3>Watching and replays</h3>
          <p>Every match is recorded. The quickest way to get better is to watch yourself.</p>
          <h4>Live</h4>
          <ul class="howto">
            <li>
              <a href="/live"><strong>Live</strong></a> shows every match being played right now:
              a 2D overhead map or 3D theatre view of where everyone is, the score, live win chance,
              stats and an event feed.
            </li>
            <li>
              <strong>Watch on SourceTV</strong> (on Live, or the <strong>Watch</strong> button
              on the Discord match card) puts you in the game as a spectator with no delay.
              You can free-roam or ride along in anyone's first person. Slots are limited, and
              everyone who watches is recorded.
            </li>
            <li>
              <a href="/streams"><strong>Streams</strong></a> lists Riverside players streaming
              on Twitch, with the ones in a PUG right now at the top. See{' '}
              <a href="#streaming">Streaming and OBS</a> to list your own channel.
            </li>
          </ul>
          <h4>After the match</h4>
          <ul class="howto">
            <li>
              <a href="/clips"><strong>Clips</strong></a> automatically films first-person
              highlights of double and triple skeets and quad caps after a match ends. You can
              filter by player, and a player's clips also show on their profile.
            </li>
            <li>
              <strong>The replay viewer</strong> is on every match page. It redraws each round
              on an overhead map, with timeline markers for pounces, skeets, clears, incaps and
              deaths. Pick yourself in the follow row to see only your events and jump to each
              death or pin. <strong>Key</strong> explains the symbols.
            </li>
            <li>
              <strong>Demos</strong>: each map has a download on the match page. A demo lets you
              watch the round in the real game from any player's eyes. When the viewer shows a{' '}
              <strong>tick</strong> next to the clock, type <code>demo_gototick</code> and that
              number in the demo to jump to the same moment. See the FAQ below if a demo crashes.
            </li>
            <li>
              <strong>Stats</strong>: the match page breaks every player down, from skeets,
              clears and how fast pinned teammates were freed to damage as each infected.
              Compare yours with the lobby, then find the moments behind the numbers in the
              viewer.
            </li>
          </ul>
        </Panel>
        <Panel id="streaming">
          <h3>Streaming and OBS</h3>
          <p>
            If you stream Riverside matches on Twitch, you can list your channel on the site and
            drop live score, rating and session widgets straight into OBS.
          </p>
          <h4>Get listed on Streams and Live</h4>
          <ol class="howto">
            <li>
              Open{' '}
              {profileBase ? <a href={`${profileBase}#account`}><strong>your profile</strong></a> : <>your profile (click your name in the top right)</>},
              press <strong>Edit profile</strong>, and click <strong>Connect Twitch</strong>.
            </li>
            <li>
              Stream a Riverside PUG on an active account in good standing. Your channel appears
              immediately while you are live in a PUG and stays listed on <a href="/streams">Streams</a>{' '}
              for 14 days after your last streamed PUG.
            </li>
          </ol>
          <p class="muted">
            Twitch status updates every minute. While you are live, your channel appears on{' '}
            <a href="/streams">Streams</a> and in the "streaming now" strip at the top of{' '}
            <a href="/live">Live</a>. While you are queued or playing a public PUG, your stream is
            pinned under <strong>Live in a PUG</strong> with the campaign and map (private scrims
            show as regular Live without leaking match details).
          </p>
          <h4>OBS stream widgets</h4>
          <p>
            {profileBase ? (
              <>Open <a href={`${profileBase}#stream-widgets`}><strong>Stream widgets</strong></a> on your profile</>
            ) : (
              <>On your own profile, scroll to <strong>Your account</strong> and open <strong>Stream widgets</strong> (press <strong>Set up a widget</strong>)</>
            )}. You get live previews and copyable browser-source links for five overlays:
          </p>
          <ul class="howto">
            <li><strong>Live match</strong>: live score, campaign, map and half-time status while you are in a match.</li>
            <li><strong>Rating</strong>: your current SR, rank badge and season record.</li>
            <li><strong>This stream</strong>: your win-loss record and SR gain or loss since OBS loaded the widget.</li>
            <li><strong>Last match</strong>: the result and score of your most recent finished game.</li>
            <li><strong>Queue</strong>: current queue count while you are queued.</li>
          </ul>
          <ol class="howto">
            <li>Pick a widget, layout (Bar, Card, Corner or Scoreboard), size (S, M or L), and idle behavior (hide or show a note).</li>
            <li>Copy the generated link and note the suggested width and height shown under it.</li>
            <li>In OBS: <strong>Sources</strong>, <strong>+</strong>, <strong>Browser</strong>, paste the link and enter that width and height.</li>
          </ol>
          <p class="muted">
            Widgets update themselves automatically; "Refresh browser when scene becomes active" in OBS is
            optional. To reset the <strong>This stream</strong> counter for a new broadcast, load the URL
            once with <code>?reset=1</code> on the end (or <code>&amp;reset=1</code> if it already has a{' '}
            <code>?</code>), then remove it.
          </p>
        </Panel>
        <Panel id="practice">
          <h3>Practice</h3>
          <ul class="howto">
            <li>
              <strong>Practice servers</strong> on <a href="/">Play</a>: start a Practice Park
              (spawn infected, practise skeets, crowns and rocks) or Hunter Training, alone or with
              friends. They close themselves when everyone leaves.
            </li>
            <li>
              <strong>Drill this</strong> in the replay viewer sets a practice server up exactly as
              the round was at that moment, so you can play a fight again until you get it right.
            </li>
          </ul>
        </Panel>
        <Panel id="events">
          <h3>Events and tournaments</h3>
          <p>
            Tournaments are listed on <a href="/events">Events</a>. In a draft tournament you sign
            up on your own, say whether you would captain, and captains pick their teams (or staff
            balance them by rating) on draft night. Tournament games never change your SR.
          </p>
          <ul class="howto">
            <li>
              When your match is ready, its <strong>match room</strong> opens on the site and you
              get a Discord DM. Your captain readies the team, does the map veto and sets the
              lineup there; then everyone gets the connect line.
            </li>
            <li>
              Extra commands on a tournament server: <code>!series</code> (running score across a
              multi-game series), <code>!sub</code> (captains swap a player),{' '}
              <code>!tech</code> (a technical pause) and <code>!admin</code> (calls staff and
              freezes the game until they lift it). <code>!gg</code> is disabled in tournament matches.
            </li>
            <li>Finished tournament games, with their stats, show on each player's profile.</li>
          </ul>
        </Panel>
        <Panel id="map-pack">
          <h3>L4D2 and mirrored campaigns</h3>
          <p>
            Some campaigns in the match vote, and in events, are L4D2 campaigns ported to L4D1 or
            community campaigns that share their assets. They are not part of a normal install.
            Install the pack once from the{' '}
            <a href="/custom-campaigns#l4d2-pack">Custom campaigns</a> page: twelve add-on files
            for your <code>addons</code> folder. That page also shows which custom campaigns are
            currently in the match vote.
          </p>
          <p>
            When an L4D1 or L4D2 campaign wins the match vote, the match sometimes plays its
            mirrored version instead, with every chapter flipped left to right. Install the
            mirrored pack once from the{' '}
            <a href="/custom-campaigns#mirror-pack">same page</a>: thirteen add-on files for the
            same folder.
          </p>
        </Panel>
        <Panel id="faq">
          <h3>FAQ</h3>
          <div class="faq">
            {faq.map((f) => (
              <details key={f.q}>
                <summary>{f.q}</summary>
                <p>{f.a}</p>
              </details>
            ))}
          </div>
        </Panel>
      </DocLayout>
    </div>
  );
}

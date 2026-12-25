# Session Stats - Champions Guild

Tracks per-character combat and d20 statistics across a play session in Foundry VTT, and exports them as a single CSV.

> **Foundry v14 build (branch `v14`).** For Foundry 14, dnd5e 6.x and Midi-QOL 14. Install it with this manifest link:
> `https://github.com/JoshuaRogers057/cg-session-stats/releases/download/v14-latest/module.json`
> v13 worlds keep using the normal link (`…/releases/latest/download/module.json`) and are not affected. v14 builds are tagged `v14-<version>` and published as pre-releases, so they never become the "latest release". Checked against Foundry 14.371, dnd5e 6.0.6 and Midi-QOL 14.6.12.

## Requirements

| | |
|---|---|
| Foundry VTT | v14 (verified 14.371) |
| Game system | dnd5e 6.x |
| Modules | [Midi-QOL](https://gitlab.com/tposney/midi-qol) 14 and socketlib (both required). Champions Guild Automation is recommended for Prepare Session, not required |

The module refuses to initialize on any other system and reports a clear error if Midi-QOL or socketlib is missing.

## Installation

In Foundry: **Add-on Modules → Install Module**, then paste this manifest URL:

```
https://github.com/JoshuaRogers057/cg-session-stats/releases/latest/download/module.json
```

## Usage

Three GM-only controls sit below the chat message box:

- **Start Session** — name the session and begin recording
- **Prepare Session** — for guild quests: connect to the Champions Guild website, pick your quest and import its characters (see Guild quests below)
- **Open Report** — the report window; the badge shows how many entries need your input

**End Session** lives in the report window header rather than beside the chat box, and asks for confirmation: a stray click there would otherwise stop recording mid-game with nothing to undo it. If you forget to press it, the session ends by itself after 3 hours with no rolls (see Settings).

A session is a manually bounded recording window. Starting one asks only for a name and whether it is a **Champions Guild game** (ticked by default; untick it for a game not run for the guild) — there is no roster to pick. Every character is tracked, and each appears in the report once they have actually rolled or been involved in something, so a late arrival needs no setup and nobody is silently excluded.

Starting also refuses to discard unexported data from a previous session without asking first, and quietly carries in anything from the last minute, so the first roll or two never go missing if you hit Start a few seconds late. If you forget entirely, the module offers to start one for you once players are connected and rolling — see Settings.

### What gets recorded

**d20 rolls** — attack rolls, saving throws (including death and concentration saves), ability/skill/tool checks, and initiative. The report compares raw die faces only: the point is how well people rolled, not how strong their builds are. On advantage or disadvantage every die is kept, flagged with which one counted, so the report can separate true luck from effective luck. Each roll also stores its bonus and, when known, the DC or the target's AC, which the Champions Guild website uses to work out how likely each roll was to succeed.

**HP changes** — damage dealt and taken, biggest single blow each way, healing given and received, temp HP granted, times downed, kills, attacks received, and attacks avoided. Effective amounts only: overkill and overhealing are discarded. Damage absorbed by temp HP counts as damage taken. Rest and hit-dice healing are excluded entirely. Summons and familiars roll up to their summoner, and wild shape merges back into the base character. That includes companions the GM made as their own NPC and handed to a player, such as a familiar, homunculus or steel defender: an NPC owned by exactly one player is credited to that player's character (their assigned character, or the only one they own). NPCs every player owns, or that several players share, stay as themselves.

"Downed" counts how often a character was reduced to 0 HP; their familiar or wild shape dropping doesn't count; the same event credits a kill to whoever landed it. Friendly fire is excluded from kills, damage dealt, and biggest hit dealt, but still counts as damage taken by the recipient. "Attacks received" counts attacks that targeted a character, hit or miss; "attacks avoided" counts the ones that missed.

**Undoing damage** — when damage is undone (the reverse button on Midi's damage card, or Midi's undo), the hit is taken back as if it never happened: no damage dealt or taken, no kill, and no healing credited to anyone. It is recognised by the target's HP and temp HP going straight back to exactly what they were before one of their last few hits (within 30 minutes, with nothing else in between). Real healing that happens to restore the exact amount still counts when it comes from someone other than the attacker; an unattributed HP-bar edit that puts back exactly the last hit is treated as an undo.

"Max Dealt" and "Max Taken" record the biggest single blow each way. A blow is damage to one creature from one action, so an area spell hitting three targets counts as three separate blows rather than one large one.

**Who took part** — each character's class and subclass, total level, armor class, and the player who owns them; each NPC's CR and XP. This is captured the first time they appear in a session, so a character who levels up at the end of the night is recorded at the level they played.

**Fights** — every combat is a fight of its own. Each event is credited to the fight it happened in, and each fight records its rounds, everyone in it, and the enemy side (hostile combatants). A combatant who never acts still counts, as a zero, so per-fight averages aren't inflated. A combat only counts once it is started or its turn moves during the session, so one left running from an earlier game never claims new events, and one whose turn hasn't moved for 30 minutes stops collecting them.

**For fight balance** (used by the Champions Guild website, not shown in the report) — each combatant's HP, max and temp HP when they join a fight and after every change; combatants removed from a running fight (a dead monster's token cleared off the map is recorded with its HP and the round before it disappears); PC deaths (a third failed death save or the Dead condition); stat-block edits made during a fight (max HP, AC, CR, abilities, bonuses, or an item's attack, damage or save); a lasting mark on HP changes made by hand rather than by Midi; consumables used, and consumable counts that drop with no use; and which monsters have legendary actions or a lair. All of it is automatic.

**How a fight ended** — when you end a combat, the module checks whether the fight was clearly won or lost: every enemy down or taken off the map hurt, or the party wiped. If it can't tell, a small dialog asks how it ended: the party won, the enemies fled or surrendered, the party retreated, they talked it out, or something else. One click, and closing it is fine. A negotiation or a retreat looks the same in HP as an easy fight, so the answer keeps those fights from skewing the website's balance numbers. Clear fights and one-round non-fights never ask. It asks in every game, Champions Guild box ticked or not.

### The report window

Six tabs — **Party**, **Attacks**, **Saves**, **Checks**, **Initiative**, and **Combat**. Party lists who took part: player, level, class and subclass, and AC for each PC; CR, AC and how many there were for each NPC name. The four roll tabs show roll counts, mean kept die, mean of all dice, natural 20s and 1s, and pass/fail totals; Combat shows the HP and kill columns, plus damage per round (damage dealt in fights over the rounds of the fights the character was in) and attacks received. A picker on the Combat tab shows one fight at a time. Any column header re-sorts. The Saves tab can exclude death and concentration saves from its pass rate.

An **NPCs** checkbox adds aggregated monster rows. PCs and NPCs are listed as separate blocks rather than interleaved by score, so the party is always read as a group. The Combat tab also carries a **Party Total** row covering the PCs only — sums for the running totals, but the *best* single blow rather than a sum for the two Max columns.

### Resolving the queues

Some events can't be classified automatically, and rather than interrupt play they collect in the report window for the GM to settle whenever convenient:

- **Unresolved attribution** — HP changes with no identifiable source, such as traps, environmental damage, or manual adjustments. Assign a character to credit them, or pick one of:
  - **Manual adjustment** — it really happened but nobody gets credit (a trap, falling, the environment). Still counts as damage taken or healing received.
  - **Not tracked (correction)** — you were fixing an HP value rather than recording something that happened in play. Counts towards nothing at all, not even damage taken or the downed count.
- **Unresolved pass/fail** — dnd5e sets no target DC on ability, skill, or tool checks, so the system never reports whether they succeeded. Each shows the d20 and the roll's total (with modifiers). Mark each **Pass**, **Fail**, or **N/A** to leave it out of pass-rate stats. Rolls requested through [Monk's TokenBar](https://github.com/ironmonk108/monks-tokenbar) never land here when the request had a DC: the tracker takes the pass or fail from Monk's chat card. Ticking pass or fail on that card by hand, or a contested roll's winner and loser, settles them the same way.

The queues update live. The stat tables refresh only when you open the window or press refresh, so they never move under you mid-read.

## Guild quests (Prepare Session)

For Champions Guild DMs. Everything here is optional: recording works exactly as before without it, and never waits for the website.

**Connect once.** Click **Prepare Session** below the chat box. Sign in to the Champions Guild website, open `https://championsguildrpg.com/foundry/connect`, and type the code it shows into the window. The connection is kept in your browser only (a client setting), never in the world, so players cannot read it. **Disconnect** forgets it here; the website's connect page lists and removes connections.

**Pick your quest.** The window lists your approved quests and the accepted sign-ups of the one you pick: player, character, level and class, the consumables brought, and whether the character is in this world and who owns it. A character not yet signed off onto the new character sheet is flagged: its file may have gaps. The quest you pick becomes the world's prepared quest.

**Import.** Each character becomes an actor in an Actors folder named for the quest (a series shares one folder). A character is matched to its actor by the website character number on it, never by name.

- **Import characters** — a normal quest, or part 1 of a series: characters already in the world are replaced with fresh copies. The actor itself is kept, so its owner, the player's assigned character and tokens already placed stay as they were.
- **Import missing characters** — a later part of a series: only characters the world does not have yet are added, so everyone carries on from the last part.
- **Refresh character** (per row) — a fresh copy of that one character, whatever the part.
- **Refresh consumables** — for every imported character, replaces the consumables brought to this quest with the player's current picks. Nothing else on the character is touched.

With [Champions Guild Automation](https://github.com/JoshuaRogers057/champions-guild-automation) 0.60.7 or later (and CAT) active, each imported character is made playable straight away: its items get their rules data and CAT's Mass Apply runs on it, with no clicks. Without it the plain website file is imported and you are told. If Mass Apply could not be run from code, the window names the characters that still need a click on the CAT shield → **Mass Apply / Update**.

Imports and refreshes are never recorded as consumables dropped.

**Players claim their character.** A player who joins a world with a prepared quest and owns none of its characters is sorted out by the recording GM's client:

1. If their Foundry user name is one the website already knows for a player on the roster, that character is theirs at once, and the GMs are whispered.
2. Otherwise they get a popup, "Which of these is you?", listing the unclaimed `Player — Character` rows and "I'm not on this list".

A pick makes the player Owner of the actor, sets it as their character if they have none, whispers the GMs with an **Undo**, and tells the website, which remembers that Foundry name for next time (two minutes later, so an undone pick teaches it nothing). If two players pick the same character at the same moment, the first one gets it and the other is shown who is left. With no GM online the player is asked once one connects. You can set or change any owner yourself from the **Owner** column.

**Start and end.** **Start Session** offers the prepared quest (preselected), your other quests, and "Not a guild quest". For a quest, the website is told when the session starts and ends, and the session's stats are filed under that quest. If the website cannot be reached you are told once, recording carries on, and it keeps trying. While a linked session records, the module asks the website once a minute (and when the world loads) whether the session is still live: if it was ended there ("End it now" on the website, or its 12-hour limit), recording ends here too and the stats are shared as usual.

With two GMs logged in, the GM who connected and prepared the quest is the one whose browser talks to the website.

## Export

**Export CSV** becomes available once the session has ended. It produces one stacked file of blocks: session info, party, fights, per fight, combat totals, attack rolls, saving throws, ability checks, and initiative, with NPC rows after PC rows in each block.

**Per Fight** has one row per character per fight, and is the one to analyse: each row carries the character's player, level, class, subclass, CR and AC, and the fight's rounds, party size, average party level and enemy CR and XP, so it can be filtered or pivoted without looking anything up elsewhere. The stat blocks carry the same identity columns, appended after their original columns so anything already reading the CSV keeps working.

## Sharing with the Champions Guild

When a session ends, Session Stats sends it to the Champions Guild website, where only guild admins can see it. The website rebuilds the report's tables from it, checks how well its Adventure Builder balanced each fight, links the session to the guild quest it belongs to, and suggests fill-in players and consumables used when the DM closes out the quest. There is nothing to set up and no account to create. The first time the module runs in a world it tells the GM, who can turn sharing off in the module settings.

What is sent: the session and world names, the guild quest picked on the start dialog (if any), the Foundry server's address, the GM's Foundry name, player and character names, classes, levels, monster stats (CR, AC, HP), every recorded roll and HP change, stat edits made during fights, consumables used, and your answer when asked how a fight ended. Nothing else about the world is sent. The upload key is built into the module (`UPLOAD_KEY` in `scripts/constants.mjs`); the website limits uploads per address and checks each one, so it doesn't need to be secret. If a session can't be sent (no internet, or the GM was logged out when it auto-ended), it is kept and sent at the next login, or within half an hour while the GM stays connected. A session that has been sent counts as exported, so starting the next one doesn't warn about it.

## Settings

- **Allow Players to View Report** (default on) — gives players a **Session Report** button at the top of their **Journal** sidebar tab, showing the stat tables only, for the party. NPCs never appear for players (no NPC rows, no NPCs switch, no CR or Count columns), so monster names, CR and AC stay hidden. Both queues are hidden from them, along with End Session and Export, so players never see entries still waiting on the GM. Takes effect immediately; no reload needed. Turn it off if you'd rather keep the stats to yourself.
- **Ask Me About Unresolved Changes** (default off, per GM) — pops up a window as soon as something lands in either queue: "Did this roll pass?" with the d20 and total (Pass, Fail, N/A), or "Who did that?" for an HP change with nobody to credit (pick a character, Manual adjustment or Not tracked). **Later**, or closing the window, leaves it in the report's queue. Only entries that arrive while it's on are asked about, one window at a time. A roll is asked about a few seconds after it lands, so a pass or fail that arrives just behind it (from Midi or a Monk's TokenBar card) means no window at all.
- **Remind Me to Start a Session** (default 2 players) — offers to start a session once this many players are connected and one of them makes a roll. Your own rolls never trigger it, so testing before the game stays quiet. The prompt offers **Start Session**, **Pause 1 Hour** (useful when testing with players already on — it will remind you again when the real session starts), and **Not Now**, which stays quiet until reload. Set to 0 to turn it off.
- **Auto-End After Hours Without a Roll** (default 3) — ends the recording once nobody has made a d20 roll for this many hours. If the GM's browser was closed at the time, it ends as soon as the GM logs back in. The end time is set to the last thing recorded, so the idle stretch doesn't inflate the session's length, and a notice tells you it happened. Raise it for long roleplay-only stretches, or set it to 0 to turn it off.
- **Share Stats with the Champions Guild** (default on) — sends each finished session for balance research, as described above. Turning it off also drops anything not yet sent.
- **Debug Logging** — logs dropped and suppressed events to the console

## License

[MIT](LICENSE)

## Notes

PCs appear as individual rows keyed on actor UUID, so renaming someone mid-session doesn't split them into two rows. NPCs aggregate by name — six unlinked goblins are one "Goblin" row — and are hidden behind the **NPCs** checkbox by default.

Recording is driven from whichever client performs a roll, but only one client ever writes data: the active GM (Foundry's `game.users.activeGM`, the same GM socketlib relays to). Nothing is double-counted with several players connected, or with an Assistant GM or a second GM logged in. Any GM can still start or end the session, settle queue entries and answer the fight-outcome question; those clicks are sent to the recording GM. If the recording GM leaves, the next active GM carries on from the last save.

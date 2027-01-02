# FF Analytics

Fantasy football analytics built on open NFL data ([nflverse](https://github.com/nflverse)).
The goal is a fast, easy-to-use website that answers the questions I actually ask every week during the season.

> **Status:** working end to end (data pipeline, models, website with Sleeper import). Backtests below say what the models can and cannot do.

## Features

| Feature | What it answers | Status |
|---|---|---|
| **Data pipeline** | Reproducible download of play-by-play, player stats, injuries, snap counts, rosters, team stats and opportunity data | ✅ Done |
| **Matchup guide** | How many fantasy points does each defense allow to each position? Shown as a 0-100 score with Favorable / Medium / Tough labels | 🟡 Works, but a weak predictor (see below): used as context |
| **Injury analysis** | How long do injuries last, how do stats change after a return, does injury history predict anything? | ✅ Done (findings below) |
| **Player value model** | Two values per player, **Now** (this week) and rest of season, that react to teammates' injuries; rank/position badges, S-F tiers, and your own adjustments | ✅ v3 |
| **Team power rankings** | Rank every team by lineup (flex, K, DEF, IR aware) and depth | ✅ v2 |
| **Trade calculator** | Value exchanged **and** the effect on both lineups, color-coded, chained trade simulation, a player card with a weekly game log | ✅ v2.2 |
| **Trade finder** | Trades that fix the weakest spots of your lineup without gutting the other team | ✅ |
| **Season stats** | Team + position usage shares (snap/rush/target share, target quality); no Routes/TPRR (data unavailable in-season) | ✅ New |
| **Stats charts** | RBSDM-style scatter charts (QB EPA vs CPOE, RB EPA vs success rate, WR/TE usage, opportunity and separation charts, team offense/defense pass vs rush EPA), computed from nflverse play-by-play | ✅ New |
| **Website** | Static site on GitHub Pages, refreshed weekly by GitHub Actions; reads your real Sleeper lineup | ✅ v2 |

## Data

All raw data comes from **nflverse** through the [`nflreadpy`](https://github.com/nflverse/nflreadpy) package
(no API keys, no scraping). Most nflverse data is licensed CC-BY 4.0; please credit nflverse if you reuse it.

| Dataset | Used for |
|---|---|
| `pbp`, `player_stats`, `schedules` | Matchup guide (what defenses allow), season usage tab (target quality) |
| `injuries`, `rosters_weekly`, `snap_counts`, `players` | Injury history, IR stints, age, return to normal workload, season usage snap share |
| `ff_opportunity`, `ff_playerids` | Expected fantasy points, player value, ID mapping across sources |
| `depth_charts` | Who starts when the quarterback is out |
| `ff_rankings` | Expert consensus (FantasyPros, weekly history kept by [DynastyProcess](https://github.com/dynastyprocess/data)): blended into the projection, never republished as ranks |
| `ngs_receiving`, `ftn_charting` | Season usage tab: ADOT, air yards share, catchable target share |

Design choices worth knowing:

- **Different history per feature.** Matchups only need ~2 seasons (rosters and schemes change every year); injuries need a
  long history so each injury type has a usable sample. That is why `pbp` defaults to 2024+ and the rest to 2012+.
- **The injury report misses injured-reserve players** (e.g. Saquon Barkley's 2020 ACL season has zero rows). Injury
  episodes therefore combine the report (`Out`) with weekly roster status (`RES`/`PUP`), and workload is measured with snap share.
- **Schemas drift between seasons** (e.g. `injuries` gained `season_type` and lost `date_modified` in 2025), so use
  `ff.data.load_raw()`, which concatenates seasons safely.
- **IDs differ across tables** (`gsis_id` in injuries, `pfr_player_id` in snap counts), so `players` / `ff_playerids`
  are used to join them.

## Matchup guide (v1)

For each defense: fantasy points allowed to QB / RB / WR / TE plus passing and rushing yards allowed, averaged with
exponential recency weights over the last 2 seasons and expressed relative to the league (`score` 1.10 = allows 10% more
than average; `rank` 1 = easiest). Ratings "as of" week W use only games before W, so there is no look-ahead leakage.

**Backtest (2023-2025, weeks 4+):** correlation between the pre-game score and what the defense actually allowed that week
is small: about 0.06-0.07 for QB/WR/TE points, 0.12 for RB points and 0.13-0.17 for yards. Defense-vs-position signal is real but weak
on its own; v2 will adjust for the strength of the offenses each defense faced and combine it with the opposing offense.

## Injury analysis (v1)

`python -m ff.features.injuries` builds injury *episodes* (consecutive team games missed, byes skipped, relapses merged),
measures recovery, and rates player durability. Outputs go to `data/processed/`.

**How recovery is measured:** workload = share of the team's offensive snaps; baseline = the 8 games before the injury
(excluding the game he got hurt in); "back to normal" = two straight games at >= 85% of baseline. Production is compared
as fantasy points per game (PPR) over the first 4 games back vs. baseline, and against a **control group** of injury-free
windows so ordinary drift is not blamed on the injury.

**Findings (QB/RB/WR/TE, 2013-2026):**

| | PPG in first 4 games back vs. before |
|---|---|
| Control (no injury) | 0.96 |
| Injured, 1-2 games missed | 0.83-0.91 |
| Injured, 6+ games missed | RB 0.60, WR 0.68, TE 0.69, QB 0.91 |

- Snap share usually comes back almost immediately (median 0-1 games); the damage shows up in **production**, not opportunity.
- Age is *not* a clean risk factor here: players 30+ miss fewer injury games per 17 (2.2) than players under 24 (3.0), most likely
  survivorship (injured veterans leave the league).
- **A player's own injury history barely predicts next season** (backtest 2016-2025: correlation 0.01-0.04 between his shrunk rate and games
  missed next year; error is lowest when position/age base rates dominate). So "injury-prone" labels are mostly noise; the value model
  uses base rates plus any *current* injury, which does matter.

**Known limitations:** IR stints count every game missed even for backups who would not have played; the first week of an
IR stint can be missed (roster status updates late); "not back to normal" mixes lingering injury with losing the job; no
matched control for player quality. v2 will restrict to fantasy-relevant roles.

### Sleeper injury details

The NFL weekly report only gives a body part and misses players who go straight to IR. Sleeper's public player dump
(`ff.ingest.sleeper`, fetched once per pipeline run, cached in `data/raw/sleeper_injuries.parquet`) also carries
`injury_body_part` (e.g. "Hamstring", "Knee - ACL"), `injury_notes` and `news_updated`. They are used two ways:
the site shows them on the player card when Sleeper currently lists him as injured, and the absence estimate uses
them: ACL or Achilles on IR counts as out for the rest of the season (an assumption: typical return is 8-12 months),
and an IR player the NFL report could not label gets the history-based estimate for his Sleeper body part. If Sleeper
cannot be reached the previous file is used, or the pipeline runs without it.

### Schedule left (League > Schedule)

`ff.models.ros` -> `site/data/ros.json`, five views of "how hard is the schedule each team still has to play":

- **All teams**: average win% of the remaining opponents vs. a league-average team on a neutral field, adjusted for the site
  of each game. Team ratings are derived from the **betting market** (closing point spreads in nflverse `schedules`,
  including next week's posted lines), blended 70/30 with real score margins and solved jointly with a small ridge and a
  fitted home-field edge; rating gap -> win probability with a normal curve (sd 13.5 points).
- **QB / RB / WR / TE**: average fantasy points the remaining opponents allow to the position vs. the league
  (`ff.features.defense.matchup_ratings`), shown as "% fewer points than average" (positive = tougher). Home/away is not
  adjusted, and this signal is weak historically (see Matchup guide), so it is context, not a forecast.

### Injury label history (our own database)

Sleeper only exposes the **current** label, so every daily run appends to `data/history/sleeper_injuries.csv` the rows
that **changed** (status, body part or notes) plus a `null` status row when a player is cleared. It is committed by the
workflow, so it grows on its own from the day it starts (the past is covered by nflverse's weekly reports).
`data/processed/injury_crosscheck.csv` compares Sleeper with the official NFL report of the week
(`same` / `differ` / `sleeper_only` / `nfl_only`) to see which source leads.

Tried and rejected: down-weighting games played hurt (on the report and < 50% of his median snaps). Backtest 2022-2025:
MAE 2.808 -> 2.811 and over-projection grew, so those games are not noise and are kept at full weight.

## Player value model (v3)

Default league: **PPR, 1 QB / 2 RB / 2 WR / 1 TE / 1 FLEX / 1 K / 1 DEF, 5 bench, 3 IR, 12 teams** (`ff/league.py`). The website does not
use this default: it reads the connected Sleeper league's real lineup (`roster_positions`: any mix of FLEX / SUPER_FLEX / REC_FLEX /
WRRB_FLEX, K, DEF), bench size, IR and taxi slots, and recomputes replacement levels for that league in the browser.

```
PPG of a week = his own projection + work inherited from teammates who are out that week, moved 70% of the way to the experts
value         = sum over the weeks left (through 17) of  P(he plays) x max(0, PPG of that week - replacement PPG)
now           = the same for this week only (0 on a bye)
```

The floor at replacement is per week: a backup is worth the weeks he starts, and nothing (not less) once the starter is back.
Trades, the finder and power rankings use the rest-of-season numbers.

- **Teammates' absences** (`ff.models.context`): each absent player's share of the team's carries and targets is split among the
  healthy teammates by their own recent share. Several absences are handled together, weighted each week by the chance that each
  player is still out, and discounted by how much of the recent history was already played without him (no double counting). At QB
  a single heir, from the depth chart, takes the job. The card says who is out and how much it moved him.
- **Experts** (`ff.models.experts`): a curve per position turns the consensus rank into points per week; this week's ranking moves the
  next game, the rest-of-season one the others. Only rankings published before his game are used. They come out on Fridays, so
  from Monday to Thursday the last weekly page is ignored and the rest-of-season one may not know the latest news. If they see
  more than the model for an injured player, his chance of playing goes up, not his points per game.
- **His own projection:** PPR points per game over the last 3 seasons; weights halve every 17 weeks and **games of the current season count 3x**
  (roles change in the offseason); every game he appeared in counts (dropping low-snap games flattered backups); shrunk toward a role-based prior (the position's fantasy-points-vs-snap-share line, read at his own snap share) instead of one replacement level for everyone. Backtest 2022-2025: MAE 3.46 -> 2.65.
- **Replacement level:** projected PPG (when he plays) of the player ranked `teams x (starters + flex share + bench share)` at his position (assumption constants in `ff/league.py`).
  K and DEF are streamed, so their replacement is ~1.5 x teams deep.
- **P(plays), week by week:** if he is out now, the chance he is still out after 1, 2, 3... games, from every historical absence at least that
  long (of that injury when the sample allows; on IR, never before 4 games). Otherwise 1 - a miss rate by position/age that
  builds up from almost 0 this week, and the historical miss rate for Questionable / Doubtful. Sleeper's Out counts as soon as it appears.
- **Role tiers (unused backups):** a healthy backup with no snaps this season used to be valued as if he played every game
  (a QB2 out-ranked real starters). `ff.models.roles` splits players into tier 0 (played a real share of the snaps this
  season or in the last 3 weeks, OR hurt now / missed time hurt this season), tier 1 (healthy, a few snaps) and tier 2
  (healthy, none). Players with no track record at all (no games in the window, no snaps this year) also go to tier 2, even on IR. Tier 1/2 rank after every tier 0 player, and their expected games are multiplied by how often such
  players really play (2018-2025: relative to a regular player, QB 0.26/0.15, RB 0.31/0.15, WR 0.36/0.19, TE 0.39/0.20;
  `value.evaluate_play_rates` reproduces it). Tiers start at week 4. The discount fades when he inherits a real role or the experts expect him to play.
- **K and DEF:** kicker points and team-defense points computed from play data with a common default scoring (documented in
  `ff/features/special.py`; not read from your league), same recency weighting, shrunk hard toward the average because they barely repeat (K k=30, DEF k=60; with the old k=4 the best DEF was a top-40 player).
- **Context shown next to every player** (context, not part of the projection): this week's opponent and matchup score, the share of
  team rushes + targets over the last 4 games vs. last season, and the teammate he shares touches with (committee backfields).
- **Ball knowledge:** `data/manual/adjustments.csv` (`gsis_id` or `name`, `ppg_delta`, `note`) for permanent adjustments, and the website
  lets you set your own per-player PPG or per-team offense % on the fly; everything recalculates.

### Backtest of the whole model

`python -m ff.models.backtest` (`NOW_WEEKS = 3` gives the 3-week rows): for seven as-of weeks a season the model is rebuilt with what was known then, and expected points are
compared with real ones, zeros included, for everybody worth 4+ points a week (rookies and backups too). *Events* = healthy teammates of a
player with a real role who was just ruled out. MAE in points per week; 95% intervals of the change vs. "own numbers only".

| | Own numbers only | + teammates out | + experts (final) | Change, 95% interval |
|---|---|---|---|---|
| 2020-2025, this week (Now), all (12,019) | 5.69 | 5.66 | **5.18** | -0.56 to -0.47 |
| 2020-2025, this week (Now), events (1,840) | 5.71 | 5.62 | **5.28** | -0.55 to -0.32 |
| 2020-2025, next 3 weeks, all (12,593) | 4.21 | 4.16 | **3.77** | -0.48 to -0.41 |
| 2020-2025, next 3 weeks, events (1,705) | 4.17 | 4.05 | **3.78** | -0.49 to -0.28 |
| 2020-2025, rest of season, all (12,973) | 3.76 | 3.71 | **3.28** | -0.51 to -0.44 |
| 2020-2025, rest of season, events (1,709) | 3.73 | 3.60 | **3.27** | -0.59 to -0.36 |
| 2026 (not used for any choice), this week (Now), all (1,958) | 5.63 | 5.55 | **5.00** | -0.75 to -0.52 |
| 2026 (not used for any choice), this week (Now), events (297) | 5.36 | 5.11 | **4.83** | -0.86 to -0.25 |
| 2026 (not used for any choice), next 3 weeks, all (1,781) | 4.14 | 4.06 | **3.56** | -0.69 to -0.48 |
| 2026 (not used for any choice), next 3 weeks, events (264) | 4.32 | 4.13 | **3.69** | -0.89 to -0.39 |

Constants were fitted on seasons up to 2024 and checked on 2025, so the 2020-2025 rows are partly in-sample; the 2026 rows are not.

Honest reading:

- **Most of the gain comes from the experts**, who alone do almost as well overall. The model adds most when a teammate was just hurt
  and in the middle of the week, when the last ranking is days old.
- Inherited roles are right on average, not one by one: Taylor Heinicke (2022) and Michael Carter (2025) did more than projected, Adrian Peterson
  (2021) and Tony Jones (2023) less. In events the final model is about 0.5-1 points too low.
- A single game is noisy: this week, in events, teammates' absences alone improve the error by an amount whose interval touches 0
  (-0.21 to +0.01); over 3 weeks or the rest of the season it clearly helps. "Now" is one week because it answers who to start.
- K and DEF: rest-of-season MAE 1.74 -> 1.68 and 2.14 -> 1.96. Replacement line (2021-2025): RB 7.7 -> 6.3 (players around it really scored 6.4),
  WR 10.3 -> 9.3 (really 8.4).

Tried and **not** adopted: depth chart order to split RB work (fit RMSE 0.1945 -> 0.1941), a correction by draft round for rookies (no gain in rounds 1-2; the later
rounds are covered by treating players the experts leave out as unranked), and trusting old rankings less when a role just changed (less bias, no less error).

### Backtest of his own projection

As-of weeks 2 / 4 / 8 / 12, seasons 2022-2025, 4,373 player-windows, target = actual PPG over the rest of the season
(`experiments/projection_variants.py`; `python -m ff.models.value --evaluate` runs the smaller 4 / 8 / 12 version: corr 0.80, MAE 2.74
vs 3.15 for season-to-date PPG and 3.21 for last season's PPG):

| Variant | Corr. | MAE (PPG) | Adopted? |
|---|---|---|---|
| Half-life 17 weeks, no boost (baseline) | 0.799 | 2.886 | |
| Shorter half-life 10 / 6 weeks | 0.796 / 0.781 | 2.958 / 3.093 | No, worse: more history is better |
| **Current-season games x 3** | **0.803** | **2.779** | **Yes** (x2: 2.805, x5: 2.779) |
| Blend with opportunity-based expected points (30-70%) | 0.799-0.792 | 2.90-2.93 | No, no gain |
| Team-offense trend factor | 0.799 | 2.803 | No, worse |
| Recent-usage-share trend factor (gamma 0.3 / 1.0) | 0.803 / 0.790 | 2.768 / 2.823 | No, +/-0.4% is noise |

Honest reading: generic statistical adjustments do not add much on top of "weighted recent PPG". What the stats cannot see (an offense that
improved in the offseason, a committee that just formed, a rookie's real role) is exactly what the adjustment boxes are for. The context lines
show the *facts the data does have* (touch shares, teammates, matchup) so your adjustment is informed.

**Assumptions to challenge:** "Now" = this week (`NOW_WEEKS`), redraft horizon (rest of this season; no aging curve or future value), flex/bench share constants, default K/DEF scoring,
DEF ids assume Sleeper uses team abbreviations (LAR for the Rams), no schedule-strength adjustment (the matchup signal is weak).

### Ranks and tiers

Every player has an **overall rank** and a **position rank** (e.g. "WR2"), plus a **tier (S/A/B/C/D/F)**, both
recomputed live in the browser for your connected league (they can shift a little with your league size and your
own adjustments, so they are not baked into the data file). Tiers are found with **Jenks natural breaks**, a
standard way to split a sorted list of numbers into groups that keeps each group's numbers close together and the
groups far apart, instead of a fixed cutoff like "top 12": two players a tier apart are worth noticeably more or
less than each other, two players in the same tier are close enough that the order between them barely matters.
Click any player's name (lineup, trade calculator, player values) for a small card with these badges plus his
projection breakdown.

### A bug fixed by user report: early-season swings from a single game

A user flagged that in Week 2 some well-established QBs (e.g. Matthew Stafford) were ranking near or below
replacement, below backups on worse offenses. Cause: the current-season boost (page above) was applied at full
strength (3x) from a player's very first game of the season. With only 1-2 games played, that one game could carry
3x the weight of any single game in the player's whole history, so one bad Week 1 outing swung a season-long
projection far more than one game should (confirmed on Stafford: a single 4.1-point Week 1 dropped his weighted
average by about 3 points). **Fix:** the boost now ramps up linearly over a player's first 3 games of the season
instead of applying at full strength immediately (`boost_ramp_games` in `ff/models/value.py`). Backtested against
the non-ramped version on Weeks 1-3 (2022-2025): aggregate error is about the same (MAE +0.02), for a real drop in
this kind of single-game swing (see `tests/test_value.py::test_season_boost_ramps_up_over_a_players_first_games_this_season`).
Not every case like this is a bug, though: Jaxson Dart ranking above Lamar Jackson survived the fix, because his
recent per-game numbers really have been that high in a small sample (13 games) — that is a real signal with a
real small-sample caveat, not a data error, and the rank/tier badges make that kind of "close but not equal" call
easier to read than a raw ranking number.

## Power rankings

`ff/models/power.py` (mirrored in `site/js/core.js`, checked by `tests/test_js_parity.py` on three different league formats):

- A player's expected contribution is `replacement + availability x (PPG - replacement)`: when he is out, a waiver replacement plays.
- The **lineup** is filled with the real slots: positional slots first, then flex slots (FLEX / SUPER_FLEX / ...) with the best remaining
  eligible players; K and DEF are slots too. An empty slot counts as replacement level.
- **Depth is not linear.** A bench player only plays when a starter he can replace is out, so he is worth
  `P(at least r of those starters miss the week) x (PPG - replacement)`, where r is his rank among bench players of that position.
  A thin team with two elite RBs and healthy starters loses almost nothing for lacking a third RB, and a team with fragile starters gets more credit for depth.
- **IR** players do not use bench spots (they are listed separately), **taxi** players are ignored, only the best `bench` players count.

Try it: `python -m ff.models.power rosters.json`.

## Trade calculator and finder

- **Calculator:** value each side gives and gets (points over replacement), the effect on each team's power
  (color-coded green/amber/red chips for at-a-glance reading, plus the numbers in a small table), and a *Context*
  section per player (projection breakdown, matchup, touch share, teammate competition, rank/tier badges) with an
  adjustment box. Value says what a player is worth on any roster; the power delta says what *your* lineup gains
  or loses.
- **Trade-chain simulation:** "Iniciar simulación" snapshots your league's rosters into a sandbox and locks your
  "you" side to one team; each trade you apply (any partner, one after another) updates that sandbox and a running
  log with the cumulative power change, so you can plan several trades across different teams and see where your
  roster ends up before proposing anything for real. It never touches your actual Sleeper rosters — "Terminar
  simulación" discards it. `FF.applyTrade()` in `core.js` is the pure function behind it (moves players between a
  plain roster map, carries IR tags with the player, does not mutate its input), checked in `core.test.js`.
- **League/position rank, before vs. after:** every trade preview shows a small table (League Rank, QB/RB/WR/TE/K/DEF
  Rank) comparing where your team stands in the whole league now vs. after the trade, green when a group improves
  and red when it drops — `FF.leagueRanks()` in `core.js`, reusing the same per-group scoring as the trade finder's
  "needs" ranking, checked in `core.test.js`.
- **Finder:** ranks your lineup groups (QB, RB, WR, TE, FLEX, K, DEF) against the league, then searches 1-for-1 and
  2-for-1 trades (you give two, get one) with every other team. A proposal must improve your lineup by >= 0.5 PPG,
  not hurt the partner's by more than 0.3 and keep values within about +/-12% for you; proposals that also improve
  the partner are marked as helping both teams, and each one opens in the calculator ("Check this trade"). It runs by
  itself when you open Find trades, and you can restrict it to positions. It runs in ~0.1 s in the
  browser for a 12-team league.
- **Player panel:** click any player's name, or search for him from any page, to open a side panel with his own URL: projection, rank this
  week and for the rest of the season, the reasons behind the projection, points by week, your adjustment and the full game log. QBs get
  passing columns; everyone else gets rushing/receiving/fumble/return columns. The weekly data is a separate file
  (`site/data/player_weeks.json`), loaded the first time a panel opens. **PROJ** changes with the teammates expected to be out each week,
  not with the opponent (see Known limits).

## Trade breakdown

The trade calculator answers first and explains below. It is built from templates over the site's own numbers (no LLM) and never changes them.

- The headline is the value call, corrected by your lineup: a fair trade that costs your starters points reads "Fair, but it hurts your lineup" (`FF.tradeHeadline`).
- "Every angle" covers best player, schedule left (from `ros.json`, incl. playoff weeks 15-17 via `def`), week-to-week scores (needs 3+ played games), rank by position before and after, your lineup and bye weeks, each with who it favors.
- It also says when the value side flips: the projection at which the top player's value gap closes.
- Weekly range and Bye weeks depend on `player_weeks.json`.

## Stats charts

League > Charts, in the style of RBSDM, but computed here: `pbp` already carries nflfastR's `epa`, `cpoe` and `success`
columns (the same ones RBSDM plots), so nothing is scraped from any other site. `ff.models.stats_charts` aggregates
them for the current regular season (through the last completed week) into `site/data/stats_charts.json`; the page
draws the scatters in plain SVG (layout math in `core.js`, unit-tested). QB: EPA/dropback vs CPOE; RB: EPA/rush vs
success rate (designed runs only); WR/TE: EPA/target vs average depth of target; teams: pass vs rush EPA/play for
offense and (flipped) defense. WR and TE each get five charts: EPA vs depth, target share vs yards per target, expected
vs actual fantasy points (`ff_opportunity`), overall vs red-zone target share, and separation vs YAC above expected
(NGS receiving). Routes run are not published in-season, so there are no YPRR/TPRR charts; target share and yards per
target stand in for them. Every chart has tinted quadrants with corner labels and a slider that hides low-volume players.

## Season stats

League > Touches: pick a team, pick a position, see how touches and targets are actually split this season
(`ff/models/season_usage.py`, exported to `site/data/team_usage.json`). RB/FB: games, snap share, rush attempt
share, target share (all as % of the *team's* season total). WR/TE: games, snap share, target share, plus target
*quality* — catchable target share, ADOT, air yards share, end-zone target share, and 3rd/4th-down target share
(these four as % of the *player's own* targets, i.e. what kind of looks he gets, not how many).

**Routes run and targets-per-route-run (TPRR) are deliberately left out.** The only public source for "who ran a
route on this play" is nflverse's play-participation data, and it lags a full season — as of writing it only
covers through the 2025 season, not the in-progress one. There is no way to compute a real current-season route
count from that, and approximating it from offensive snaps would mix route-runners with players who stayed in to
block, which is exactly the kind of made-up number this project tries not to ship. These will get added once that
data actually exists for the current season, not before.

Everything else here does update during the season: rush/target share from `player_stats`, ADOT and air yards
share from NextGen Stats receiving, and catchable/end-zone/3rd-4th-down target share from a join between
play-by-play and FTN's charting data (`is_catchable_ball`), all refreshed by the same daily pipeline as everything
else. Validated against a third-party site's numbers for two real players (a Packers WR pair) as a sanity check
before shipping — catchable/EZ/3rd-4th-down shares landed in the same range.


## Website

Static site in `site/` (plain HTML/CSS/JS, no build step; the font, Archivo, is served from `site/fonts` under the OFL). Four sections, each with its own URL:

- **My team** (`#/team`): best lineup for this week, players to check before kickoff, your rank at each position and backups moving up. Without a league it shows the form to connect one and who is moving up.
- **Trades** (`#/trades`, `#/trades/finder`): check a trade, or find trades that help you.
- **Players** (`#/players`): one ranking, for this week or the rest of the season. `?player=<Sleeper id>` opens a player on any page.
- **League** (`#/league`, `/schedule`, `/touches`, `/charts`): power rankings, schedule left, usage and efficiency charts.

Your Sleeper username and league are remembered in the browser only. Position colours are fixed across the site and checked for colour-blind separation.

Matchup labels: score 0-100 = where the opponent ranks among the 32 defenses in fantasy points allowed to that position (100 = easiest).
Favorable >= 67, Tough <= 33, Medium in between (`MATCHUP_FAVORABLE` / `MATCHUP_TOUGH` in `ff/models/value.py`). Backtests showed only a weak link
between this score and actual points allowed (correlation 0.06-0.12), so treat it as context, not a forecast.

How it works: the Python pipeline exports `site/data/player_values.js` (values keyed by Sleeper id, plus PPG pools so the browser can compute
replacement levels for your league). The browser calls Sleeper's public read-only API for leagues and rosters and computes everything locally.
No server, no API keys; your username and adjustments are stored in `localStorage` only.

```bash
python -m ff.models.value                      # refresh site/data
python -m http.server -d site 8000             # then open http://localhost:8000
```

**Deploy (GitHub Pages):** repo Settings -> Pages -> Source: **GitHub Actions**. `.github/workflows/deploy.yml` runs the tests, downloads
fresh data, rebuilds the values and publishes `site/` every day (or on demand from the Actions tab); your Sleeper roster, lineup and trades
are always read live by the browser, so only the projections/matchups/injuries side needs this refresh.

**Tests:** `pytest` (Python + JS parity) and `cd web_tests && npm install && npm test` (JS logic, a static HTML-order check, and a jsdom
smoke test of the page with a mocked Sleeper API).

**Known limits:**
- The league import was confirmed against the live Sleeper API by hand (username and league ID); the automated tests use mocks.
- The weekly game log (`site/data/player_weeks.json`) only covers the current season, to keep the file a reasonable size (about 2 MB
  uncompressed for the whole league) — no prior-season game-by-game history. Its **PROJ** column is the projection
  for that week given who is expected to be out, but not adjusted for the opponent (home/away, Vegas lines, etc.). There is also no "value went up/down this week" indicator, since that needs a stored
  history of past *values* (not just stats), which the static site does not currently keep.
- No automated feed of outside "ball knowledge" (beat-writer or expert commentary, injury-report nuance not yet reflected in the stats):
  considered scraping specific X/Twitter accounts for this, but decided against building it — X's API for that kind of use is paid, scraping
  outside an API risks violating its terms, and a scraper needs somewhere to run on a schedule, which a static GitHub Pages site does not
  have. The adjustment boxes exist for exactly this: read the news yourself and enter what the stats do not know.
- Sleeper scoring is only checked for PPR (a warning shows for non-standard reception scoring); K and DEF use a fixed default scoring, not
  your league's.
- The GitHub Actions workflow has been validated but not yet run on GitHub. Sleeper's API is free for non-commercial use only.

**On the roadmap, not built yet:** a weekly scorecard (projected vs. actual, to keep the backtests honest going forward), a team
stats/depth-chart tab (who is a team's WR1/WR2/etc., and which fantasy team owns each of a real team's players), a waiver-wire tab
(add/drop recommendations ranked like the trade finder), rank/value trend arrows (needs a stored history of past values — see Known
limits above), and prior-season weeks in the player card's game log.

## Quickstart

```bash
git clone https://github.com/<your-user>/fantasy-football-analytics.git
cd fantasy-football-analytics

python -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -e ".[dev]"

ff-download --report            # what is on disk right now
ff-download                     # download everything (pbp from 2024, the rest from 2012)
ff-download --datasets injuries snap_counts --start 2018
```

```python
from ff.data import load_raw

injuries = load_raw("injuries")                       # all downloaded seasons, Polars DataFrame
stats = load_raw("player_stats", seasons=[2025])
```

Build the matchup guide (writes CSVs to `data/processed/`):

```bash
python -m ff.features.defense                              # current season/week, PPR
python -m ff.features.defense --season 2025 --week 10 --scoring half
python -m ff.features.injuries                              # episodes, recovery, player risk
python -m ff.models.value                                    # player values -> data/processed + site/data JSON
python -m ff.models.value --evaluate                        # backtest his own projection
python -m ff.models.backtest                                # backtest the whole model (about a minute)
python -m ff.models.power rosters.json                      # rank teams: {"Team": ["sleeper_id", ...]}
```

Data is stored as Parquet under `data/raw/` (git-ignored, fully reproducible). Finished seasons are skipped on re-runs;
the current season is always refreshed.

## Project structure

```
src/ff/
  config.py            # paths
  league.py            # league format (scoring, lineup, bench)
  data.py              # load_raw(): read downloaded data
  ingest/              # data download (ff-download CLI)
  features/defense.py  # matchup guide: allowed-per-game ratings by defense
  features/injuries.py # injury episodes, recovery vs. control, player durability
  models/value.py      # player value: points over replacement, now and rest of season
  models/context.py    # work inherited from absent teammates, week by week
  models/experts.py    # expert consensus: rank -> points, blended into the projection
  models/backtest.py   # backtest of the whole model
  features/depth.py    # depth charts: who is next in line
  features/special.py  # kicker and team-defense projections
  models/power.py      # lineup-aware team power rankings
  models/trade.py      # trade evaluation: value + power delta for both teams
  models/weeklog.py    # per-player weekly game log for the player card's "Semana a semana" tab
  models/season_usage.py # season usage shares (snap/rush/target share, target quality) for the Season stats tab
  ingest/sleeper.py      # Sleeper injury details (body part, notes, news time) for the absence model and player card
  models/stats_charts.py # EPA / CPOE / success-rate tables from pbp for the Stats charts tab
experiments/           # backtests behind the model defaults (projection variants, injury history, context and expert fits)
site/                  # the website (index.html, js/core.js, js/app.js, data/)
web_tests/             # Node tests for the site (logic + jsdom smoke test)
tests/                 # pytest (includes JS parity check)
data/raw/              # downloaded data (git-ignored)
data/processed/        # derived tables (CSV)
data/manual/           # adjustments.csv: manual "ball knowledge" (tracked in git)
notebooks/             # exploration
.github/workflows/     # weekly data refresh + Pages deploy
```

## License

Code: MIT. Data: see nflverse licensing above.

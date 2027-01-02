"""Player value model: rest-of-season points over replacement (VORP) for QB / RB / WR / TE.

    value = sum over the weeks left of  P(he plays that week) x max(0, PPG that week - replacement PPG)
    now   = the same, this week only (0 on a bye)

Ingredients
  1. Projected PPG      recency-weighted PPR points per game over the last 3 seasons, shrunk toward the
                        replacement level (a player with no evidence is worth a replacement player), plus an
                        optional manual "ball knowledge" adjustment from ``data/manual/adjustments.csv``.
                        Each week it is corrected for the teammates who are out (``ff.models.context``) and moved part
                        of the way to the expert consensus (``ff.models.experts``).
  2. Replacement level  projected PPG of the player ranked ``teams x (starters + bench share)`` at his position among
                        players currently on a roster. This depends on the league (see ``ff.league``).
  3. P(plays)           week by week, through week 17: 1 - the chance he is still out (from historical injury
                        episodes, or the miss rate of his Questionable/Doubtful status) and - injury-proneness.

Everything is computed "as of" a (season, week) using only games played before that week, so the
projection part can be backtested (``--evaluate``; the whole model: ``python -m ff.models.backtest``).

Run::

    python -m ff.models.value --teams 12
    python -m ff.models.value --evaluate
"""
from __future__ import annotations

import argparse
import json

import polars as pl

from ff.config import HISTORY_DIR, PROCESSED_DIR, ROOT
from ff.data import load_raw
from ff.models.roles import add_roles, hurt_ids
from ff.features.defense import build_game_metrics, matchup_ratings
from ff.features.injuries import IR_STATUSES, ON_ROSTER, build_all
from ff.features.special import SLEEPER_TEAM, dst_games, kicker_games, project_special
from ff.league import BENCH_SHARE, FLEX_SHARE, KD_DEPTH, POSITIONS, SLOT_ELIGIBLE, League
from ff.features.depth import depth_ranks
from ff.models.context import DELTA_SCHEMA, context_deltas, opportunity_games, weekly_out
from ff.models.experts import STARTER_POINTS, blend, expert_points, load_rankings, ranks_before
from ff.models.value_common import WEEKS

MATCHUP_FAVORABLE = 67  # matchup score (0-100) at or above this = "Favorable"
MATCHUP_TOUGH = 33      # at or below this = "Tough"; in between = "Medium"
LAST_WEEK = 17          # fantasy seasons end in week 17 (NFL teams rest starters in week 18)
NOW_WEEKS = 1           # "value now" looks at this week only: who to start today
TIER_WEEKS = 3          # a real role in any of the next 3 weeks = not an unused backup
IR_MINIMUM = 4          # games a player must miss once he goes on injured reserve
# A healthy regular almost always plays this week; the risk of a NEW injury builds up week after week. Share of the
# base miss rate that applies 0, 1, 2... team games from now (regulars not on the report, 2018-2024: 1% this week, 7%
# the next one, 10%, 13%, 14%... 21% after 11 games).
MISS_RAMP = (0.1, 0.45, 0.65, 0.8, 0.9, 0.95, 1.0, 1.05, 1.1, 1.2)
ROLE_SHARE = 0.15       # inheriting this much of the team's work = a real role: no "unused backup" discount
MANUAL = ROOT / "data" / "manual" / "adjustments.csv"
SITE_JSON = ROOT / "site" / "data" / "player_values.json"  # its folder also gets player_values.js


# --------------------------------------------------------------------------- inputs
def current_roster(
    rosters_weekly: pl.DataFrame, as_of: tuple[int, int], positions: tuple[str, ...] = POSITIONS
) -> pl.DataFrame:
    """Players currently on a roster (latest weekly row up to ``as_of``), with sleeper_id and age."""
    season, week = as_of
    return (
        rosters_weekly.filter(
            (pl.col("season") == season) & (pl.col("game_type") == "REG") & (pl.col("week") <= week)
            & pl.col("position").is_in(list(positions))
        )
        .sort("week")
        .group_by("gsis_id")
        .agg(
            pl.col("full_name").last(), pl.col("position").last(), pl.col("team").last(),
            pl.col("status").last(), pl.col("sleeper_id").last(), pl.col("birth_date").last(),
            pl.col("week").max().alias("latest_week"),
        )
        .filter(pl.col("status").is_in(ON_ROSTER))
        .with_columns(age=((pl.date(season, 9, 1) - pl.col("birth_date")).dt.total_days() / 365.25).round(1))
    )


def remaining_games(schedules: pl.DataFrame, as_of: tuple[int, int]) -> pl.DataFrame:
    """Team games left from the ``as_of`` week through ``LAST_WEEK``, and which weeks (byes are handled automatically)."""
    season, week = as_of
    reg = schedules.filter(
        (pl.col("season") == season) & (pl.col("game_type") == "REG") & pl.col("week").is_between(week, LAST_WEEK)
    )
    sides = pl.concat([reg.select("week", team="home_team"), reg.select("week", team="away_team")])
    return sides.group_by("team").agg(pl.len().alias("remaining"), pl.col("week").sort().alias("weeks"))


def load_adjustments(path=MANUAL) -> pl.DataFrame:
    """Manual 'ball knowledge': columns gsis_id (or name), ppg_delta, note. Missing file = no adjustments."""
    schema = {"gsis_id": pl.String, "name": pl.String, "ppg_delta": pl.Float64, "note": pl.String}
    if not path.exists():
        return pl.DataFrame(schema=schema)
    return pl.read_csv(path, schema_overrides=schema).filter(pl.col("ppg_delta").is_not_null())


# --------------------------------------------------------------------------- projection
def project_ppg(
    log: pl.DataFrame,
    directory: pl.DataFrame,
    active: pl.DataFrame,
    league: League,
    as_of: tuple[int, int],
    half_life: float = 17.0,
    min_share: float = 0.0,
    prior_k: float = 4.0,
    window_seasons: int = 3,
    season_boost: float = 3.0,
    boost_ramp_games: int = 3,
) -> tuple[pl.DataFrame, dict[str, float]]:
    """Projected PPG for every active player + replacement PPG per position.

    Tried and rejected: down-weighting games PLAYED HURT (on the injury report and < 50% of his own median snap
    share). Backtest 2022-2025, weeks 4-12 (10,954 projections): MAE 2.808 -> 2.811 (weight 0.25) and the
    over-projection of the affected players grew (+0.14 -> +0.39), so injured games are NOT noise: players who
    play hurt tend to keep underperforming.

    EVERY game he appeared in counts (``min_share`` = 0). It used to skip games with < 20% of the offensive
    snaps, to avoid punishing a player for the game he got hurt in, but that deletes exactly the bad games of
    backups: a RB3 with one 40%-snap game that went well and one 6%-snap game that did not looked like a
    14-ppg back. Backtested on 2022-2025 (7,553 projections, weeks 4-12), the old rule over-projected players
    who average < 30% of the snaps by +4.3 ppg; counting all games alone cut that to +1.7.

    The prior also depends on his role now. A player's pull toward "league replacement" used to be the same
    for everyone (so a RB3 with no track record started at a starting-caliber 9 ppg). Now each position gets a
    line ppr ~ snap share (fitted on the same recent window), and the prior is that line at HIS recency-weighted
    snap share: continuous, no cutoff (a committee RB1 at 58% of the snaps is simply further up the line than a
    20% back). With both changes, error on the same backtest fell 3.46 -> 2.65 (backups 4.72 -> 2.27, starters
    unchanged at ~3.0), and for players with <= 2 games this season 4.57 -> 2.58. Players with no history at all
    (and positions whose line cannot be fitted) still start at replacement level.

    Weights halve every ``half_life`` weeks, and games of the current season count more (roles change over the
    offseason; in backtests a boost of 3 cut the error ~4% versus no boost). Early in the season that boost is
    RAMPED UP over a player's first ``boost_ramp_games`` current-season games instead of applied at full
    strength immediately, so one boom or bust week does not get 3x the weight of any game in his history.
    """
    season, week = as_of
    now_t = season * WEEKS + week
    hist = (
        log.filter(
            (pl.col("key") < season * 100 + week) & (pl.col("season") > season - window_seasons)
            & (pl.col("offense_pct") >= min_share) & pl.col("ppr").is_not_null()
        )
        .join(active.select("gsis_id", "position"), on="gsis_id", how="inner")
        .with_columns(
            cur_rank=pl.when(pl.col("season") == season)
            .then(pl.col("week").rank("ordinal").over("gsis_id", "season"))
            .otherwise(None)
        )
        .with_columns(
            eff_boost=pl.when(pl.col("season") != season)
            .then(1.0)
            .when(boost_ramp_games <= 0)
            .then(pl.lit(season_boost))
            .otherwise(1.0 + (season_boost - 1.0) * (pl.col("cur_rank").clip(upper_bound=boost_ramp_games) / max(boost_ramp_games, 1)))
        )
        .with_columns(w=0.5 ** ((now_t - (pl.col("season") * WEEKS + pl.col("week"))) / half_life) * pl.col("eff_boost"))
    )
    agg = (
        hist.group_by("gsis_id")
        .agg(
            pl.len().alias("games"),
            pl.col("w").sum().alias("eff_games"),
            (pl.col("w") * pl.col("ppr")).sum().alias("wp"),
            (pl.col("w") * pl.col("offense_pct")).sum().alias("wr"),
        )
        .with_columns(raw_ppg=pl.col("wp") / pl.col("eff_games"), role=pl.col("wr") / pl.col("eff_games"))
    )
    # per-position line: fantasy points per game as a function of snap share (ordinary least squares)
    line = (
        hist.group_by("position")
        .agg(slope=(pl.cov("offense_pct", "ppr") / pl.col("offense_pct").var()).fill_nan(None), mx=pl.col("offense_pct").mean(), my=pl.col("ppr").mean())
        .with_columns(icept=pl.col("my") - pl.col("slope") * pl.col("mx"))
        .select("position", "slope", "icept")
    )
    table = active.select("gsis_id", "position").join(agg, on="gsis_id", how="left").with_columns(
        pl.col("games").fill_null(0), pl.col("eff_games").fill_null(0.0), pl.col("wp").fill_null(0.0)
    )

    replacement: dict[str, float] = {}
    for pos in POSITIONS:
        vals = (
            table.filter((pl.col("position") == pos) & (pl.col("games") >= 6))
            .sort("raw_ppg", descending=True)["raw_ppg"]
        )
        replacement[pos] = float(vals[min(league.replacement_rank(pos), len(vals)) - 1]) if len(vals) else 0.0

    repl = pl.DataFrame({"position": list(replacement), "replacement_ppg": list(replacement.values())})
    out = (
        table.join(repl, on="position").join(line, on="position", how="left")
        .with_columns(
            # prior = the position line at his own snap share; replacement level if there is no usable line or no history
            prior=pl.coalesce((pl.col("icept") + pl.col("slope") * pl.col("role")).fill_nan(None), pl.col("replacement_ppg")),
        )
        .with_columns(
            proj_ppg=(pl.col("wp") + prior_k * pl.col("prior")) / (pl.col("eff_games") + prior_k)
        )
        .drop("wr", "role", "slope", "icept", "prior", strict=False)
    )
    return out, replacement


# --------------------------------------------------------------------------- availability
def miss_rates(injuries: pl.DataFrame, log: pl.DataFrame, directory: pl.DataFrame, before_key: int) -> dict[str, float]:
    """P(player does not play | his game status on the injury report), from history (2013+)."""
    inj = (
        injuries.filter(pl.col("game_type") == "REG")
        .with_columns(pl.col("season").cast(pl.Int32), pl.col("week").cast(pl.Int32))
        .filter((pl.col("season") >= 2013) & (pl.col("season") * 100 + pl.col("week") < before_key))
        .join(directory.select("gsis_id"), on="gsis_id", how="semi")
        .filter(pl.col("report_status").is_in(["Questionable", "Doubtful", "Out"]))
    )
    played = log.select("gsis_id", "season", "week").with_columns(played=pl.lit(True))
    j = inj.join(played, on=["gsis_id", "season", "week"], how="left").with_columns(pl.col("played").fill_null(False))
    rows = j.group_by("report_status").agg((1 - pl.col("played").mean()).alias("p"))
    return dict(zip(rows["report_status"], rows["p"]))


def out_curves(players: pl.DataFrame, episodes: pl.DataFrame, season: int, p_miss: dict[str, float]) -> pl.Series:
    """P(out) for this week and each of the following team games (a list of ``WEEKS`` numbers per player).

    Expects columns ``on_ir``, ``k`` (games missed so far in his ongoing NFL-report episode, null if none), ``cur_injury``
    (that episode's label), ``report_status``, ``last_practice``, ``sl_status``, ``sl_part``. Rules, in order:
      - ACL / Achilles while on IR -> out for the rest of the season (assumption, see ``ff.ingest.sleeper``);
      - on IR with NO episode in the NFL report (rookies, IR-before-report), or one it could only label "Unlabeled (IR)",
        but with a Sleeper body part -> history of that body part, counting the games already missed (1 if unknown);
      - an ongoing episode -> history of absences at least that long (and of that injury);
      - on IR and nothing else known -> only the in-season minimum;
      - Sleeper says Out / Doubtful and the NFL report has not said otherwise yet -> out now; if the reason is an injury,
        then like any absence that starts today, and if it is not ("Personal", "Coach's Decision"), just this week;
      - Questionable / Doubtful on the report -> how often such players miss that one game.
    Whatever the rule, a player on IR cannot play before ``IR_MINIMUM`` games have passed.
    """
    from ff.ingest.sleeper import base_body_part, is_injury, is_season_ending

    cache: dict[tuple, list[float]] = {}

    def history(k: int, on_ir: bool, injury: str | None) -> list[float]:
        key = (k, on_ir, injury)
        if key not in cache:
            cache[key] = weekly_out(episodes, k, season, WEEKS, on_ir, injury)
        return cache[key]

    first = lambda p: [p] + [0.0] * (WEEKS - 1)  # noqa: E731
    out = []
    for r in players.iter_rows(named=True):
        part, sl, k = r["sl_part"], r["sl_status"], r["k"]
        ir = bool(r["on_ir"]) or sl == "IR"
        locked = max(0, IR_MINIMUM - max(0, int(r["ir_so_far"] or 0) - 1)) if ir else 0  # games he cannot play by rule
        if part and ir and is_season_ending(part):
            out.append([1.0] * WEEKS)
        elif part and ir and (k is None or r["cur_injury"] == "Unlabeled (IR)"):
            out.append(history(int(k or 1), True, base_body_part(part)))  # Sleeper says IR even if the NFL data has not caught up
        elif k is not None:
            out.append(history(int(k), bool(r["on_ir"]), r["cur_injury"]))
        elif r["on_ir"]:
            out.append([0.0] * WEEKS)  # only the minimum below
        elif sl in ("Out", "Doubtful") and r["report_status"] is None and r["last_practice"] != "Full":
            p = 1.0 if sl == "Out" else p_miss.get("Doubtful", 1.0)
            out.append([p * x for x in history(1, False, base_body_part(part))] if is_injury(part) else first(p))
        else:
            out.append(first(p_miss.get(r["report_status"], 0.0)))
        if locked:
            out[-1] = [1.0] * locked + out[-1][locked:]
    return pl.Series("out_curve", out, dtype=pl.List(pl.Float64))


def availability(
    players: pl.DataFrame,
    tables: dict[str, pl.DataFrame],
    injuries: pl.DataFrame,
    as_of: tuple[int, int],
    sleeper: pl.DataFrame | None = None,
) -> pl.DataFrame:
    """Adds ``absence_now`` (games he is expected to miss from now) and ``base_miss_rate``."""
    season, week = as_of
    episodes, risk, log, directory = tables["episodes"], tables["risk"], tables["log"], tables["directory"]
    p_miss = miss_rates(injuries, log, directory, season * 100 + week)

    # Injury-report status for the as_of week (fall back to the previous week if not published yet).
    # ``last_practice`` (Full/Limited/Did Not Participate) is the most RECENT, most VERIFIABLE signal the
    # public report gives — unlike a specific return-week guess, it is never a prediction, just "did he
    # practice", so it does not go stale or mislead the way a games-to-return estimate can on a thin sample.
    inj = injuries.filter((pl.col("game_type") == "REG") & (pl.col("season") == season))
    weeks = inj["week"].cast(pl.Int32).unique().sort().to_list()
    usable = [w for w in weeks if w <= week]
    report_week = usable[-1] if usable else week
    status = (
        inj.filter(pl.col("week") == report_week)
        .with_columns(last_practice=pl.col("practice_status").str.extract(r"^(Full|Limited|Did Not)", 1))
        .select("gsis_id", "report_status", "last_practice")
        .unique("gsis_id")
    )

    # Ongoing episode = one that reaches the most recent week we have a real signal for. Use ``report_week``
    # (same fallback as ``status`` above), NOT ``players["latest_week"].max()`` (roster/snap data, which can
    # lag the injury report by a week): early in a week, before that week's report has posted, an episode
    # legitimately still ongoing would otherwise look "over" just because no signal row exists for it yet,
    # silently falling back to the cruder flat per-report-status miss rate below instead of the real episode
    # history (verified against live data: a player Out in week 5 with no week-6 report row yet).
    # ``cur_injury`` is what he is ACTUALLY dealing with right now (not ``most_common_injury`` below, which
    # is his history over the past 3 seasons).
    ongoing = (
        episodes.filter((pl.col("season") == season) & (pl.col("end_week") >= report_week))
        .select("gsis_id", k=pl.col("games_missed"), ir_so_far=pl.col("ir_games"), cur_injury=pl.col("injury"))
        .unique("gsis_id")
    )
    on_ir = pl.col("status").is_in(list(IR_STATUSES))
    fallback_rate = risk.group_by("position").agg(pl.col("shrunk_rate").mean().alias("pos_rate"))
    if sleeper is None or "sleeper_id" not in players.columns:
        sleeper = pl.DataFrame(schema={"sleeper_id": pl.String, "sl_status": pl.String, "sl_part": pl.String, "sl_notes": pl.String, "sl_news": pl.Int64})
    else:
        sleeper = sleeper.with_columns(pl.col("sleeper_id").cast(pl.String))
        players = players.with_columns(pl.col("sleeper_id").cast(pl.String))
    if "sleeper_id" not in players.columns:
        players = players.with_columns(sleeper_id=pl.lit(None, dtype=pl.String))
    joined = (
        players.with_columns(on_ir=on_ir)
        .join(sleeper, on="sleeper_id", how="left")
        .join(status, on="gsis_id", how="left")
        .join(ongoing, on="gsis_id", how="left")
        .join(risk.select("gsis_id", "shrunk_rate", "expected_missed_per_17", "most_common_injury"), on="gsis_id", how="left")
        .join(fallback_rate, on="position", how="left")
    )
    return (
        joined.with_columns(out_curves(joined, episodes, season, p_miss))
        .with_columns(
            base_miss_rate=pl.coalesce("shrunk_rate", "pos_rate"),
            absence_now=pl.struct("out_curve", "remaining").map_elements(
                lambda x: float(sum(x["out_curve"][: x["remaining"] or 0])), return_dtype=pl.Float64
            ),
        )
        .drop("shrunk_rate", "pos_rate", "k", "ir_so_far", "on_ir")
    )


# --------------------------------------------------------------------------- week by week
def weekly_plan(
    players: pl.DataFrame, deltas: pl.DataFrame, names: dict[str, str], as_of_week: int,
    experts: dict[str, dict[str, float]] | None = None,
) -> pl.DataFrame:
    """Projected PPG and P(plays) for every remaining team week, with teammates' absences priced in.

    Adds ``wk_ppg`` and ``wk_play`` (lists aligned with ``weeks``), ``ctx_ppg`` (average correction over the
    ``NOW_WEEKS`` window), ``ctx_because`` (who he inherits work from) and ``ctx_car`` / ``ctx_tgt`` (extra carries and
    targets per game now). A backup who inherits a real role is no longer an unused backup: his ``tier`` becomes 0 and
    the ``play_rate`` discount fades, only in the weeks the absence lasts. ``experts`` (see ``ff.models.experts``) then
    moves the PPG part of the way to the consensus; ``xp_ppg`` is how much, on average over the same window.
    """
    from ff.models.context import VOLUME

    by: dict[str, dict[int, dict]] = {}
    for r in deltas.iter_rows(named=True):
        by.setdefault(r["gsis_id"], {})[r["week"]] = r
    rows = []
    for p in players.select("gsis_id", "weeks", "proj_ppg", "out_curve", "base_miss_rate", "play_rate", "tier").iter_rows(named=True):
        weeks, mine = p["weeks"] or [], by.get(p["gsis_id"], {})
        ppg, play, now, because = [], [], [], []
        tier, points = p["tier"], (experts or {}).get(p["gsis_id"], {})
        for n, w in enumerate(weeks):
            d = mine.get(w)
            gain = max(d["d_car"], d["d_tgt"], 0.0) if d else 0.0
            seen = points.get("week" if w == as_of_week else "ros", 0.0) / STARTER_POINTS  # experts expect him to play
            role = min(1.0, max(gain / ROLE_SHARE, seen))
            rate = p["play_rate"] + (1 - p["play_rate"]) * role
            out = p["out_curve"][n] if n < len(p["out_curve"]) else 0.0
            if d and d["start"] is not None:  # a QB on a team whose starter is hurt: who starts is already settled
                role, rate, out = d["start"], d["start"], 0.0
            ppg.append(max(0.0, p["proj_ppg"] + (d["d_ppg"] if d else 0.0)))
            miss = p["base_miss_rate"] * MISS_RAMP[min(n, len(MISS_RAMP) - 1)]
            play.append((1 - out) * (1 - miss) * rate)
            if w < as_of_week + TIER_WEEKS and seen >= 1:
                tier = 0
            if w < as_of_week + NOW_WEEKS and d:
                now.append(d)
                because += [names.get(j, j) for j in d["because"] if names.get(j, j) not in because]
            if w < as_of_week + TIER_WEEKS and d:
                if role >= 0.5 if d["start"] is not None else role >= 1:
                    tier = 0
        m = lambda k: sum(x[k] for x in now) / len(now) if now else 0.0  # noqa: E731
        moved, play = blend(ppg, play, bool(weeks) and weeks[0] == as_of_week, points) if points else (ppg, play)
        near = [b - a for w, a, b in zip(weeks, ppg, moved) if w < as_of_week + NOW_WEEKS]
        ppg = moved
        rows.append((p["gsis_id"], ppg, play, sum(near) / len(near) if near else 0.0, m("d_ppg"), m("d_car") * VOLUME["car"], m("d_tgt") * VOLUME["tgt"], because, tier))
    return players.drop("tier").join(pl.DataFrame(rows, orient="row", schema={
        "gsis_id": pl.String, "wk_ppg": pl.List(pl.Float64), "wk_play": pl.List(pl.Float64), "xp_ppg": pl.Float64, "ctx_ppg": pl.Float64,
        "ctx_car": pl.Float64, "ctx_tgt": pl.Float64, "ctx_because": pl.List(pl.String), "tier": pl.Int32,
    }), on="gsis_id", how="left")


# --------------------------------------------------------------------------- context (matchup, role)
def matchup_scores(as_of: tuple[int, int]) -> pl.DataFrame:
    """Opponent and matchup score (0-100, 100 = easiest defense for that position) for the as_of week.

    Score = 100 x (32 - rank) / 31, where rank 1 = the defense that allows the most fantasy points to the
    position (recency-weighted, last 2 seasons; see ``ff.features.defense``). In backtests this signal was weak
    (correlation ~0.06-0.12 with actual points allowed), so the site shows it as context, not as a forecast.
    """
    season, week = as_of
    stats = load_raw("player_stats", seasons=[season - 2, season - 1, season])
    ratings = matchup_ratings(build_game_metrics(stats, "ppr"), as_of).filter(pl.col("metric").str.starts_with("pts_"))
    n = ratings["defense"].n_unique()
    sched = load_raw("schedules").filter(
        (pl.col("season") == season) & (pl.col("week") == week) & (pl.col("game_type") == "REG")
    )
    sides = pl.concat(
        [sched.select(team="home_team", opp="away_team"), sched.select(team="away_team", opp="home_team")]
    )
    return (
        sides.join(ratings.select("defense", "metric", "rank"), left_on="opp", right_on="defense")
        .with_columns(
            position=pl.col("metric").str.replace("pts_", ""),
            mu=(100 * (n - pl.col("rank")) / (n - 1)).round(0).cast(pl.Int32),
        )
        .select("team", "position", "opp", "mu")
    )


def role_context(players: pl.DataFrame, as_of: tuple[int, int]) -> pl.DataFrame:
    """Share of the team's rush+target opportunities (last 4 games vs. last season) and the main teammate at
    the same position, so a committee (e.g. two RBs splitting carries) is visible."""
    season, week = as_of
    fo = (
        load_raw("ff_opportunity", seasons=[season - 1, season])
        .with_columns(pl.col("season").cast(pl.Int32), pl.col("week").cast(pl.Int32))
        .filter(pl.col("season") * 100 + pl.col("week") < season * 100 + week)
        .select(
            gsis_id="player_id", season="season", week="week",
            opp=pl.col("rush_attempt").fill_null(0) + pl.col("rec_attempt").fill_null(0),
            opp_team=pl.col("rush_attempt_team").fill_null(0) + pl.col("rec_attempt_team").fill_null(0),
        )
        .filter(pl.col("opp_team") > 0)
        .with_columns(share=pl.col("opp") / pl.col("opp_team"))
        .unique(["gsis_id", "season", "week"])
        .sort("gsis_id", "season", "week")
    )
    now = fo.group_by("gsis_id").agg(pl.col("share").tail(4).mean().alias("share_now"))
    prev = fo.filter(pl.col("season") == season - 1).group_by("gsis_id").agg(pl.col("share").mean().alias("share_prev"))
    df = (
        players.filter(pl.col("position") != "QB").select("gsis_id", "team", "position", "full_name")
        .join(now, on="gsis_id", how="left").join(prev, on="gsis_id", how="left")
    )
    mates = (
        df.select("gsis_id", "team", "position")
        .join(df.select(mate_id="gsis_id", team="team", position="position", mate="full_name", mate_share="share_now"),
              on=["team", "position"])
        .filter((pl.col("gsis_id") != pl.col("mate_id")) & pl.col("mate_share").is_not_null())
        .sort("mate_share", descending=True)
        .group_by("gsis_id", maintain_order=True)
        .first()
        .select("gsis_id", "mate", "mate_share")
    )
    return df.select("gsis_id", "share_now", "share_prev").join(mates, on="gsis_id", how="left")


# --------------------------------------------------------------------------- assembly
def _adjustments_frame() -> tuple[pl.DataFrame, pl.DataFrame]:
    adj = load_adjustments()
    by_id = adj.filter(pl.col("gsis_id").is_not_null() & (pl.col("gsis_id") != "")).select(
        "gsis_id", d_id="ppg_delta", n_id="note"
    )
    by_name = adj.filter(pl.col("gsis_id").is_null() | (pl.col("gsis_id") == "")).select(
        name_lc=pl.col("name").str.to_lowercase(), d_nm="ppg_delta", n_nm="note"
    )
    return by_id, by_name


def _score(players: pl.DataFrame, as_of_week: int) -> pl.DataFrame:
    """Manual adjustments, expected games, availability and the two values (needs ``weeks``, ``wk_ppg``, ``wk_play``
    and ``replacement_ppg``).

    Both values are sums over weeks of P(plays) x max(0, ppg - replacement): ``value`` over the rest of the season,
    ``value_now`` over the first ``NOW_WEEKS`` (this week). The floor is per week because you only start a player in the weeks
    he helps: a backup is worth his weeks as a starter and nothing (not less) once the starter is back."""
    by_id, by_name = _adjustments_frame()
    players = (
        players.with_columns(name_lc=pl.col("full_name").str.to_lowercase())
        .join(by_id, on="gsis_id", how="left")
        .join(by_name, on="name_lc", how="left")
        .with_columns(
            adj_ppg=pl.coalesce("d_id", "d_nm").fill_null(0.0),
            adj_note=pl.coalesce("n_id", "n_nm"),
        )
        .drop("name_lc", "d_id", "d_nm", "n_id", "n_nm")
    )
    rows = []
    for p in players.select("weeks", "wk_ppg", "wk_play", "proj_ppg", "adj_ppg", "replacement_ppg").iter_rows(named=True):
        wk = [(w, q + p["adj_ppg"], g) for w, q, g in zip(p["weeks"] or [], p["wk_ppg"] or [], p["wk_play"] or [])]
        games = sum(g for _, _, g in wk)
        ppg = sum(q * g for _, q, g in wk) / games if games > 1e-9 else p["proj_ppg"] + p["adj_ppg"]
        over = [(w, max(0.0, q - p["replacement_ppg"]) * g) for w, q, g in wk]
        rows.append((ppg, games, (ppg - p["replacement_ppg"]) * games, sum(v for _, v in over),
                     sum(v for w, v in over if w < as_of_week + NOW_WEEKS)))
    f = pl.Float64
    scored = pl.DataFrame(rows, orient="row", schema={"final_ppg": f, "exp_games": f, "vorp": f, "value": f, "value_now": f})
    return players.hstack(scored).with_columns(
        availability=pl.when(pl.col("remaining") > 0).then(pl.col("exp_games") / pl.col("remaining")).otherwise(0.0),
    ).with_columns(exp_ppg=pl.col("final_ppg") * pl.col("availability"))


def _replacement(table: pl.DataFrame, pos: str, league: League, ppg: str = "proj_ppg") -> tuple[float, list[float]]:
    """PPG of the player at the league's replacement rank, and the whole pool (so the website can redo it for ITS league).

    The pool holds PROJECTED points, the same number the players are valued with. It used to hold their raw averages,
    which are more spread out, so the line was too high: in 2021-2025 players around it really scored 6.4 ppg at RB and
    8.4 at WR, the raw line said 7.7 and 10.3, and the projected one says 6.3 and 9.3."""
    vals = table.filter((pl.col("position") == pos) & pl.col(ppg).is_not_null())[ppg].sort(descending=True)
    if not len(vals):
        return 0.0, []
    return float(vals[min(league.replacement_rank(pos), len(vals)) - 1]), [round(float(v), 2) for v in vals]


def _usable(players: pl.DataFrame) -> pl.DataFrame:
    """Players you could actually start: a role, and more likely than not to play. ``level`` = PPG when they play."""
    def level(x: dict) -> float | None:
        ppg, play = x["wk_ppg"] or [], x["wk_play"] or []
        return sum(a * b for a, b in zip(ppg, play)) / sum(play) if play and sum(play) / len(play) > 0.5 else None

    return players.with_columns(
        level=pl.struct("wk_ppg", "wk_play").map_elements(level, return_dtype=pl.Float64, skip_nulls=False)
    ).filter((pl.col("tier") == 0) & pl.col("level").is_not_null())


def build_player_values(
    league: League, as_of: tuple[int, int], tables: dict[str, pl.DataFrame] | None = None,
    sleeper: pl.DataFrame | None = None, context: bool = True, experts: bool = True,
) -> tuple[pl.DataFrame, dict[str, float], dict[str, list[float]]]:
    """Values for QB/RB/WR/TE plus K and DEF. Returns (players, replacement PPG per position, ppg pools).

    ``tables`` (from ``build_all``) can be passed in to avoid recomputing the injury tables. ``context`` = False turns off
    the teammate correction (every week gets the base projection), which is what the backtest compares against; ``experts`` = False turns off the consensus rankings.
    """
    season, week = as_of
    rw = load_raw("rosters_weekly")
    injuries = load_raw("injuries")
    tables = tables or build_all(season)

    active = current_roster(rw, as_of)
    proj, replacement = project_ppg(tables["log"], tables["directory"], active, league, as_of)
    players = (
        active.join(proj.select("gsis_id", "games", "eff_games", "raw_ppg", "proj_ppg", "replacement_ppg"), on="gsis_id")
        .join(remaining_games(load_raw("schedules"), as_of), on="team", how="left")
        .with_columns(pl.col("remaining").fill_null(0))
    )
    players = availability(players, tables, injuries, as_of, sleeper)

    pools: dict[str, list[float]] = {}

    # ---- kickers and team defenses
    ps = load_raw("player_stats")
    schedules = load_raw("schedules")
    kact = current_roster(rw, as_of, positions=("K",)).with_columns(position=pl.lit("K"))
    kproj = project_special(kicker_games(ps), "gsis_id", kact, as_of)
    teams = pl.DataFrame({"team": sorted(set(schedules.filter(pl.col("season") == season)["home_team"].to_list()))})
    dproj = project_special(dst_games(load_raw("team_stats"), schedules), "team", teams, as_of, prior_k=60.0).with_columns(
        gsis_id=pl.col("team"), full_name=pl.col("team") + " D/ST", position=pl.lit("DEF"),
        sleeper_id=pl.col("team").replace(SLEEPER_TEAM), age=pl.lit(None, dtype=pl.Float64),
        status=pl.lit("ACT"), birth_date=pl.lit(None, dtype=pl.Date),
    )
    special = pl.concat([kproj.select(*_SPECIAL_COLS), dproj.select(*_SPECIAL_COLS)], how="vertical_relaxed")
    for pos in ("K", "DEF"):
        replacement[pos], pools[pos] = _replacement(special, pos, league)
    special = (
        special.join(pl.DataFrame({"position": ["K", "DEF"], "replacement_ppg": [replacement["K"], replacement["DEF"]]}), on="position")
        .join(remaining_games(schedules, as_of), on="team", how="left")
        .with_columns(
            pl.col("remaining").fill_null(0), absence_now=pl.lit(0.0), base_miss_rate=pl.lit(0.0),
            report_status=pl.lit(None, dtype=pl.String), most_common_injury=pl.lit(None, dtype=pl.String),
            cur_injury=pl.lit(None, dtype=pl.String), last_practice=pl.lit(None, dtype=pl.String),
            sl_status=pl.lit(None, dtype=pl.String), sl_part=pl.lit(None, dtype=pl.String), sl_notes=pl.lit(None, dtype=pl.String),
            sl_news=pl.lit(None, dtype=pl.Int64),
        )
    )

    players = add_roles(players, tables["log"], as_of, hurt_ids(injuries, rw, as_of))
    deltas = pl.DataFrame(schema=DELTA_SCHEMA)
    if context:
        recent = [season - 2, season - 1, season]
        games = opportunity_games(load_raw("ff_opportunity", seasons=recent), rw, tables["log"], injuries, recent)
        out = {g: c for g, c in players.select("gsis_id", "out_curve").iter_rows() if max(c) > 0}
        team_weeks = {t: w for t, w in players.select("team", "weeks").unique("team").iter_rows() if w}
        deltas = context_deltas(players, games, out, team_weeks, as_of, depth=depth_ranks(as_of, schedules))
    points = {}
    if experts:
        ranks = ranks_before(load_rankings(), schedules, players, as_of)
        points = expert_points(ranks, dict(players.select("gsis_id", "position").iter_rows()))
    names = dict(rw.select("gsis_id", "full_name").drop_nulls().iter_rows())
    players = weekly_plan(players, deltas, names, week, points)
    usable = _usable(players)
    for pos in POSITIONS:
        level, pools[pos] = _replacement(usable, pos, league, "level")
        replacement[pos] = level if pools[pos] else replacement[pos]  # season over: keep the line of past averages
    players = _score(players.with_columns(replacement_ppg=pl.col("position").replace_strict(replacement, return_dtype=pl.Float64)), week)
    special = special.with_columns(
        wk_ppg=pl.struct("weeks", "proj_ppg").map_elements(lambda x: [x["proj_ppg"]] * len(x["weeks"] or []), return_dtype=pl.List(pl.Float64)),
        wk_play=pl.col("weeks").map_elements(lambda w: [1.0] * len(w), return_dtype=pl.List(pl.Float64)),
        xp_ppg=pl.lit(0.0), ctx_ppg=pl.lit(0.0), ctx_car=pl.lit(0.0), ctx_tgt=pl.lit(0.0), ctx_because=pl.lit([], dtype=pl.List(pl.String)),
    )
    special = _score(special, week).with_columns(tier=pl.lit(0, dtype=pl.Int32))

    # ---- context: matchup + role
    mu = matchup_scores(as_of)
    role = role_context(players, as_of)
    players = players.join(mu, on=["team", "position"], how="left").join(role, on="gsis_id", how="left")
    special = special.with_columns(
        opp=pl.lit(None, dtype=pl.String), mu=pl.lit(None, dtype=pl.Int32), share_now=pl.lit(None, dtype=pl.Float64),
        share_prev=pl.lit(None, dtype=pl.Float64), mate=pl.lit(None, dtype=pl.String), mate_share=pl.lit(None, dtype=pl.Float64),
    )

    cols = _OUT_COLS
    out = (
        pl.concat([players.select(cols), special.select(cols)], how="vertical_relaxed")
        # unused healthy backups (tier 1/2, see ff.models.roles) rank after everybody else; ties by projected ppg
        .sort(["tier", "value", "final_ppg"], descending=[False, True, True], nulls_last=True, maintain_order=True)
        .with_columns(
            now_pos_rank=pl.struct("value_now", "final_ppg").rank("ordinal", descending=True).over("position").cast(pl.Int32),
            overall_rank=pl.col("value").cum_count().cast(pl.Int32),
            pos_rank=pl.col("value").cum_count().over("position").cast(pl.Int32),
        )
    )
    return out, replacement, pools


_SPECIAL_COLS = ["gsis_id", "sleeper_id", "full_name", "position", "team", "age", "status", "games", "raw_ppg", "proj_ppg"]
_OUT_COLS = [
    "gsis_id", "sleeper_id", "full_name", "position", "team", "age", "status", "report_status", "games", "raw_ppg",
    "proj_ppg", "adj_ppg", "final_ppg", "adj_note", "replacement_ppg", "remaining", "absence_now", "base_miss_rate",
    "most_common_injury", "cur_injury", "last_practice", "sl_status", "sl_part", "sl_notes", "sl_news", "exp_games", "availability", "exp_ppg", "vorp", "value", "value_now",
    "weeks", "wk_ppg", "wk_play", "xp_ppg", "ctx_ppg", "ctx_car", "ctx_tgt", "ctx_because",
    "opp", "mu", "share_now", "share_prev", "mate", "mate_share", "tier",
]


def _model_constants(as_of: tuple[int, int]) -> dict:
    return {
        "slot_eligible": {k: list(v) for k, v in SLOT_ELIGIBLE.items()},
        "flex_share": FLEX_SHARE, "bench_share": BENCH_SHARE, "kd_depth": KD_DEPTH,
        "now_until": as_of[1] + NOW_WEEKS,  # "value now" counts the weeks before this one
        "matchup": {"favorable": MATCHUP_FAVORABLE, "tough": MATCHUP_TOUGH},
    }


def _status(x: dict) -> str | None:
    """Label for the site: the NFL report first, then IR, then Sleeper's Out/Doubtful if the report is still silent."""
    if x["report_status"] or x["status"] in IR_STATUSES:
        return x["report_status"] or "IR"
    return x["sl_status"] if x["sl_status"] in ("Out", "Doubtful") and x["last_practice"] != "Full" else None


def export_site_data(
    players: pl.DataFrame, pools: dict[str, list[float]], league: League, as_of: tuple[int, int],
    directory=SITE_JSON.parent,
) -> None:
    """Static data for the website, keyed by Sleeper player id.

    Writes ``player_values.json`` (tooling) and ``player_values.js`` (sets ``window.FF_DATA``, so the page also
    works when opened from disk). Replacement levels are NOT stored: the browser recomputes them from ``pools``
    for the connected league (its size and lineup), and re-derives value after the user's own adjustments.
    """
    r = lambda v, d=2: None if v is None else round(v, d)  # noqa: E731
    rows = players.filter(pl.col("sleeper_id").is_not_null())
    payload = {
        "as_of": {"season": as_of[0], "week": as_of[1]},
        "default_league": {"teams": league.teams, "slots": list(league.slots), "bench": league.bench, "ir": league.ir},
        "model": _model_constants(as_of),
        "pools": pools,
        "players": {
            str(x["sleeper_id"]): {
                "name": x["full_name"], "pos": x["position"], "team": x["team"], "age": x["age"],
                "ppg": r(x["final_ppg"] if "final_ppg" in x else x["proj_ppg"]),
                "avail": r(x["availability"]), "exp_games": r(x["exp_games"], 1), "remaining": x["remaining"],
                "value": r(x["value"], 1), "now": r(x["value_now"], 1),
                # [week, ppg, P(plays)] for every game left: the browser recomputes both values from it
                "wk": [[w, r(q + x["adj_ppg"]), r(g)] for w, q, g in zip(x["weeks"] or [], x["wk_ppg"] or [], x["wk_play"] or [])],
                **({"ctx": {"d": r(x["ctx_ppg"], 1), "car": r(x["ctx_car"], 1), "tgt": r(x["ctx_tgt"], 1), "who": x["ctx_because"]}}
                   if abs(x["ctx_ppg"]) >= 0.5 else {}),  # teammates' absences (or returns) moved his projection
                **({"xp": r(x["xp_ppg"], 1)} if abs(x["xp_ppg"]) >= 0.5 else {}),  # ...and the expert consensus did this much
                "status": _status(x),
                # Whether he practiced in the MOST RECENT practice report (Full/Limited/Did Not Participate) -
                # for every player, hurt or not. Deliberately NOT a return-date guess (that number was pulled:
                # on a thin per-injury sample, especially for an IR stint with no weekly report history, the
                # model's "games remaining" estimate could be badly off). This is just the latest verified
                # fact the public report gives, nothing extrapolated from it.
                "practice": x["last_practice"],
                **({"t": x["tier"]} if x["tier"] else {}),  # 1 = few snaps this season, 2 = none (healthy): ranked last
                "g": x["games"],  # games counted in his projection (the site flags tiny samples)
                # Sleeper's own injury detail ("Knee - ACL" / "Surgery" / when the news last changed), only for players
                # Sleeper currently lists as injured; absent otherwise.
                **({"sl": {"part": x["sl_part"], "note": x["sl_notes"], "ts": x["sl_news"]}} if x["sl_status"] else {}),
                "opp": x["opp"], "mu": x["mu"], "share": r(x["share_now"], 3), "share_prev": r(x["share_prev"], 3),
                "mate": x["mate"], "mate_share": r(x["mate_share"], 3),
            }
            for x in rows.iter_rows(named=True)
        },
    }
    text = json.dumps(payload, separators=(",", ":"))
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "player_values.json").write_text(text, encoding="utf-8")
    (directory / "player_values.js").write_text(f"window.FF_DATA = {text};\n", encoding="utf-8")


# --------------------------------------------------------------------------- backtest
def evaluate_projection(league: League, seasons=(2022, 2023, 2024, 2025), weeks=(4, 8, 12)) -> pl.DataFrame:
    """Does the PPG projection beat simple baselines at predicting rest-of-season PPG?

    For each (season, week): project as of that week, then compare with the actual mean PPG over the
    remaining regular-season games (players with >= 4 such games). Baselines: last season's PPG and
    season-to-date PPG. Only the projection is evaluated here (availability uses full-season risk tables).
    """
    rw = load_raw("rosters_weekly")
    tables = build_all(2025)
    log, directory = tables["log"], tables["directory"]
    played = log.filter((pl.col("offense_pct") >= 0.2) & pl.col("ppr").is_not_null())
    rows = []
    for season in seasons:
        for week in weeks:
            as_of = (season, week)
            active = current_roster(rw, as_of)
            proj, _ = project_ppg(log, directory, active, league, as_of)
            actual = (
                played.filter((pl.col("season") == season) & (pl.col("week") >= week) & (pl.col("week") <= 17))
                .group_by("gsis_id").agg(pl.len().alias("n_ros"), pl.col("ppr").mean().alias("actual"))
                .filter(pl.col("n_ros") >= 4)
            )
            last = (
                played.filter(pl.col("season") == season - 1).group_by("gsis_id")
                .agg(pl.len().alias("n_last"), pl.col("ppr").mean().alias("last_season"))
                .filter(pl.col("n_last") >= 6)
            )
            std = (
                played.filter((pl.col("season") == season) & (pl.col("week") < week)).group_by("gsis_id")
                .agg(pl.len().alias("n_std"), pl.col("ppr").mean().alias("to_date")).filter(pl.col("n_std") >= 3)
            )
            j = (
                proj.select("gsis_id", "position", "proj_ppg").join(actual, on="gsis_id").join(last, on="gsis_id")
                .join(std, on="gsis_id").with_columns(season=season, week=week)
            )
            rows.append(j)
    d = pl.concat(rows)
    out = []
    for name, col in [("projection (this model)", "proj_ppg"), ("last season PPG", "last_season"), ("season-to-date PPG", "to_date")]:
        out.append(
            d.select(
                pl.lit(name).alias("method"),
                pl.corr(col, "actual").alias("corr"),
                (pl.col(col) - pl.col("actual")).abs().mean().alias("mae"),
                pl.len().alias("n"),
            )
        )
    return pl.concat(out)


def evaluate_play_rates(seasons=range(2018, 2026), weeks=range(4, 13)) -> pl.DataFrame:
    """Reproduces ``ff.models.roles.PLAY_RATE``: per position and tier, the share of the remaining games a healthy
    player played (>= 20% of the snaps), relative to a regular (tier 0, healthy, never hurt) player's share."""
    rw, inj, sch = load_raw("rosters_weekly"), load_raw("injuries"), load_raw("schedules")
    log = build_all(2025)["log"]
    played = log.filter(pl.col("offense_pct") >= 0.2).select("gsis_id", "season", "week")
    rows = []
    for season in seasons:
        for week in weeks:
            as_of = (season, week)
            rep = inj.filter((pl.col("season") == season) & (pl.col("week") == week)).select("gsis_id", "report_status").unique("gsis_id")
            a = (
                current_roster(rw, as_of).join(rep, on="gsis_id", how="left")
                .with_columns(sl_status=pl.lit(None, dtype=pl.String), absence_now=pl.lit(0.0))
            )
            a = add_roles(a, log, as_of, hurt_ids(inj, rw, as_of))
            fut = (
                played.filter((pl.col("season") == season) & (pl.col("week") >= week) & (pl.col("week") <= 17))
                .group_by("gsis_id").agg(np=pl.len())
            )
            j = (
                a.join(fut, on="gsis_id", how="left").join(remaining_games(sch, as_of), on="team", how="left")
                .with_columns(pl.col("np").fill_null(0))
                .filter(pl.col("remaining") > 1)
                .with_columns(rate=(pl.col("np") / (pl.col("remaining") - 1)).clip(upper_bound=1.0))
            )
            rows.append(j.select("position", "tier", "rate", "report_status", "status", "was_hurt", "cur_share"))
    d = pl.concat(rows).filter(~pl.col("status").is_in(["RES", "PUP"]) & pl.col("report_status").is_null() & ~pl.col("was_hurt"))
    out = d.group_by("position", "tier").agg(n=pl.len(), rate=pl.col("rate").mean())
    reg = out.filter(pl.col("tier") == 0).select("position", reg_rate="rate")
    return out.join(reg, on="position").with_columns(relative=pl.col("rate") / pl.col("reg_rate")).sort("position", "tier")


# --------------------------------------------------------------------------- CLI
def main(argv: list[str] | None = None) -> None:
    import nflreadpy as nfl

    from ff.features.injuries import build_all
    from ff.models.weeklog import export_weekly_log

    p = argparse.ArgumentParser(description="Build player values (rest-of-season points over replacement).")
    p.add_argument("--teams", type=int, default=12, help="teams in the default league (the site recomputes for yours)")
    p.add_argument("--season", type=int, default=None)
    p.add_argument("--week", type=int, default=None)
    p.add_argument("--evaluate", action="store_true", help="backtest the PPG projection and exit")
    a = p.parse_args(argv)
    league = League(teams=a.teams)

    if a.evaluate:
        print(evaluate_projection(league))
        return

    as_of = (a.season or nfl.get_current_season(), a.week or nfl.get_current_week())
    from ff.config import RAW_DIR
    from ff.ingest.sleeper import refresh_injuries

    sleeper = refresh_injuries(RAW_DIR / "sleeper_injuries.parquet", history_path=HISTORY_DIR / "sleeper_injuries.csv")
    players, replacement, pools = build_player_values(league, as_of, sleeper=sleeper)
    if sleeper is not None:  # Sleeper vs the official NFL report for this week (which source leads / contradicts)
        from ff.ingest.sleeper_history import crosscheck
        rwk = load_raw("rosters_weekly")
        ids = rwk.select("gsis_id", "sleeper_id").unique("gsis_id")
        nfl_wk = load_raw("injuries").filter((pl.col("season") == as_of[0]) & (pl.col("week") == as_of[1]) & (pl.col("game_type") == "REG"))
        crosscheck(sleeper, nfl_wk, ids).write_csv(PROCESSED_DIR / "injury_crosscheck.csv")
    PROCESSED_DIR.mkdir(parents=True, exist_ok=True)
    players.drop("weeks", "wk_ppg", "wk_play").with_columns(pl.col("ctx_because").list.join("; ")).write_csv(PROCESSED_DIR / "player_values.csv")
    export_site_data(players, pools, league, as_of)

    active = current_roster(load_raw("rosters_weekly"), as_of)
    tables = build_all(as_of[0])
    proj_by_sid = {
        r["sleeper_id"]: {w: q + r["adj_ppg"] for w, q in zip(r["weeks"] or [], r["wk_ppg"] or [])}
        for r in players.iter_rows(named=True) if r["sleeper_id"]
    }
    export_weekly_log(
        active, tables["log"], load_raw("schedules"), load_raw("player_stats", seasons=[as_of[0]]), as_of,
        proj_by_sid, SITE_JSON.parent, injuries=load_raw("injuries"),
    )

    from ff.models.season_usage import USAGE_POSITIONS, build_usage_table, export_usage

    usage_roster = current_roster(load_raw("rosters_weekly"), as_of, positions=USAGE_POSITIONS)
    usage_table = build_usage_table(
        usage_roster, as_of, load_raw("player_stats", seasons=[as_of[0]]), load_raw("snap_counts", seasons=[as_of[0]]),
        load_raw("players"), load_raw("ngs_receiving", seasons=[as_of[0]]), load_raw("pbp", seasons=[as_of[0]]),
        load_raw("ftn_charting", seasons=[as_of[0]]),
    )
    export_usage(usage_table, SITE_JSON.parent)

    from ff.models.stats_charts import build_stats, export_stats

    export_stats(build_stats(load_raw("pbp", seasons=[as_of[0]]), load_raw("players"), as_of,
                             opportunity=load_raw("ff_opportunity"), ngs=load_raw("ngs_receiving")), SITE_JSON.parent)
    from ff.features.defense import build_game_metrics, matchup_ratings
    from ff.models.ros import build_ros, export_ros

    ros_stats = load_raw("player_stats", seasons=[as_of[0] - 1, as_of[0]])
    export_ros(build_ros(load_raw("schedules"), matchup_ratings(build_game_metrics(ros_stats, "ppr"), as_of), as_of), SITE_JSON.parent)
    try:  # team logos for the Stats charts tab, served from our own site (cosmetic: never fail the build over them)
        import nflreadpy

        from ff.models.stats_charts import export_logos
        teams = nflreadpy.load_teams()
        export_logos(dict(zip(teams["team_abbr"], teams["team_logo_espn"])), SITE_JSON.parent.parent / "img" / "logos")
    except Exception as e:  # noqa: BLE001
        print(f"logos skipped: {e}")

    print(f"As of {as_of[0]} week {as_of[1]} | default league: {league.teams} teams, slots {list(league.slots)}")
    print("replacement PPG: " + ", ".join(f"{k} {v:.1f}" for k, v in replacement.items()))
    print(players.select("overall_rank", "full_name", "position", "team", "proj_ppg", "exp_games", "value", "opp", "mu").head(12))


if __name__ == "__main__":
    main()

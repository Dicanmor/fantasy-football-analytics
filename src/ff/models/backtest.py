"""Backtest of the whole value model (not only PPG), without look-ahead and without leaving anybody out.

For each (season, week) the model is rebuilt with what was known before that week's games, and its expected points
(P(plays) x PPG, summed over weeks) are compared with the points each player really scored, zeros included when he did
not play. Two horizons: the next 3 weeks ("now") and the rest of the season through week 17 ("ros"). Two groups:

  all      every rostered QB/RB/WR/TE who was, or was expected to be, worth at least 4 points a week
  events   among them, the healthy teammates of a player with a real role who has just been listed Out / put on IR

    python -m ff.models.backtest                     # seasons 2020-2025 (expert rankings start in 2020)
    python -m ff.models.backtest --seasons 2026

Variants: ``own`` = his own numbers only, ``context`` = plus teammates' absences, ``full`` = plus expert rankings.
"""
from __future__ import annotations

import argparse
import multiprocessing as mp
import random

import polars as pl

from ff.data import load_raw
from ff.features.injuries import build_all
from ff.league import League
from ff.models.context import WHO as _WHO, WORK, opportunity_games
from ff.models.value import LAST_WEEK, NOW_WEEKS, build_player_values

AS_OF_WEEKS = (3, 5, 7, 9, 11, 13, 15)
WHO = {**_WHO, "pas": ("QB",)}
REAL_ROLE = {"car": 0.30, "tgt": 0.15, "pas": 0.50}  # share of the team's work that makes an absence an "event"
TOP = {"QB": 12, "RB": 24, "WR": 24, "TE": 12}
KEYS = ["gsis_id", "season", "week"]
VARIANTS = {"own": {"context": False, "experts": False}, "context": {"experts": False}, "full": {}}


def fresh_absences(games: pl.DataFrame, injuries: pl.DataFrame, rosters: pl.DataFrame, as_of: tuple[int, int]) -> dict[tuple[str, str], str]:
    """{(team, work): player} for players with a real role who are out this week and played one of the last 3 weeks."""
    season, week = as_of
    here = (pl.col("season") == season) & (pl.col("week") == week) & (pl.col("game_type") == "REG")
    out = set(injuries.filter(here & (pl.col("report_status") == "Out"))["gsis_id"]) | set(
        rosters.filter(here & pl.col("status").is_in(["RES", "PUP"]))["gsis_id"])
    recent = games.filter((pl.col("season") == season) & pl.col("week").is_between(week - 3, week - 1) & pl.col("played"))
    found = {}
    for r in recent.group_by("gsis_id", "team").agg(*[pl.col(w).mean() for w in WORK]).sort("gsis_id").iter_rows(named=True):
        for w in WORK:
            if r["gsis_id"] in out and r[w] >= REAL_ROLE[w]:
                found[(r["team"], w)] = r["gsis_id"]
    return found


def one_week(as_of: tuple[int, int], variants: dict[str, dict] | None = None) -> pl.DataFrame:
    """Expected and real points per player for one (season, week); one ``<variant>_now`` / ``_ros`` pair per variant."""
    season, week = as_of
    variants = variants or VARIANTS
    tables = build_all(season, as_of)
    d = None
    for name, kw in variants.items():
        p, _, _ = build_player_values(League(), as_of, tables, **kw)
        p = p.filter(pl.col("position").is_in(list(TOP)))
        exp = [(sum(a * b for w, a, b in zip(r["weeks"] or [], r["wk_ppg"] or [], r["wk_play"] or []) if w < week + NOW_WEEKS),
                sum(a * b for a, b in zip(r["wk_ppg"] or [], r["wk_play"] or []))) for r in p.select("weeks", "wk_ppg", "wk_play").iter_rows(named=True)]
        part = p.select("gsis_id", "full_name", "position", "team").with_columns(
            pl.Series(f"{name}_now", [x[0] for x in exp], dtype=pl.Float64), pl.Series(f"{name}_ros", [x[1] for x in exp], dtype=pl.Float64))
        d = part if d is None else d.join(part.drop("full_name", "position", "team"), on="gsis_id")
    pts = load_raw("player_stats", seasons=[season]).filter(
        (pl.col("season_type") == "REG") & pl.col("week").is_between(week, LAST_WEEK))
    real = pts.group_by(gsis_id="player_id").agg(
        real_now=pl.col("fantasy_points_ppr").filter(pl.col("week") < week + NOW_WEEKS).sum(), real_ros=pl.col("fantasy_points_ppr").sum())
    games = load_raw("schedules").filter((pl.col("season") == season) & (pl.col("game_type") == "REG") & (pl.col("week") <= LAST_WEEK))
    pending = games.filter(pl.col("home_score").is_null())["week"].min()  # a season in progress: only weeks fully played
    last = LAST_WEEK if pending is None else int(pending) - 1
    if last < min(week + NOW_WEEKS - 1, LAST_WEEK):
        return pl.DataFrame()
    inj, rw = load_raw("injuries", seasons=[season]), load_raw("rosters_weekly", seasons=[season])
    past = tables["log"].filter(pl.col("season") == season)
    games = opportunity_games(load_raw("ff_opportunity", seasons=[season]), rw.filter(pl.col("week") < week), past, inj)
    events = fresh_absences(games, inj, rw, as_of)
    missing = set(events.values())
    tag = [next((f"{season}-{week}-{t}-{w}" for w in WORK if (t, w) in events and pos in WHO[w] and g not in missing), None)
           for g, pos, t in d.select("gsis_id", "position", "team").iter_rows()]
    return d.join(real, on="gsis_id", how="left").with_columns(
        pl.col("real_now", "real_ros").fill_null(0.0), event=pl.Series(tag, dtype=pl.String), season=pl.lit(season), week=pl.lit(week),
        n_now=pl.lit(min(NOW_WEEKS, LAST_WEEK - week + 1)), n_ros=pl.lit(LAST_WEEK - week + 1), full=pl.lit(last >= LAST_WEEK))


def summarize(d: pl.DataFrame, names: list[str], reference: str, boots: int = 1000) -> pl.DataFrame:
    """Errors per team week, hits among the real top 12/24, and the 95% interval of the improvement over
    ``reference`` (bootstrap over events, or over team-weeks for the whole group)."""
    rng, rows = random.Random(1), []
    for horizon in ("now", "ros"):
        n = pl.col(f"n_{horizon}")
        e = d.filter(pl.col("full")) if horizon == "ros" else d
        rel = pl.max_horizontal(*[pl.col(f"{x}_{horizon}") for x in [*names, "real"]]) / n >= 4
        for group, g in (("all", e.filter(rel)), ("events", e.filter(rel & pl.col("event").is_not_null()))):
            if not g.height:
                continue
            g = g.with_columns(block=pl.coalesce("event", pl.format("{}-{}-{}", "season", "week", "team")) if group == "events"
                               else pl.format("{}-{}-{}", "season", "week", "team"))
            for x in names:
                err = (pl.col(f"{x}_{horizon}") - pl.col(f"real_{horizon}")) / n
                ref = (pl.col(f"{reference}_{horizon}") - pl.col(f"real_{horizon}")) / n
                b = g.group_by("block").agg(a=err.abs().sum(), r=ref.abs().sum(), c=pl.len()).sort("block").select("a", "r", "c").rows()
                diffs = []
                for _ in range(boots if x != reference else 0):
                    s = [b[rng.randrange(len(b))] for _ in b]
                    diffs.append(sum(v[0] - v[1] for v in s) / sum(v[2] for v in s))
                diffs.sort()
                lo, hi = (diffs[int(.025 * boots)], diffs[int(.975 * boots)]) if diffs else (None, None)
                k = pl.col("position").replace_strict(TOP, return_dtype=pl.Int32)
                over = ["season", "week", "position"]
                top = e.with_columns(
                    a=pl.col(f"{x}_{horizon}").rank("ordinal", descending=True).over(over) <= k,
                    r=pl.col(f"real_{horizon}").rank("ordinal", descending=True).over(over) <= k)
                if group == "events":
                    top = top.filter(pl.col("event").is_not_null())
                rows.append({
                    "horizon": horizon, "group": group, "model": x, "n": g.height, "mae": g.select(err.abs().mean()).item(),
                    "rmse": g.select((err**2).mean().sqrt()).item(), "bias": g.select(err.mean()).item(),
                    "rank_corr": g.select(pl.corr(f"{x}_{horizon}", f"real_{horizon}", method="spearman")).item(),
                    "top_found": top.select((pl.col("a") & pl.col("r")).sum() / pl.col("r").sum()).item(),
                    "mae_change_low": lo, "mae_change_high": hi,
                })
    return pl.DataFrame(rows, infer_schema_length=None)


def run(seasons, weeks=AS_OF_WEEKS, fn=one_week) -> pl.DataFrame:
    jobs = [(s, w) for s in seasons for w in weeks]
    with mp.get_context("spawn").Pool(mp.cpu_count()) as pool:  # polars deadlocks with fork
        parts = pool.map(fn, jobs, chunksize=1)
    return pl.concat([p for p in parts if p.height])


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Backtest the player values (expected points vs real points).")
    p.add_argument("--seasons", type=int, nargs="+", default=list(range(2020, 2026)))
    a = p.parse_args(argv)
    pl.Config.set_tbl_cols(20), pl.Config.set_tbl_width_chars(200), pl.Config.set_float_precision(3)
    print(summarize(run(a.seasons), list(VARIANTS), "own"))


if __name__ == "__main__":
    main()

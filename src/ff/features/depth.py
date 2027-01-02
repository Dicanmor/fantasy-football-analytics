"""Place of each player on his team's depth chart, as known before a week's games.

nflverse changed the source in 2025: until 2024 there is one chart per week (``depth_team`` 1-3), since 2025 dated
snapshots of ESPN's chart (``pos_rank``). Both end up as gsis_id -> rank at QB / RB / WR / TE (1 = first)."""
from __future__ import annotations

import polars as pl

from ff.data import load_raw

POS = ["QB", "RB", "WR", "TE"]


def depth_ranks(as_of: tuple[int, int], schedules: pl.DataFrame, charts: pl.DataFrame | None = None) -> dict[str, int]:
    """{gsis_id: rank}. Empty if there is no chart (the model then falls back to who has been playing)."""
    season, week = as_of
    if charts is None:
        try:
            charts = load_raw("depth_charts", seasons=[season])
        except FileNotFoundError:
            return {}
    if "dt" in charts.columns and charts["dt"].null_count() < charts.height:
        days = schedules.filter((pl.col("season") == season) & (pl.col("week") == week) & (pl.col("game_type") == "REG"))["gameday"]
        if not len(days):
            return {}
        day = days.mode().sort()[0]  # the day most teams play: only snapshots from before it
        c = charts.filter((pl.col("dt").cast(pl.String).str.slice(0, 10) < day) & pl.col("pos_abb").is_in(POS) & pl.col("gsis_id").is_not_null())
        c = c.filter(pl.col("dt") == pl.col("dt").max().over("team")).select("gsis_id", rank=pl.col("pos_rank").cast(pl.Int32))
    else:
        c = charts.filter((pl.col("week") == week) & (pl.col("game_type") == "REG") & (pl.col("formation") == "Offense")
                          & pl.col("position").is_in(POS) & pl.col("gsis_id").is_not_null())
        c = c.select("gsis_id", rank=pl.col("depth_team").cast(pl.Int32, strict=False))
    return dict(c.drop_nulls().group_by("gsis_id").agg(pl.col("rank").min()).iter_rows())

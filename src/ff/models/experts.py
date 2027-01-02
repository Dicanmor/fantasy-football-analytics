"""Expert consensus rankings (ECR, FantasyPros) as a second opinion on the projection.

Only the ORDER experts give is used: a curve per position turns a rank into expected points per week, and the model moves
part of the way there. Two rankings: this week's (for the next game) and rest of season (for the later ones). The ranks
themselves are never exported to the site. History: the weekly scrape kept by DynastyProcess (github.com/dynastyprocess/data),
read through nflreadpy. If the file is missing or stale the model simply runs without experts.
"""
from __future__ import annotations

import datetime as dt
import math

import polars as pl

from ff.config import RAW_DIR

PAGES = {
    "week": {"QB": "/nfl/rankings/qb.php", "RB": "/nfl/rankings/ppr-rb.php", "WR": "/nfl/rankings/ppr-wr.php", "TE": "/nfl/rankings/ppr-te.php"},
    "ros": {"QB": "/nfl/rankings/ros-qb.php", "RB": "/nfl/rankings/ros-ppr-rb.php", "WR": "/nfl/rankings/ros-ppr-wr.php", "TE": "/nfl/rankings/ros-ppr-te.php"},
}
# Oldest scrape (days before his game) that still talks about his next game / about the rest of the season. They come out
# on Fridays: from Monday to Thursday the last weekly page is about the PREVIOUS game, so only the other one counts.
MAX_AGE_DAYS = {"week": 5, "ros": 10}
# Share of the way from the model to the experts. Honest reading of 2020-2025: for everybody the error keeps falling until
# 0.8-0.9 (the experts alone are almost as good), but for the teammates of a player who just got hurt, and in the middle
# of the week when the ranking is days old, 0.6-0.7 is best. 0.7 is within 2% of the best everywhere.
WEIGHT = 0.7
# Real PPR points per team week (zeros included) of players ranked around each of KNOTS, as-of weeks of 2020-2024;
# in between, linear in log(rank). Reproduce with experiments/experts_fit.py.
KNOTS = (2, 4.5, 9, 18, 30, 48, 75, 110)
CURVES = {
    "week": {
        "QB": (22.6, 21.4, 17.7, 14.5, 6.4, 0.7, 0.0, 0.0), "RB": (18.2, 17.3, 14.5, 12.5, 9.1, 5.7, 1.9, 0.8),
        "WR": (20.9, 17.2, 15.3, 13.4, 11.4, 8.5, 5.2, 1.9), "TE": (16.5, 12.2, 10.1, 7.6, 4.5, 2.4, 0.9, 0.3),
    },
    "ros": {
        "QB": (20.2, 18.2, 16.5, 12.7, 7.5, 2.5, 1.1, 0.0), "RB": (16.5, 14.7, 13.0, 11.4, 9.5, 6.2, 2.8, 1.3),
        "WR": (18.2, 16.3, 14.9, 12.1, 11.0, 8.3, 5.6, 2.3), "TE": (12.9, 10.5, 9.1, 7.2, 4.9, 2.8, 1.3, 0.9),
    },
}
UNRANKED = {"week": 0.4, "ros": 0.8}  # what players missing from a published page really scored per team week
HEALTHY, MAX_PLAY = 0.9, 0.95  # how often a healthy regular plays; the experts never lift P(plays) above the second
STARTER_POINTS = 8.0  # experts expecting this much = he has a real role, whatever his snaps so far say


def _ids() -> pl.DataFrame:
    return (
        pl.read_parquet(RAW_DIR / "ff_playerids.parquet")
        .select(id=pl.col("fantasypros_id").cast(pl.Float64, strict=False).cast(pl.Int64), gsis_id="gsis_id")
        .drop_nulls().unique("id", keep="first", maintain_order=True)
    )


def load_rankings() -> tuple[pl.DataFrame, set[str]] | None:
    """(ranks with our ids: gsis_id, kind, position, ecr, day; ids the source can identify). None if not downloaded."""
    path = RAW_DIR / "ff_rankings.parquet"
    if not path.exists() or not (RAW_DIR / "ff_playerids.parquet").exists():
        return None
    ids = _ids()
    page = pl.DataFrame([(u, k, pos) for k, pages in PAGES.items() for pos, u in pages.items()], orient="row", schema=["fp_page", "kind", "position"])
    ranks = (
        pl.scan_parquet(path).filter(pl.col("fp_page").is_in(page["fp_page"].to_list())).join(page.lazy(), on="fp_page")
        .select("kind", "position", "ecr", id=pl.col("id").cast(pl.Int64, strict=False),
                day=pl.col("scrape_date").cast(pl.String).str.slice(0, 10).str.to_date())
        .join(ids.lazy(), on="id").select("gsis_id", "kind", "position", "ecr", "day").drop_nulls().collect()
    )
    return ranks, set(ids["gsis_id"])


def ranks_before(
    rankings: tuple[pl.DataFrame, set[str]] | None, schedules: pl.DataFrame, players: pl.DataFrame, as_of: tuple[int, int],
    lag: int = 0,
) -> dict[str, dict[str, float]]:
    """{kind: {gsis_id: rank}} from the last scrape BEFORE the day his team plays (so a Thursday team never uses Friday's).

    ``players`` needs gsis_id, position, team. A player the source can identify but left out of a page that was published
    gets rank infinity: nobody expects anything from him. ``lag`` hides the last days before the game (to backtest what
    the model knows in the middle of the week)."""
    wk = schedules.filter((pl.col("season") == as_of[0]) & (pl.col("week") == as_of[1]) & (pl.col("game_type") == "REG"))
    if rankings is None or not wk.height:
        return {}
    ranks, known = rankings
    day = lambda d: dt.date.fromisoformat(str(d)[:10])  # noqa: E731
    days = {t: day(d) for h, a, d in wk.select("home_team", "away_team", "gameday").iter_rows() for t in (h, a)}
    main = day(wk["gameday"].cast(pl.String).mode().sort()[0])
    who = players.select("gsis_id", "position", limit=pl.col("team").replace_strict(days, default=main, return_dtype=pl.Date))
    pages = (  # the last scrape of each page in time for each limit
        who.select("limit").unique().join(ranks.select("kind", "position", "day").unique(), how="cross")
        .with_columns(age=(pl.col("limit") - pl.col("day")).dt.total_days())
        .filter((pl.col("age") > lag) & (pl.col("age") <= pl.col("kind").replace_strict(MAX_AGE_DAYS, return_dtype=pl.Int64)))
        .group_by("limit", "kind", "position").agg(pl.col("day").max())
    )
    got = who.join(pages, on=["limit", "position"]).join(
        ranks.unique(["gsis_id", "kind", "position", "day"]), on=["gsis_id", "kind", "position", "day"], how="left")
    out: dict[str, dict[str, float]] = {}
    for g, kind, rank in got.select("gsis_id", "kind", "ecr").iter_rows():
        if rank is not None or g in known:
            out.setdefault(kind, {})[g] = math.inf if rank is None else rank
    return out


def rank_points(kind: str, position: str, rank: float) -> float:
    """Expected points per team week of a player with this positional rank (infinity = not ranked)."""
    if math.isinf(rank):
        return UNRANKED[kind]
    y, x = CURVES[kind][position], math.log(rank)
    k = [math.log(v) for v in KNOTS]
    i = min(max(sum(x >= v for v in k) - 1, 0), len(k) - 2)
    return y[i] + (y[i + 1] - y[i]) * (min(max(x, k[0]), k[-1]) - k[i]) / (k[i + 1] - k[i])


def expert_points(ranks: dict[str, dict[str, float]], positions: dict[str, str]) -> dict[str, dict[str, float]]:
    """{gsis_id: {"week": points, "ros": points}} for the players with a rank (see ``ranks_before``)."""
    out: dict[str, dict[str, float]] = {}
    for kind, by in ranks.items():
        for g, r in by.items():
            if positions.get(g) in CURVES[kind]:
                out.setdefault(g, {})[kind] = rank_points(kind, positions[g], r)
    return out


def blend(
    ppg: list[float], play: list[float], this_week: bool, points: dict[str, float], weight: float = WEIGHT,
) -> tuple[list[float], list[float]]:
    """Weekly PPG and P(plays) after moving their product ``weight`` of the way to the experts' points per team week.

    The rest-of-season ranking shifts all the other weeks alike (this one too if there is no ranking for it yet). ``this_week`` = the first entry is the as-of week (not a
    bye). The experts see one number, so a gap can be about how well he plays or about how soon he is back: PPG never
    rises past what would justify the rank for a player who is there ``HEALTHY`` of the time, and the rest of the gap
    raises P(plays) instead. (An injured star ranked high is expected back early, not expected to score 25 a game.)
    """
    ppg, play = list(ppg), list(play)

    def move(weeks: list[int], target: float) -> None:
        mean = lambda v: sum(v[i] for i in weeks) / len(weeks)  # noqa: E731
        chance, before = mean(play), sum(play[i] * ppg[i] for i in weeks) / len(weeks)
        if chance <= 0.05:  # out for good as far as we know: not the experts' call
            return
        gap = weight * (target - before)
        for i in weeks:
            ppg[i] = max(0.0, min(ppg[i] + gap / max(chance, 0.5), max(ppg[i], target / HEALTHY)))
        left = before + gap - sum(play[i] * ppg[i] for i in weeks) / len(weeks)
        if gap > 0 and left > 0 and mean(ppg) > 0:
            for i in weeks:
                if play[i] > 0.05:
                    play[i] = min(max(play[i], MAX_PLAY), play[i] + left / mean(ppg))

    own_page = this_week and "week" in points
    if own_page:
        move([0], points["week"])
    later = list(range(1 if own_page else 0, len(ppg)))
    if "ros" in points and later:
        move(later, points["ros"])
    return ppg, play

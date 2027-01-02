"""Curves and weight of ff.models.experts: curves from as-of weeks of 2020-2024, weight also checked on 2025.

Prints the real points per team week by rank bin (CURVES) and of unranked players, then the error for several weights.
Needs ff_rankings and ff_playerids in data/raw.   Run: python experiments/experts_fit.py   (about a minute)"""
import polars as pl

from ff.data import load_raw
from ff.features.injuries import build_all
from ff.league import League
from ff.models.backtest import run
from ff.models.experts import KNOTS, blend, expert_points, load_rankings, ranks_before
from ff.models.value import build_player_values

EDGES = [3, 6, 12, 24, 36, 60, 90]


def job(as_of):
    season, week = as_of
    p, _, _ = build_player_values(League(), as_of, build_all(season, as_of), experts=False)
    p = p.filter(pl.col("position").is_in(["QB", "RB", "WR", "TE"]) & (pl.col("weeks").list.len() > 0))
    ranks = ranks_before(load_rankings(), load_raw("schedules"), p, as_of)
    points = expert_points(ranks, dict(p.select("gsis_id", "position").iter_rows()))
    real = {(g, w): y for g, w, y in load_raw("player_stats", seasons=[season]).filter(pl.col("season_type") == "REG")
            .select("player_id", "week", "fantasy_points_ppr").iter_rows()}
    rows = []
    for g, pos, weeks, ppg, play in p.select("gsis_id", "position", "weeks", "wk_ppg", "wk_play").iter_rows():
        y = [real.get((g, w)) or 0.0 for w in weeks]
        first = weeks[0] == week
        mix = [blend(ppg, play, first, points.get(g, {}), x / 10) for x in range(0, 11)]
        rows.append((season, pos, first, len(weeks), ranks.get("week", {}).get(g), ranks.get("ros", {}).get(g), max(play) > 0.05,
                     y[0], sum(y), [sum(a * b for a, b in zip(*m)) for m in mix]))
    return pl.DataFrame(rows, orient="row", infer_schema_length=None, schema={
        "season": pl.Int32, "position": pl.String, "first": pl.Boolean, "n": pl.Int32, "week": pl.Float64, "ros": pl.Float64,
        "can_play": pl.Boolean, "y0": pl.Float64, "y": pl.Float64, "e": pl.List(pl.Float64)})


def main():
    d = run(range(2020, 2026), fn=job)
    fit = d.filter(pl.col("season") <= 2024)
    for kind, x, y, n in (("week", fit.filter("first"), pl.col("y0"), pl.len()), ("ros", fit, pl.col("y"), pl.col("n").sum())):
        b = sum((pl.col(kind) > e).cast(pl.Int32) for e in EDGES)
        t = x.filter(pl.col(kind).is_finite()).group_by("position", b=b).agg(pts=y.sum() / n).sort("position", "b")
        print(kind, KNOTS, {p: g["pts"].round(1).to_list() for (p,), g in t.group_by("position", maintain_order=True)})
        print("  unranked:", x.filter(pl.col(kind).is_infinite() & pl.col("can_play")).select(y.sum() / n).item())
    for name, x in (("2020-2024", fit), ("2025", d.filter(pl.col("season") == 2025))):
        x = x.filter(pl.max_horizontal(pl.col("e").list.get(0), "y") / pl.col("n") >= 4)
        err = [(pl.col("e").list.get(i) - pl.col("y")) / pl.col("n") for i in range(11)]
        print(name, "ros MAE by weight", [round(x.select(e.abs().mean()).item(), 3) for e in err],
              "RMSE", [round(x.select((e ** 2).mean().sqrt()).item(), 3) for e in err])


if __name__ == "__main__":
    main()

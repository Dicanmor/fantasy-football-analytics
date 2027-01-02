"""Fits the constants of ff.models.context on 2018-2024 (2025 and 2026 are never touched here).

For every (season, week): who was listed Out or on IR that week is known before the games, the engine predicts how the
work of the absent players is split, and we compare with what the teammates who played really got that same week.
Run: python experiments/context_fit.py   (about a minute, uses all cores)."""
import itertools
import multiprocessing as mp

import numpy as np
import polars as pl

from ff.data import load_raw
from ff.features.injuries import build_game_log
from ff.models.context import PARAMS, context_deltas, opportunity_games

WORK = ("car", "tgt")
SEASONS, WEEKS_ = range(2018, 2025), (3, 5, 7, 9, 11, 13, 15)


def load():
    rw, inj, ps = load_raw("rosters_weekly"), load_raw("injuries"), load_raw("player_stats")
    log = build_game_log(load_raw("snap_counts"), load_raw("players"), ps)
    return rw, inj, ps, log, opportunity_games(load_raw("ff_opportunity"), rw, log, inj)


def cases(rw, inj, games):
    for s, w in itertools.product(SEASONS, WEEKS_):
        act = (rw.filter((pl.col("season") == s) & (pl.col("week") == w) & (pl.col("game_type") == "REG")
                         & pl.col("status").is_in(["ACT", "INA", "RES", "PUP"]) & pl.col("position").is_in(["QB", "RB", "WR", "TE"]))
               .select("gsis_id", "position", "team", "status").unique("gsis_id").sort("gsis_id"))
        listed = inj.filter((pl.col("season") == s) & (pl.col("week") == w) & (pl.col("game_type") == "REG") & (pl.col("report_status") == "Out"))["gsis_id"].to_list()
        out = {g: [1.0] for g in act.filter(pl.col("status").is_in(["RES", "PUP"]))["gsis_id"].to_list() + listed}
        past = games.filter((pl.col("season") > s - 3) & (pl.col("season") * 100 + pl.col("week") < s * 100 + w))
        real = games.filter((pl.col("season") == s) & (pl.col("week") == w) & pl.col("played")).select("gsis_id", *[pl.col(c).alias("y_" + c) for c in WORK])
        yield (s, w), act.drop("status"), past, out, real


def base_share(past, s, w):
    from ff.models.value_common import WEEKS
    t = s * WEEKS + w
    h = past.filter(pl.col("played")).sort("gsis_id", "season", "week").with_columns(n=pl.int_range(1, pl.len() + 1).over("gsis_id", "season"))
    h = h.with_columns(w=0.5 ** ((t - pl.col("season") * WEEKS - pl.col("week")) / 17.0) * pl.when(pl.col("season") == s).then(1 + 2 * pl.col("n").clip(upper_bound=3) / 3).otherwise(1.0))
    return h.group_by("gsis_id").agg(*[((pl.col("w") * pl.col(c)).sum() / pl.col("w").sum()).alias("h_" + c) for c in WORK])


_C = None


def _init(data):
    global _C
    _C = data


def _one(args):
    i, params = args
    (s, w), act, past, out, real = _C[i]
    d = context_deltas(act, past, out, {t: [w] for t in act["team"].unique().to_list()}, (s, w), params)
    return (d.join(act.filter(pl.col("position") != "QB"), on="gsis_id").join(real, on="gsis_id").join(base_share(past, s, w), on="gsis_id")
            .with_columns(season=pl.lit(s)))


SAMPLE = None  # the same rows for every setting (those the starting constants would move)


def score(pool, params):
    global SAMPLE
    d = pl.concat(pool.map(_one, [(i, params) for i in range(len(_C))], chunksize=4)).with_row_index("row")
    if SAMPLE is None:
        SAMPLE = {c: d["d_" + c].abs() >= 0.02 for c in WORK}
    res = {}
    for c in WORK:
        e = d.filter(SAMPLE[c])
        res[c] = (e.height, float(((e["h_" + c] - e["y_" + c]) ** 2).mean() ** .5), float(((e["h_" + c] + e["d_" + c] - e["y_" + c]) ** 2).mean() ** .5))
    return res, d


if __name__ == "__main__":
    rw, inj, ps, log, games = load()
    _C = list(cases(rw, inj, games))
    ps = ps.filter((pl.col("season_type") == "REG") & pl.col("season").is_in(list(SEASONS)))
    for pos in ("RB", "WR", "TE"):
        x = ps.filter(pl.col("position") == pos)
        rec = (x["receiving_yards"].sum() / 10 + 6 * x["receiving_tds"].sum() + x["receptions"].sum()) / x["targets"].sum()
        print(pos, "pts/target", round(rec, 2), "pts/carry", round((x["rushing_yards"].sum() / 10 + 6 * x["rushing_tds"].sum()) / x["carries"].sum(), 2))
    n = ps.select("team", "season", "week").unique().height
    print("volume: RB carries", round(ps.filter(pl.col("position") == "RB")["carries"].sum() / n, 1), "targets", round(ps["targets"].sum() / n, 1))
    with mp.get_context("spawn").Pool(mp.cpu_count(), _init, (_C,)) as pool:  # polars deadlocks with fork
        best = {k: (dict(v) if isinstance(v, dict) else v) for k, v in PARAMS.items()}
        r, _ = score(pool, best)
        print("start  work: (n, rmse without context, rmse with)", r)
        for _ in range(1):
            for key, grid in (("floor", (0.01, 0.05, 0.12, 0.25)), ("power", (0.5, 1.0, 1.5)), ("kept", (0.5, 0.65, 0.8, 0.95, 1.1)), ("back", (0.0, 0.3, 0.6, 0.9))):
                runs = {v: score(pool, {**best, key: dict.fromkeys(WORK, v)})[0] for v in grid}
                best[key] = {c: min(grid, key=lambda v: runs[v][c][2]) for c in WORK}
            runs = {v: score(pool, {**best, "memory": v})[0] for v in (2.0, 4.0, 8.0, 17.0)}
            print("memory", {v: [round(r[c][2], 4) for c in WORK] for v, r in runs.items()})
            best["memory"] = min(runs, key=lambda v: runs[v]["car"][2])
            runs = {v: score(pool, {**best, "proof": v})[0] for v in (0.0001, 0.5, 1.0, 2.0, 4.0)}
            print("proof", {v: [round(r[c][2], 4) for c in WORK] for v, r in runs.items()})
            best["proof"] = min(runs, key=lambda v: runs[v]["car"][2])
            runs = {v: score(pool, {**best, "cross": v})[0] for v in (0.1, 0.2, 0.35, 0.6, 1.0)}
            best["cross"] = min(runs, key=lambda v: runs[v]["tgt"][2])
            print(best, score(pool, best)[0], flush=True)
        r, d = score(pool, best)
        for c in WORK:  # calibration: when we predict a change of x, how big is the real one?
            e = d.filter(pl.col("d_" + c).abs() >= 0.02)
            x, y = e["d_" + c].to_numpy(), (e["y_" + c] - e["h_" + c]).to_numpy()
            up, dn = x > 0, x < 0
            print(c, "slope up", round(float(x[up] @ y[up] / (x[up] @ x[up])), 2), "slope down", round(float(x[dn] @ y[dn] / (x[dn] @ x[dn])), 2) if dn.any() else None, up.sum(), dn.sum())

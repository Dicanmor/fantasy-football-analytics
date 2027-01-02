import polars as pl

from ff.features.depth import depth_ranks

SCHED = pl.DataFrame({"season": [2026] * 3, "week": [5] * 3, "game_type": ["REG"] * 3, "gameday": ["2026-10-08", "2026-10-11", "2026-10-11"]})


def test_dated_charts_use_the_last_snapshot_before_the_games():
    c = pl.DataFrame({"dt": ["2026-10-01T07:00:00Z", "2026-10-10T07:00:00Z", "2026-10-12T07:00:00Z"], "team": ["TB"] * 3,
                      "gsis_id": ["a"] * 3, "pos_abb": ["RB"] * 3, "pos_rank": [3, 2, 1]})
    assert depth_ranks((2026, 5), SCHED, c) == {"a": 2}


def test_weekly_charts_of_older_seasons():
    c = pl.DataFrame({"week": [5, 5, 6], "game_type": ["REG"] * 3, "formation": ["Offense", "Special Teams", "Offense"],
                      "position": ["RB"] * 3, "gsis_id": ["a", "a", "a"], "depth_team": ["2", "1", "1"]})
    assert depth_ranks((2024, 5), SCHED, c) == {"a": 2}

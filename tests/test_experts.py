import datetime as dt
import math

import polars as pl
import pytest

from ff.models.experts import CURVES, UNRANKED, blend, expert_points, rank_points, ranks_before


def test_curves_go_down_with_rank_and_unranked_is_near_zero():
    for kind, by in CURVES.items():
        for pos, y in by.items():
            assert list(y) == sorted(y, reverse=True)
            assert rank_points(kind, pos, 1) == y[0] and rank_points(kind, pos, 500) == pytest.approx(y[-1])
            assert y[3] < rank_points(kind, pos, 12) < y[2]
        assert rank_points(kind, "RB", math.inf) == UNRANKED[kind]


def _ranks():
    day = dt.date
    rows = [("a", "week", "RB", 5.0, day(2026, 12, 18)), ("a", "week", "RB", 40.0, day(2026, 12, 11)),
            ("t", "week", "RB", 7.0, day(2026, 12, 18)), ("t", "week", "RB", 9.0, day(2026, 12, 11)),
            ("old", "ros", "WR", 3.0, day(2026, 11, 20))]
    return pl.DataFrame(rows, orient="row", schema=["gsis_id", "kind", "position", "ecr", "day"]), {"a", "t", "dropped", "old"}


SCHED = pl.DataFrame({"season": [2026] * 3, "week": [15] * 3, "game_type": ["REG"] * 3, "home_team": ["TB", "CHI", "KC"],
                      "away_team": ["NO", "GB", "LV"], "gameday": ["2026-12-20", "2026-12-20", "2026-12-17"]})
PLAYERS = pl.DataFrame({"gsis_id": ["a", "t", "dropped", "new", "old"], "position": ["RB", "RB", "RB", "RB", "WR"],
                        "team": ["TB", "KC", "CHI", "CHI", "TB"]})


def test_only_rankings_from_before_his_game_and_not_stale():
    r = ranks_before(_ranks(), SCHED, PLAYERS, (2026, 15))
    assert r["week"]["a"] == 5.0
    assert "t" not in r["week"]           # plays on Thursday: Friday 18 already saw his game, Friday 11 was about the one before
    assert r["week"]["dropped"] == math.inf and "new" not in r["week"]  # unknown to the source = no opinion
    assert "ros" not in r                 # a month old
    assert ranks_before(None, SCHED, PLAYERS, (2026, 15)) == {}


def test_blend_moves_part_of_the_way_and_keeps_weeks_apart():
    ppg, play = blend([10.0, 10.0, 10.0], [1.0, 1.0, 1.0], True, {"week": 15.0}, weight=0.6)
    assert ppg == pytest.approx([13.0, 10.0, 10.0]) and play == [1.0, 1.0, 1.0]
    ppg, _ = blend([10.0, 10.0, 10.0], [1.0, 1.0, 1.0], True, {"week": 10.0, "ros": 5.0}, weight=0.6)
    assert ppg == pytest.approx([10.0, 7.0, 7.0])
    ppg, _ = blend([10.0, 10.0], [1.0, 1.0], True, {"ros": 5.0}, weight=0.6)  # no page for this week yet
    assert ppg == pytest.approx([7.0, 7.0])
    assert blend([10.0], [1.0], True, {})[0] == [10.0]


def test_an_injured_star_comes_back_sooner_instead_of_scoring_more():
    ppg, play = blend([17.0] * 3, [0.0, 0.4, 0.5], True, {"week": 0.4, "ros": 15.0})
    assert max(ppg) <= 17.0 + 1e-9 and play[0] == 0.0  # out this week stays out
    assert 0.4 < play[1] < 0.95 and 0.5 < play[2] <= 0.95


def test_out_for_good_is_not_revived():
    assert blend([12.0, 12.0], [0.0, 0.0], True, {"ros": 10.0}) == ([12.0, 12.0], [0.0, 0.0])


def test_expert_points_skips_positions_without_a_curve():
    assert expert_points({"week": {"k": 1.0, "r": 9.0}}, {"k": "K", "r": "RB"}) == {"r": {"week": 14.5}}

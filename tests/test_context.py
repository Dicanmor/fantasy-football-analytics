"""Teammate context: who inherits the carries / targets / starts of the players who are out."""
import polars as pl
import pytest

from ff.models.context import context_deltas, weekly_out

AS_OF = (2026, 9)
SCHEMA = {"gsis_id": pl.String, "team": pl.String, "season": pl.Int32, "week": pl.Int32,
          "car": pl.Float64, "tgt": pl.Float64, "pas": pl.Float64, "played": pl.Boolean, "hurt": pl.Boolean}


def games(shares, weeks=range(1, 9), absent=()):
    """``shares``: {player: (carry share, target share)}; ``absent``: {(player, week)} he was on the team but did not play."""
    rows = []
    for p, (c, t) in shares.items():
        for w in weeks:
            out = (p, w) in absent
            rows.append((p, "TB", 2026, w, 0.0 if out else c, 0.0 if out else t, 0.0, not out, out))
    return pl.DataFrame(rows, orient="row", schema=SCHEMA)


def active(*ids, pos="RB"):
    return pl.DataFrame({"gsis_id": list(ids), "position": [pos] * len(ids), "team": ["TB"] * len(ids)})


BACKFIELD = {"rb1": (0.60, 0.10), "rb2": (0.22, 0.10), "rb3": (0.08, 0.02)}
NEXT3 = [9, 10, 11]


def run(out, shares=BACKFIELD, absent=(), weeks=NEXT3, pos="RB"):
    d = context_deltas(active(*shares, pos=pos), games(shares, absent=absent), out, {"TB": weeks}, AS_OF)
    return {(r["gsis_id"], r["week"]): r for r in d.iter_rows(named=True)}


def test_nobody_out_changes_nothing():
    assert all(abs(r["d_ppg"]) < 1e-9 for r in run({}).values())


def test_backup_rises_when_the_starter_is_out_and_rises_more_when_rb2_is_out_too():
    one = run({"rb1": [1.0] * 3})
    both = run({"rb1": [1.0] * 3, "rb2": [1.0] * 3})
    assert one[("rb3", 9)]["d_ppg"] > 0 and one[("rb2", 9)]["d_ppg"] > 0
    assert both[("rb3", 9)]["d_ppg"] > 2 * one[("rb3", 9)]["d_ppg"]
    assert both[("rb3", 9)]["d_ppg"] > 8


def test_bump_lasts_only_while_the_starter_is_out():
    d = run({"rb1": [1.0, 0.5, 0.0]})
    assert d[("rb3", 9)]["d_ppg"] > d[("rb3", 10)]["d_ppg"] > d[("rb3", 11)]["d_ppg"] == pytest.approx(0, abs=1e-9)


def test_no_double_count_when_his_numbers_already_include_the_absence():
    gone = {("rb1", w) for w in range(1, 9)}
    d = run({"rb1": [1.0] * 3}, absent=gone)
    assert abs(d[("rb2", 9)]["d_ppg"]) < 1e-9


def test_backup_falls_when_the_starter_returns():
    gone = {("rb1", w) for w in range(5, 9)}
    assert run({}, absent=gone)[("rb2", 9)]["d_ppg"] < 0


def test_healthy_backup_who_was_never_used_is_not_an_absence():
    g = games(BACKFIELD, absent={("rb2", w) for w in range(3, 9)}).with_columns(hurt=pl.lit(False))
    d = context_deltas(active(*BACKFIELD), g, {}, {"TB": NEXT3}, AS_OF)
    assert d["d_ppg"].abs().max() < 1e-9


def test_team_shares_never_exceed_the_whole_team():
    for out in ({"rb1": [1.0] * 3}, {"rb1": [1.0] * 3, "rb2": [1.0] * 3}):
        d = run(out)
        used = sum(BACKFIELD[p][0] + d[(p, 9)]["d_car"] for p in BACKFIELD if p not in out)
        assert used <= 1.0 + 1e-9


def test_reason_names_the_missing_teammates():
    assert set(run({"rb1": [1.0] * 3, "rb2": [1.0] * 3})[("rb3", 9)]["because"]) == {"rb1", "rb2"}


def test_future_games_are_ignored():
    shares = games(BACKFIELD)
    later = games({"rb3": (0.9, 0.5)}, weeks=[9])
    a = context_deltas(active(*BACKFIELD), shares, {"rb1": [1.0]}, {"TB": [9]}, AS_OF)
    b = context_deltas(active(*BACKFIELD), pl.concat([shares, later]), {"rb1": [1.0]}, {"TB": [9]}, AS_OF)
    assert a.equals(b)


def test_weekly_out_is_a_survival_curve_from_past_episodes():
    eps = pl.DataFrame({"season": [2024] * 4, "games_missed": [1, 1, 2, 5], "ir_games": [0] * 4,
                        "starts_on_ir": [False] * 4, "injury": ["X"] * 4})
    # out 2 games so far: episodes [2, 5] -> surely out now, then half the time for three more games
    assert weekly_out(eps, 2, 2026, 5) == pytest.approx([1.0, 0.5, 0.5, 0.5, 0.0])


def test_season_ending_episodes_count_as_at_least_this_long():
    eps = pl.DataFrame({"season": [2024] * 4, "games_missed": [1, 1, 3, 3], "ir_games": [0] * 4, "starts_on_ir": [False] * 4,
                        "injury": ["X"] * 4, "carried_over": [False, True, False, True]})
    c = weekly_out(eps, 1, 2026, 4)
    assert c == pytest.approx([1.0, 0.75, 0.75, 0.375])  # one of four came back after 1 game, one of two after 3


def qbs(depth=None, out=None):
    g = pl.concat([
        pl.DataFrame([("qb1", "TB", 2026, w, 0.0, 0.0, 1.0, True, False) for w in range(1, 9)], orient="row", schema=SCHEMA),
        pl.DataFrame([(q, "TB", 2026, w, 0.0, 0.0, 0.0, False, False) for q in ("qb2", "qb3") for w in range(1, 9)], orient="row", schema=SCHEMA)])
    a = active("qb1", "qb2", "qb3", pos="QB").with_columns(proj_ppg=pl.Series([20.0, 16.0, 16.0]))
    d = context_deltas(a, g, out if out is not None else {"qb1": [1.0, 1.0, 0.0]}, {"TB": NEXT3}, AS_OF, depth=depth or {"qb1": 1, "qb2": 3, "qb3": 2})
    return {(r["gsis_id"], r["week"]): r for r in d.iter_rows(named=True)}


def test_only_one_backup_qb_inherits_the_job_and_the_depth_chart_says_who():
    d = qbs()
    assert d[("qb3", 9)]["start"] > 0.9 and d[("qb2", 9)]["start"] < 0.1 and d[("qb1", 9)]["start"] == 0
    assert d[("qb1", 11)]["start"] > 0.9 and d[("qb3", 11)]["start"] < 0.1     # the starter gets his job back
    assert 16.0 + d[("qb3", 9)]["d_ppg"] == pytest.approx(12.7)                # no starts of his own: a typical stand-in


def test_qbs_are_left_alone_when_the_starter_is_available():
    assert qbs(out={}) == {}


def test_a_newcomer_with_old_games_elsewhere_is_a_weak_competitor():
    old = pl.DataFrame([("new", "DET", 2025, w, 0.3, 0.1, 0.0, True, False) for w in range(1, 4)], orient="row", schema=SCHEMA)
    a = active("rb1", "rb3", "new")
    d = context_deltas(a, pl.concat([games({"rb1": (0.7, 0.1), "rb3": (0.2, 0.05)}), old]), {"rb1": [1.0]}, {"TB": [9]}, AS_OF)
    got = dict(d.select("gsis_id", "d_car").iter_rows())
    assert got["rb3"] > 3 * got["new"]

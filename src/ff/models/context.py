"""Teammate context: who inherits the work of the players who are out, week by week.

The base projection (``value.project_ppg``) only looks at a player's own games, so a RB3 whose RB1 and RB2 are both
hurt was still projected as a RB3. This module turns absences into a points-per-game correction:

    d_ppg[week] = sum over carries / targets / pass attempts of
                  extra share of the team's work he should get that week x team volume x points per opportunity

For each player i and each teammate j who competes for the same work, the extra work is

    usual share of j  x  (P(j is out that week) - how often j was ALREADY out in the games behind i's projection)

The second term avoids counting twice (if i's numbers already come from games without j there is nothing to add) and
makes i fall when j returns. The freed work is split among ALL the teammates still available, in proportion to
(own share + ``FLOOR``) ** ``POWER``, with every absent player handled together: with the RB1 and the RB2 out, the
RB3 inherits from both.

The constants were fitted on 2018-2024 (``experiments/context_fit.py`` reproduces them).
"""
from __future__ import annotations

from collections import defaultdict

import polars as pl

from ff.models.value_common import WEEKS

WORK = ("car", "tgt", "pas")                       # carries, targets, pass attempts (QBs: see ``_quarterbacks``)
WHO = {"car": ("RB",), "tgt": ("RB", "WR", "TE")}  # positions whose freed work is passed on
# PPR points per opportunity by position (league averages)
POINTS = {("car", "RB"): 0.62, ("tgt", "RB"): 1.53, ("tgt", "WR"): 1.73, ("tgt", "TE"): 1.75}
VOLUME = {"car": 21.6, "tgt": 32.7}   # per team game; "car" = RB carries only
PARAMS = {
    "kept": {"car": 1.0, "tgt": 1.0},              # part of the freed share that the teammates recover
    "back": {"car": 0.9, "tgt": 0.6},              # same, for what they give back when he returns
    "memory": 4.0,                                 # half-life (weeks) of the absent player's own role
    "proof": 1.0,                                  # recent games (weighted) needed to count half as a competitor
    "floor": {"car": 0.05, "tgt": 0.25},
    "power": {"car": 1.0, "tgt": 1.0},
    "cross": 0.1,                                  # weight of a teammate at ANOTHER position when targets are freed
}
QB_START = 0.95         # the first available QB starts this often
HEIR_PPG = 12.7         # what a QB scores when he starts in place of the regular one (2018-2024; regulars: 17.3)
HEIR_K = 4.0            # starts of his own needed to weigh that average 50/50
MIN_SHARE = 0.05        # a teammate with less work than this frees nothing worth moving
MIN_REASON = 0.02       # smallest inherited share worth explaining on the site


# --------------------------------------------------------------------------- inputs
def opportunity_games(
    opportunity: pl.DataFrame, rosters_weekly: pl.DataFrame, log: pl.DataFrame, injuries: pl.DataFrame,
    seasons: list[int] | None = None,
) -> pl.DataFrame:
    """One row per (player, week on a team): share of the team's RB carries / targets / pass attempts, whether he
    ``played`` and whether he was ``hurt`` (IR/PUP, or Out/Doubtful and did not play). A healthy backup who stays on
    the bench is a row with zero shares that is neither: his coach did not use him, nobody inherited anything."""
    key = [pl.col("season").cast(pl.Int32), pl.col("week").cast(pl.Int32)]
    ros = rosters_weekly.filter((pl.col("game_type") == "REG") & pl.col("position").is_in(["QB", "RB", "WR", "TE"]))
    if seasons is not None:
        ros = ros.filter(pl.col("season").is_in(seasons))
    ros = (
        ros.filter(pl.col("status").is_in(["ACT", "INA", "RES", "PUP"]) & pl.col("gsis_id").is_not_null())
        .select("gsis_id", "team", "position", *key, reserve=pl.col("status").is_in(["RES", "PUP"]))
        .unique(["gsis_id", "season", "week"])
    )
    listed = injuries.filter((pl.col("game_type") == "REG") & pl.col("report_status").is_in(["Out", "Doubtful"])).select(
        "gsis_id", *key, listed=pl.lit(True)).unique(["gsis_id", "season", "week"])
    opp = opportunity.select(
        *key, gsis_id="player_id", n_car=pl.col("rush_attempt").fill_null(0), n_tgt=pl.col("rec_attempt").fill_null(0),
        n_pas=pl.col("pass_attempt").fill_null(0),
    ).unique(["gsis_id", "season", "week"])
    on = ["gsis_id", "season", "week"]
    d = (
        ros.join(opp, on=on, how="left").join(log.select(*on, in_log=pl.lit(True)).unique(on), on=on, how="left")
        .join(listed, on=on, how="left")
        .with_columns(pl.col("n_car", "n_tgt", "n_pas").fill_null(0.0).cast(pl.Float64))
        .with_columns(played=pl.col("in_log").fill_null(False) | (pl.col("n_car") + pl.col("n_tgt") + pl.col("n_pas") > 0))
        .with_columns(hurt=~pl.col("played") & (pl.col("reserve") | pl.col("listed").fill_null(False)))
        .with_columns(n_car=pl.when(pl.col("position") == "RB").then(pl.col("n_car")).otherwise(0.0))
    )
    team = ["team", "season", "week"]
    share = lambda c: (pl.col(c) / pl.col(c).sum().over(team)).fill_nan(0.0)  # noqa: E731
    return (
        d.filter(pl.col("played").any().over(team))  # byes and weeks not played yet
        .select("gsis_id", "team", "season", "week", car=share("n_car"), tgt=share("n_tgt"), pas=share("n_pas"), played="played", hurt="hurt")
        .sort("gsis_id", "season", "week")
    )


def weekly_out(
    episodes: pl.DataFrame, k: int, before_season: int, horizon: int, on_ir: bool = False,
    injury: str | None = None, prior_episodes: float = 8.0,
) -> list[float]:
    """P(still out) for this week and each of the next ``horizon`` - 1 team games, for a player who has been out k
    straight games (this one included). The sum of the curve is his expected number of games still to miss.

    Sample: past episodes that lasted at least k games. Players on injured reserve are compared with episodes that
    involved IR, players merely listed Out with episodes that started on the report (many IR stints would otherwise
    inflate a routine "Out"). When ``injury`` (his CURRENT injury, e.g. "Hamstring") is given, the curve is blended with
    the one of that injury alone: a hamstring and a torn ACL that have each cost 3 games so far are not equally likely
    to cost 3 more. ``prior_episodes`` = matching episodes needed to weigh it 50/50, so a rare injury with 1-2 past
    cases does not swing the estimate.

    Episodes that were still going when the season ended (``carried_over``) say "at least this long", not "this long":
    they are treated as censored (Kaplan-Meier). Counting them as finished made every injury look shorter than it is,
    above all late in the season."""
    kind = (pl.col("ir_games") >= 1) if on_ir else ~pl.col("starts_on_ir")
    past = episodes.filter((pl.col("season") < before_season) & (pl.col("games_missed") >= k) & kind)
    if past.height == 0:
        return [1.0] + [0.0] * (horizon - 1)
    censored = "carried_over" in past.columns

    def curve(d: pl.DataFrame) -> list[float]:
        back = (d.filter(~pl.col("carried_over")) if censored else d)["games_missed"].value_counts()
        returned, lasted = dict(back.iter_rows()), d["games_missed"].to_list()
        s, res = 1.0, [1.0]
        for m in range(k, k + horizon - 1):  # of those out at least m games, how many came back right after m?
            at_risk = sum(x >= m for x in lasted)
            s *= 1 - returned.get(m, 0) / at_risk if at_risk else 1.0
            res.append(s)
        return res

    generic = curve(past)
    same = past.filter(pl.col("injury") == injury) if injury and injury != "Unlabeled (IR)" else past.clear()
    if same.height == 0:
        return generic
    w = same.height / (same.height + prior_episodes)
    return [w * s + (1 - w) * g for s, g in zip(curve(same), generic)]


# --------------------------------------------------------------------------- engine
def _weights(season: int, week: int, half_life: float, boost: float, ramp: int):
    """Weight of each past game: the same rule as ``value.project_ppg``, so shares and points share one history."""
    now = season * WEEKS + week

    def w(s: int, wk: int, nth_this_season: int) -> float:
        b = 1.0 if s != season else 1.0 + (boost - 1.0) * min(nth_this_season, ramp) / ramp
        return 0.5 ** ((now - (s * WEEKS + wk)) / half_life) * b

    return w


def context_deltas(
    active: pl.DataFrame,
    games: pl.DataFrame,
    out: dict[str, list[float]],
    team_weeks: dict[str, list[int]],
    as_of: tuple[int, int],
    params: dict | None = None,
    half_life: float = 17.0,
    season_boost: float = 3.0,
    ramp: int = 3,
    window_seasons: int = 3,
    depth: dict[str, int] | None = None,
) -> pl.DataFrame:
    """Correction per player and remaining team week.

    ``active``: gsis_id, position, team. ``games``: ``opportunity_games``. ``out``: {gsis_id: [P(out) for each week of
    his team's ``team_weeks``]}; players who are not in it are available. Players who worked for the team this season
    and are no longer on it count as out for good. ``depth``: {gsis_id: depth-chart rank}. Returns
    gsis_id, week, d_car, d_tgt (shares), d_ppg, ``start`` (QBs: P(he is the one who plays); null for the rest) and
    ``because`` (teammates he inherits from that week, biggest first). For QBs ``active`` needs ``proj_ppg``.
    """
    p = {**PARAMS, **(params or {})}
    depth = depth or {}
    season, week = as_of
    past = games.filter(
        (pl.col("season") * 100 + pl.col("week") < season * 100 + week) & (pl.col("season") > season - window_seasons)
    )
    weigh = _weights(season, week, half_life, season_boost, ramp)
    recall = _weights(season, week, p["memory"], season_boost, ramp)

    hist: dict[str, list[tuple]] = defaultdict(list)                 # his games PLAYED: (weight, team, season, week, shares)
    usual: dict[str, list[tuple]] = defaultdict(list)                # weeks he was AVAILABLE (0 if he was not used)
    was_hurt: set[tuple] = set()                                     # (player, team, season, week) out hurt
    team_now: dict[str, str] = {}
    nth: dict[str, int] = defaultdict(int)
    for g, tm, s, wk, car, tgt, pas, played, hurt in past.select("gsis_id", "team", "season", "week", *WORK, "played", "hurt").sort("gsis_id", "season", "week").iter_rows():
        if hurt:
            was_hurt.add((g, tm, s, wk))
        else:
            usual[g].append((recall(s, wk, ramp), (car, tgt, pas)))
        if s == season:
            team_now[g] = tm
        if played:
            if s == season:
                nth[g] += 1
            hist[g].append((weigh(s, wk, nth[g]), tm, s, wk, (car, tgt, pas)))
    share, role, proof = {}, {}, {}   # share: in the games behind his projection; role: what he leaves free when he is out
    for g, h in usual.items():
        tot = sum(x[0] for x in h)
        proof[g] = tot / (tot + p["proof"])  # one old game with another team says little about who gets the ball now
        role[g] = tuple(sum(x[0] * x[1][i] for x in h) / tot for i in range(3))
    for g, h in hist.items():
        tot = sum(x[0] for x in h)
        share[g] = tuple(sum(x[0] * x[4][i] for x in h) / tot for i in range(3))

    pos = dict(active.select("gsis_id", "position").iter_rows())
    proj = dict(active.select("gsis_id", "proj_ppg").iter_rows()) if "proj_ppg" in active.columns else {}
    roster: dict[str, list[str]] = defaultdict(list)
    for g, tm in active.select("gsis_id", "team").iter_rows():
        roster[tm].append(g)
    gone: dict[str, list[str]] = defaultdict(list)                   # worked here this season, not on the team any more
    member = {(g, tm) for tm, ids in roster.items() for g in ids}
    for g, tm in team_now.items():
        if (g, tm) not in member:
            gone[tm].append(g)
    if gone:
        last_pos = {g: _guess_position(share[g]) for ids in gone.values() for g in ids if g in share}
    zero = (0.0, 0.0, 0.0)

    rows = []
    for tm, ids in roster.items():
        weeks = team_weeks.get(tm, [])
        if not weeks:
            continue
        left = [g for g in gone.get(tm, []) if g in share]
        p_of = {**{g: pos[g] for g in ids}, **{g: last_pos[g] for g in left}}
        out_of = {**{g: out.get(g, []) for g in ids}, **{g: [1.0] * len(weeks) for g in left}}
        sh = {g: share.get(g, zero) for g in ids + left}
        rl = {g: role.get(g, zero) for g in ids + left}
        # how often each teammate was missing in the games behind i's projection
        missing: dict[tuple[str, str], float] = {}
        for i in ids:
            h = hist.get(i, [])
            tot = sum(x[0] for x in h)
            for j in ids + left:
                if j == i or max(rl[j]) < MIN_SHARE or not h:
                    continue
                m = sum(w for w, t, s, wk, _ in h if t == tm and (j, tm, s, wk) in was_hurt)
                missing[(i, j)] = m / tot

        rows += _quarterbacks([g for g in ids if pos[g] == "QB"], weeks, out_of, rl, hist, proj, depth)
        others = [g for g in ids if pos[g] != "QB"]
        for n, wk in enumerate(weeks):
            o = {g: (out_of[g][n] if n < len(out_of[g]) else 0.0) for g in ids + left}
            delta = {g: [0.0, 0.0] for g in others}
            source: dict[str, dict[str, float]] = {g: {} for g in others}
            for a, work in enumerate(WHO):
                group = [g for g in ids if p_of[g] in WHO[work]]
                kept, floor, power = p["kept"][work], p["floor"][work], p["power"][work]
                pull = {g: (rl[g][a] * proof.get(g, 0.0) + floor) ** power * (1 - o[g]) for g in group}
                for j in group + [g for g in left if p_of[g] in WHO[work]]:
                    if rl[j][a] < MIN_SHARE:
                        continue
                    near = {g: pull[g] * (1.0 if p_of[g] == p_of[j] else p["cross"]) for g in group if g != j}
                    tot = sum(near.values())
                    if tot <= 0:
                        continue
                    for i, v in near.items():
                        miss = o[j] - missing.get((i, j), 0.0)
                        d = rl[j][a] * (kept if miss > 0 else p["back"][work]) * miss * (v / tot)
                        if d:
                            delta[i][a] += d
                            source[i][j] = source[i].get(j, 0.0) + d
                # nobody below zero, and the available players never share more than the whole team
                for g in group:
                    delta[g][a] = max(delta[g][a], -sh[g][a])
                used = sum((sh[g][a] + delta[g][a]) * (1 - o[g]) for g in group)
                extra = sum(max(delta[g][a], 0.0) * (1 - o[g]) for g in group)
                if used > 1 and extra > 0:
                    f = max(0.0, 1 - (used - 1) / extra)
                    for g in group:
                        if delta[g][a] > 0:
                            delta[g][a] *= f
            for g in others:
                d = delta[g]
                pts = sum(d[a] * VOLUME[w] * POINTS.get((w, p_of[g]), 0.0) for a, w in enumerate(WHO))
                because = [j for j, v in sorted(source[g].items(), key=lambda kv: -kv[1]) if v >= MIN_REASON]
                rows.append((g, wk, d[0], d[1], pts, None, because))
    return pl.DataFrame(rows, orient="row", schema=DELTA_SCHEMA)


DELTA_SCHEMA = {
    "gsis_id": pl.String, "week": pl.Int32, "d_car": pl.Float64, "d_tgt": pl.Float64, "d_ppg": pl.Float64,
    "start": pl.Float64, "because": pl.List(pl.String),
}


def _quarterbacks(ids, weeks, out_of, role, hist, proj, depth) -> list[tuple]:
    """Only one QB plays, so the job is not shared: it goes down a line. First the regular starter who is hurt now (he
    gets the job back when he returns), then the depth chart, then whoever has been playing. Teams whose starter is
    available are left alone."""
    hurt = [g for g in ids if out_of[g] and out_of[g][0] >= 0.5 and role[g][2] >= 0.5]
    if not hurt:
        return []
    line = sorted(ids, key=lambda g: (g not in hurt, depth.get(g, 99) if g not in hurt else 0, -role[g][2]))
    rows = []
    for g in ids:  # weeks -> probability below
        starts = sum(x[0] for x in hist.get(g, []) if x[4][2] >= 0.5)
        mine = proj.get(g, 0.0)
        ppg = mine if g in hurt else (mine * starts + HEIR_PPG * HEIR_K) / (starts + HEIR_K)
        ahead = line[: line.index(g)]
        for n, wk in enumerate(weeks):
            free = 1.0
            for b in ahead:
                free *= 1 - (1 - (out_of[b][n] if n < len(out_of[b]) else 0.0)) * QB_START
            mine_ok = 1 - (out_of[g][n] if n < len(out_of[g]) else 0.0)
            because = [b for b in hurt if b != g and n < len(out_of[b]) and out_of[b][n] >= 0.1]
            rows.append((g, wk, 0.0, 0.0, ppg - mine, free * mine_ok * QB_START, because if free > 0.1 else []))
    return rows


def _guess_position(share: tuple[float, float, float]) -> str:
    """Role of a player who left the team (he is not in ``active``, so only his work tells)."""
    car, tgt, pas = share
    return "QB" if pas > max(car, tgt) else "RB" if car >= tgt else "WR"

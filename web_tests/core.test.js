// Run: node web_tests/core.test.js   (no dependencies)
const assert = require("assert");
const FF = require("../site/js/core.js");

const model = {
  slot_eligible: { QB: ["QB"], RB: ["RB"], WR: ["WR"], TE: ["TE"], K: ["K"], DEF: ["DEF"], FLEX: ["RB", "WR", "TE"], SUPER_FLEX: ["QB", "RB", "WR", "TE"] },
  flex_share: { FLEX: { RB: 0.45, WR: 0.45, TE: 0.1 }, SUPER_FLEX: { QB: 0.7, RB: 0.1, WR: 0.15, TE: 0.05 } },
  bench_share: { QB: 0.4, RB: 1.8, WR: 1.8, TE: 0.5 }, kd_depth: 0.5, matchup: { favorable: 67, tough: 33 },
};
const repl = { QB: 17, RB: 9, WR: 10, TE: 9, K: 8, DEF: 6 };
const p = (pos, ppg, avail = 1, name = "x", team = "AAA") => ({ pos, ppg, avail, value: Math.max(0, (ppg - repl[pos]) * 10), exp_games: 10, name, team });
const mk = (league) => ({ elig: model.slot_eligible, repl, league });
const NOFLEX = mk({ teams: 12, slots: ["QB", "RB", "RB", "WR", "WR", "TE", "K", "DEF"], bench: 5, ir: 3 });
const FLEX = mk({ teams: 12, slots: ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "K", "DEF"], bench: 5, ir: 3 });
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// replacement level: flex share and K/DEF depth, rounding half up
close(FF.replacementRank("RB", FLEX.league, model), 51);
close(FF.replacementRank("RB", NOFLEX.league, model), 46);          // 12 x (2 + 1.8) = 45.6
close(FF.replacementRank("K", FLEX.league, model), 18);
close(FF.replacementRank("RB", { ...FLEX.league, teams: 10 }, model), 43); // 10 x 4.25 = 42.5 -> 43 (half up, like Python)
assert.deepStrictEqual(FF.replacementLevels({ RB: [20, 18, 16, 14, 12], QB: [] }, { teams: 1, slots: ["RB", "RB", "FLEX"], bench: 5, ir: 3 }, model), { RB: 14 });

// adjustments: player delta, then team %
const flat = (ppg, n) => Array.from({ length: n }, (_, i) => [i + 5, ppg, 1]); // n games from week 5 on, always plays
const adj = FF.valuesForLeague({ a: { pos: "RB", ppg: 12, exp_games: 10, team: "AAA", wk: flat(12, 10) } }, repl, { a: 2 }, { AAA: 10 }, 8);
close(adj.a.ppg, 15.4); close(adj.a.value, (15.4 - 9) * 10); close(adj.a.now, (15.4 - 9) * 3);

// a backup who starts for two weeks: worth those two weeks, and the weeks back on the bench do not subtract
const fill = FF.valuesForLeague({ b: { pos: "RB", ppg: 7, team: "AAA", wk: [[5, 15, 1], [6, 15, 0.5], [7, 5, 1], [8, 5, 1]] }, c: { pos: "RB", ppg: 11, team: "AAA", wk: flat(11, 10) } }, repl, {}, {}, 8);
close(fill.b.value, 6 + 3); close(fill.b.now, 9); close(fill.c.value, 20); close(fill.c.now, 6);
assert.deepStrictEqual(FF.computeNowRanks(fill), { b: 1, c: 2 }, "first right now...");
assert.ok(fill.b.value < fill.c.value, "...but not over the rest of the season");

// lineup: flex takes best leftover, bench is not cut, empty slots get replacement
const rbs = Object.fromEntries([0, 1, 2, 3, 4].map((i) => ["r" + i, p("RB", 20 - i)]));
let t = FF.teamPower(Object.keys(rbs), rbs, FLEX);
assert.strictEqual(t.lineup.find((x) => x.slot === "FLEX").player.id, "r2");
assert.deepStrictEqual(t.bench.map((x) => x.id), ["r3", "r4"]);
t = FF.teamPower(["q", "r1", "SEA", "kicker-9"], { q: p("QB", 20), r1: p("RB", 18) }, NOFLEX);
close(t.startersPpg, 20 + 18 + 9 + 10 + 10 + 9 + 8 + 6); // unknown ids ignored; empty slots at replacement

// IR and taxi never use bench spots; IR player can still be counted in the lineup by expected value
const v2 = { b1: p("WR", 12), irs: p("RB", 19, 0.5), tx: p("RB", 15) };
t = FF.teamPower(Object.keys(v2), v2, mk({ ...NOFLEX.league, bench: 1 }), ["irs"], ["tx"]);
assert.ok(!t.bench.some((x) => x.id === "tx" || x.id === "irs") && t.ir.map((x) => x.id).includes("irs") && t.taxi.length === 1);

// depth is worth more when starters are fragile, and a thin team with two elite RBs is not ranked last
const depthOf = (a) => FF.teamPower(["r1", "r2", "b"], { r1: p("RB", 18, a), r2: p("RB", 17, a), b: p("RB", 13) }, NOFLEX).depth;
assert.ok(depthOf(0.6) > depthOf(0.95) && depthOf(0.95) > 0);
assert.ok(FF.pAtLeast(1, [0.5, 0.5]) - 0.75 < 1e-12 && FF.pAtLeast(3, [0.5]) === 0);
const stars = { r1: p("RB", 22), r2: p("RB", 21), q: p("QB", 22), w1: p("WR", 15), w2: p("WR", 14), t: p("TE", 13) };
const avg = { x0: p("RB", 12), x1: p("RB", 12), x2: p("RB", 12), y0: p("WR", 12), y1: p("WR", 12), y2: p("WR", 12), q2: p("QB", 19), t2: p("TE", 10) };
const ranked = FF.powerRankings(
  [{ rosterId: 1, name: "thin", players: Object.keys(stars) }, { rosterId: 2, name: "deep", players: Object.keys(avg) }], { ...stars, ...avg }, FLEX);
assert.strictEqual(ranked[0].team.name, "thin");

// trades: validation, verdicts, roster-aware deltas, flex-aware
const V = { rb_star: p("RB", 20), rb_mid: p("RB", 14), rb_bench: p("RB", 11), wr1: p("WR", 15), wr2: p("WR", 13) };
const A = { players: ["rb_star", "rb_mid", "wr1", "wr2"], reserve: [], taxi: [] }, B = { players: ["rb_bench"], reserve: [], taxi: [] };
assert.throws(() => FF.evaluateTrade(A, B, ["rb_bench"], ["rb_bench"], V, NOFLEX));
assert.throws(() => FF.evaluateTrade(A, B, ["rb_mid"], ["wr1"], V, NOFLEX));
let r = FF.evaluateTrade(A, B, ["rb_mid"], ["rb_bench"], V, NOFLEX);
assert.ok(r.you.deltaPower < 0 && r.them.deltaPower > 0);
assert.strictEqual(FF.evaluateValue(["rb_bench"], ["rb_star"], V).verdict, "favors you");
assert.strictEqual(FF.evaluateValue([], [], V).verdict, "fair");

// needs + finder: I am thin at WR, partner has surplus WR and needs RB
const me = { rosterId: 1, isMe: true, name: "me", reserve: [], taxi: [], players: ["q", "r1", "r2", "r3", "r4", "w1", "t"] };
const them = { rosterId: 2, name: "them", reserve: [], taxi: [], players: ["q2", "r5", "w2", "w3", "w4", "w5", "t2"] };
const others = [3, 4].map((n) => ({ rosterId: n, name: "o" + n, reserve: [], taxi: [], players: [`q${n}x`, `a${n}`, `b${n}`, `c${n}`, `d${n}`, `e${n}`, `t${n}x`] }));
const F = { q: p("QB", 20), r1: p("RB", 19), r2: p("RB", 17), r3: p("RB", 16), r4: p("RB", 15), w1: p("WR", 11), t: p("TE", 12),
  q2: p("QB", 19), r5: p("RB", 10), w2: p("WR", 18), w3: p("WR", 16), w4: p("WR", 15), w5: p("WR", 14), t2: p("TE", 11) };
others.forEach((o, i) => o.players.forEach((id) => { F[id] = p(id.startsWith("q") ? "QB" : id.startsWith("t") ? "TE" : i ? "WR" : "RB", 12 + i); }));
const teams = [me, them, ...others];
const needs = FF.teamNeeds(teams, F, FLEX, 1);
assert.strictEqual(needs[0].group, "WR", "weakest group is WR: " + JSON.stringify(needs.map((n) => [n.group, n.rank])));
const found = FF.findTrades(teams, 1, F, FLEX, { focus: ["WR"] });
assert.ok(found.length > 0 && found[0].myDelta > 0.5 && found[0].theirDelta >= -0.3 && found[0].fairness >= -0.12);
assert.ok(found[0].fills.length > 0 && found.every((x) => x.get.every((id) => F[id].pos === "WR")));

// leagueRanks: current vs. after-trade rank per group, and overall League rank
{
  const teams3 = [
    { rosterId: 1, players: ["q1", "r1", "w1", "t1", "r2"], reserve: [], taxi: [] },
    { rosterId: 2, players: ["q2", "r3", "w2", "t2", "w3"], reserve: [], taxi: [] },
    { rosterId: 3, players: ["q3", "r4", "w4", "t3", "r5"], reserve: [], taxi: [] },
  ];
  const V3 = {
    q1: p("QB", 18), r1: p("RB", 15), w1: p("WR", 8), t1: p("TE", 7), r2: p("RB", 7),
    q2: p("QB", 25), r3: p("RB", 20), w2: p("WR", 22), t2: p("TE", 12), w3: p("WR", 6),
    q3: p("QB", 15), r4: p("RB", 10), w4: p("WR", 10), t3: p("TE", 9), r5: p("RB", 5),
  };
  const rBefore = FF.leagueRanks(teams3, V3, FLEX, 1);
  assert.strictEqual(rBefore.WR, 3, "weak WR (8ppg) ranks last of 3 teams: " + JSON.stringify(rBefore));
  // team 1 trades its weak WR for team 2's elite WR
  const after3 = teams3.map((t) => (t.rosterId === 1 ? { ...t, players: t.players.filter((id) => id !== "w1").concat("w2") }
    : t.rosterId === 2 ? { ...t, players: t.players.filter((id) => id !== "w2").concat("w1") } : t));
  const rAfter = FF.leagueRanks(after3, V3, FLEX, 1);
  assert.strictEqual(rAfter.WR, 1, "WR rank improves 3 -> 1 after receiving the better WR");
  assert.strictEqual(rAfter.RB, rBefore.RB, "an unrelated group (RB) is unaffected by a WR-for-WR trade");
}

// ranks + tiers
const rv = (pos, value, name) => ({ pos, value, ppg: value, avail: 1, exp_games: 10, name, team: "AAA" });
const RV = {
  a: rv("WR", 200, "a"), b: rv("WR", 180, "b"), c: rv("WR", 40, "c"), d: rv("WR", 35, "d"),
  e: rv("WR", 30, "e"), f: rv("WR", 25, "f"), g: rv("WR", 20, "g"), h: rv("WR", 15, "h"), q: rv("QB", 90, "q"),
};
const ranks = FF.computeRanks(RV);
assert.deepStrictEqual([ranks.a.pos, ranks.b.pos, ranks.c.pos, ranks.d.pos], [1, 2, 3, 4]);
assert.strictEqual(ranks.a.overall, 1); // highest value overall (200) among these
assert.strictEqual(FF.posLabel("WR", 2), "WR2");
const tiers = FF.computeTiers(RV);
assert.strictEqual(tiers.a, tiers.b, "close values (200 vs 180) land in the same tier");
assert.notStrictEqual(tiers.b, tiers.c, "a big gap (180 vs 40) starts a new tier");
assert.ok(["S", "A", "B", "C", "D", "F"].includes(tiers.a));

// labels + matchup
assert.deepStrictEqual(FF.slotLabels(["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "K", "DEF"]), ["QB", "RB1", "RB2", "WR1", "WR2", "TE", "FLEX", "K", "DEF"]);
assert.deepStrictEqual(["Favorable", "Medium", "Tough", null].map((l, i) => FF.matchupLabel([87, 60, 30, null][i], model).label), ["Favorable", "Medium", "Tough", null]);

// league parsing: real lineup, IR/taxi slots, IDP warning, non-PPR warning
const parsed = FF.parseLeague({ total_rosters: 10, roster_positions: ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "K", "DEF", "DL", "BN", "BN", "BN", "BN", "BN"],
  settings: { reserve_slots: 3, taxi_slots: 1 }, scoring_settings: { rec: 0.5 } }, model, { teams: 12, slots: ["QB"], bench: 5, ir: 3 });
assert.deepStrictEqual([parsed.league.teams, parsed.league.slots.length, parsed.league.bench, parsed.league.ir], [10, 9, 5, 3]);
assert.strictEqual(parsed.warnings.length, 2);

// teams incl. reserve/taxi, search
const tm = FF.buildTeams([{ roster_id: 1, owner_id: "u1", players: [1, "2"], reserve: ["2"], taxi: null }, { roster_id: 2, owner_id: "u2", players: null }],
  [{ user_id: "u1", display_name: "Diego", metadata: { team_name: "Los Pollos" } }], "u1");
assert.deepStrictEqual(tm.map((x) => [x.name, x.isMe, x.players, x.reserve, x.taxi]), [["Los Pollos", true, ["1", "2"], ["2"], []], ["Team 2", false, [], [], []]]);
assert.deepStrictEqual(FF.searchPlayers({ a: p("RB", 10, 1, "Jahmyr Gibbs"), b: p("RB", 14, 1, "Gibbs Jr") }, "gibbs").map((x) => x.id), ["b", "a"]);

// trade-chain simulation: applyTrade is pure (no mutation) and chains across a third team
{
  const ctx2 = { league: { ir: 1 } };
  const rosters = { A: { players: ["a1", "a2"], reserve: [], taxi: [] }, B: { players: ["b1", "b2", "b3"], reserve: ["b3"], taxi: [] } };
  const after1 = FF.applyTrade(rosters, "A", "B", ["a1"], ["b3"], ctx2);
  assert.deepStrictEqual(after1.A, { players: ["a2", "b3"], reserve: ["b3"], taxi: [] }, "IR tag carries over with the traded player");
  assert.deepStrictEqual(after1.B.players, ["b1", "b2", "a1"]);
  assert.deepStrictEqual(rosters.A, { players: ["a1", "a2"], reserve: [], taxi: [] }, "original roster map is not mutated");
  const rosters2 = { ...after1, C: { players: ["c1"], reserve: [], taxi: [] } };
  const after2 = FF.applyTrade(rosters2, "A", "C", ["a2"], ["c1"], ctx2);
  assert.deepStrictEqual(after2.A.players, ["b3", "c1"], "a second trade with a different team chains on top of the first");
}

// Sleeper client with a mocked fetch
{
  const f = FF.linearFit([{ a: 0, b: 1 }, { a: 1, b: 3 }, { a: 2, b: 5 }], "a", "b");
  assert.ok(Math.abs(f.slope - 2) < 1e-9 && Math.abs(f.intercept - 1) < 1e-9);
  assert.strictEqual(FF.linearFit([{ a: 0, b: 1 }], "a", "b"), null);
  const lay = FF.scatterLayout([{ a: 0, b: 1 }, { a: 1, b: 3 }, { a: 2, b: 5 }], "a", "b", { width: 100, height: 100, pad: { l: 0, r: 0, t: 0, b: 0 } });
  assert.ok(lay.fit && lay.fit.x1 < lay.fit.x2 && lay.fit.y1 > lay.fit.y2); // rising trend goes up-right on screen
}
(async () => {
  // stats-tab scatter layout: nice ticks, padded range, zero lines only when data straddles zero, bigger y on top
  assert.deepStrictEqual(FF.niceTicks(0, 10, 5), [0, 2, 4, 6, 8, 10]);
  const lay = FF.scatterLayout([{ a: -1, b: 1 }, { a: 1, b: 3 }, { a: null, b: 5 }], "a", "b", { width: 100, height: 100, pad: { l: 0, r: 0, t: 0, b: 0 } });
  assert.strictEqual(lay.points.length, 2, "points missing a coordinate are dropped");
  assert.ok(lay.points[1].x > lay.points[0].x && lay.points[1].y < lay.points[0].y, "bigger y is drawn higher (smaller pixel y)");
  assert.ok(lay.zeroX !== null && lay.zeroY === null, "zero line only on the axis whose data straddles zero (b is all > 0)");
  // unused healthy backups (t = 1/2) rank after everybody else, even with a higher value
  const rk = FF.computeRanks({ a: { value: 5, ppg: 10, pos: "QB" }, b: { value: 50, ppg: 17, pos: "QB", t: 2 }, c: { value: 0, ppg: 12, pos: "QB" }, d: { value: 0, ppg: 9, pos: "QB", t: 1 } });
  assert.deepStrictEqual(["a", "c", "d", "b"].map((k) => rk[k].overall), [1, 2, 3, 4], "tier 0 by value then ppg, then tier 1, then tier 2");
  assert.deepStrictEqual(["a", "c", "d", "b"].map((k) => rk[k].pos), [1, 2, 3, 4]);
  // trade breakdown: plain-language sections built from the numbers (never changes them)
  {
    const mk = (name, pos, team, ppg, exp, value, extra = {}) => ({ name, pos, team, ppg, exp_games: exp, value, avail: 0.9, wk: [[5, ppg, exp]], ...extra });
    const values = {
      k: mk("Kyren", "RB", "LA", 15, 10, 75, { share: 0.58 }), h: mk("Hubbard", "RB", "CAR", 13, 10, 55, { share: 0.6 }), m: mk("McMillan", "WR", "CAR", 12, 10, 30),
    };
    const ranks = { k: { pos: 5 }, h: { pos: 9 }, m: { pos: 20 } };
    const ros = { RB: { LA: { v: 4 }, CAR: { v: -3 } }, WR: { CAR: { v: -2 } }, def: { RB: { A: 5, B: -5 }, WR: { A: 5 } } };
    const row = (wk, opp, fpts) => ({ wk, opp, fpts });
    const weeks = {
      k: [row(1, "A", 12), row(2, "A", 14), row(3, "A", 22), row(4, "B", 9), row(5, null, null), row(15, "A", null), row(16, "A", null)],
      h: [row(1, "A", 18), row(2, "A", 20), row(3, "A", 21), row(5, null, null), row(15, "B", null)],
      m: [row(1, "A", 9), row(2, "A", 11), row(3, "A", 10), row(5, null, null), row(15, "B", null)],
    };
    const repl = { RB: 7, WR: 9 };
    const bd = FF.tradeBreakdown({ give: ["k"], get: ["h", "m"], values, ranks, ros, weeks, full: null, rankBefore: { League: 4, RB: 3, WR: 1 }, rankAfter: { League: 4, RB: 3, WR: 1 }, repl });
    const by = Object.fromEntries(bd.sections.map((x) => [x.key, x]));
    assert.strictEqual(by.best.edge, "them", "the best single asset (Kyren, 75) is the one going out");
    assert.ok(by.best.text.includes("Kyren (RB5)") && by.best.text.includes("58%"));
    assert.strictEqual(by.ros.edge, "you", "incoming players face easier defenses (CAR -3/-2 vs LA +4)");
    assert.ok(by.ros.text.includes("weeks 15-17"));
    assert.strictEqual(by.range.edge, "you", "incoming combined median (20+10) beats outgoing 13");
    assert.strictEqual(by.position.edge, "even");
    assert.ok(by.position.text.includes("RB 3rd → 3rd"));
    assert.strictEqual(bd.label, "Lean accept", "value 85 vs 75 is +11.8% for me");
  }
  // flip point: how far the best player on the ahead side must fall for the value verdict to flip
  {
    const v = { a: { pos: "RB", value: 60, ppg: 14, exp_games: 10, name: "A", wk: flat(14, 10) }, b: { pos: "RB", value: 40, ppg: 11, exp_games: 10, name: "B" } };
    const f = FF.flipPoint(["b"], ["a"], v, { RB: 8 });
    assert.ok(f.incoming && !f.holds && Math.abs(f.ppg - 12) < 1e-6, "gap 20 leaves 40 pts over 10 games -> replacement 8 + 4 = 12 ppg");
  }
  // ROS bars
  const bar = FF.barLayout([{ team: "A", v: 51 }, { team: "B", v: 47 }, { team: "C", v: 54 }, { team: "D", v: null }], { width: 100, height: 30, pad: { l: 0, r: 0, t: 0, b: 0 }, center: 50 });
  assert.deepStrictEqual(bar.rows.map((r) => r.item.team), ["C", "A", "B"], "hardest (highest) first, null skipped");
  assert.ok(bar.rows[0].x > bar.cx && bar.rows[2].x < bar.cx, "bars go right of center when above it, left when below");
  assert.ok(bar.rows[0].y < bar.rows[1].y && Math.abs(bar.rows[0].y - 5) < 1e-9, "rows are evenly spaced from the top");
  assert.ok(FF.barLayout([{ team: "A", v: 3 }, { team: "B", v: 4 }], { width: 100, height: 20, pad: { l: 0, r: 0, t: 0, b: 0 }, center: 0 }).cx <= 100, "center stays inside the domain");

  const fake = (routes) => async (url) => {
    const hit = Object.keys(routes).find((k) => url.endsWith(k));
    return hit ? { ok: true, status: 200, json: async () => routes[hit] } : { ok: false, status: 404, json: async () => null };
  };
  const s = FF.createSleeper("https://x/v1", fake({
    "/user/diego": { user_id: "u1" }, "/user/u1/leagues/nfl/2026": [{ league_id: "L1" }],
    "/league/L1": { total_rosters: 12 }, "/league/L1/rosters": [{ roster_id: 1 }], "/league/L1/users": [], "/user/ghost": null,
  }));
  assert.strictEqual((await s.getUser(" diego ")).user_id, "u1");
  assert.strictEqual((await s.loadLeague("L1")).league.total_rosters, 12);
  await assert.rejects(s.getUser("ghost"), (e) => e.kind === "not_found");
  await assert.rejects(FF.createSleeper("https://x/v1", async () => { throw new TypeError("Failed to fetch"); }).getUser("a"), (e) => e.kind === "network");
  await assert.rejects(FF.createSleeper("https://x/v1", async () => ({ ok: false, status: 500 })).getUser("a"), (e) => e.kind === "http");
  // ---- weekLineup: byes, ruled-out, IR and taxi players never start; flex takes the best one left
{
  const mk = (pos, ppg, p = 1, wk = 5) => ({ pos, ppg, avail: 1, wk: [[wk, ppg, p]] });
  const values = { q: mk("QB", 18), r1: mk("RB", 20, 0), r2: mk("RB", 12), r3: mk("RB", 11), r4: mk("RB", 25, 1, 6), r5: mk("RB", 30), r6: mk("RB", 29), w: mk("WR", 14, 0.5) };
  const ctx = { elig: { QB: ["QB"], RB: ["RB"], FLEX: ["RB", "WR", "TE"], TE: ["TE"] }, repl: {}, league: { slots: ["QB", "RB", "FLEX", "TE"] } };
  const r = FF.weekLineup(Object.keys(values), values, ctx, 5, ["r5"], ["r6"]);
  assert.deepStrictEqual(r.lineup.map((x) => x.player && x.player.id), ["q", "r2", "r3", null]);
  assert.strictEqual(r.total, 41);
  assert.deepStrictEqual(r.bench.map((p) => p.id).sort(), ["r1", "r4", "w"]);
}

// ---- tradeHeadline: a fair trade that wrecks the lineup must not read as a toss up
assert.deepStrictEqual(FF.tradeHeadline("Toss up", 0, -8.6), { text: "Fair, but it hurts your lineup", tone: "bad" });
assert.strictEqual(FF.tradeHeadline("Toss up", 0.05, 2).tone, "good");
assert.deepStrictEqual(FF.tradeHeadline("Toss up", 0, 0.3), { text: "Toss up", tone: "even" });
assert.strictEqual(FF.tradeHeadline("Lean accept", 0.2, 1).text, "Lean accept");
assert.deepStrictEqual(FF.tradeHeadline("Strong accept", 0.4, -3), { text: "More value, weaker lineup", tone: "even" });
assert.strictEqual(FF.tradeHeadline("Decline", -0.4, 3).text, "Better lineup, less value");
assert.deepStrictEqual(FF.tradeHeadline("Decline", -0.4, null), { text: "Decline", tone: "bad" });

console.log("core.test.js: all checks passed");
})().catch((e) => { console.error(e); process.exit(1); });


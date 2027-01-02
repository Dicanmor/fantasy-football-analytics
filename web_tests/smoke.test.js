// End-to-end smoke test of the page in jsdom with a mocked Sleeper API (needs: npm install in web_tests/).
// Verifies: load, connect to a (fake) league with FLEX / K / DEF / IR / taxi, lineups, matchup badges, trades,
// trade finder, user adjustments, error handling.
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const { JSDOM, VirtualConsole } = require("jsdom");

const site = path.resolve(__dirname, "..", "site");
const data = JSON.parse(fs.readFileSync(path.join(site, "data", "player_values.json"), "utf8"));
const byPos = (pos) => Object.entries(data.players).filter(([, p]) => p.pos === pos).sort((a, b) => b[1].value - a[1].value).map(([id]) => id);
const [qb, rb, wr, te, kk, dd] = ["QB", "RB", "WR", "TE", "K", "DEF"].map(byPos);

// 4 teams. Team 1 (Diego = u2 is team 2): "thin stars" has only 3 RBs, two of them elite, and nothing else deep.
const rosters = [
  { roster_id: 1, owner_id: "u1", players: [qb[8], rb[10], rb[11], rb[12], wr[10], wr[11], wr[12], wr[13], te[10], kk[0], dd[0], "999999"], reserve: [], taxi: [] },
  { roster_id: 2, owner_id: "u2", players: [qb[1], rb[0], rb[1], rb[2], wr[3], wr[30], te[8], kk[1], dd[1], rb[25]], reserve: [rb[25]], taxi: [] },
  { roster_id: 3, owner_id: "u3", players: [qb[4], rb[3], rb[4], rb[5], rb[6], wr[0], wr[1], wr[2], te[0], kk[2], dd[2], wr[20], wr[21]], reserve: [], taxi: [wr[21]] },
  { roster_id: 4, owner_id: "u4", players: [qb[12], rb[20], rb[21], wr[20], wr[22], wr[23], te[20], kk[3], dd[3]], reserve: [], taxi: [] },
];
const users = [1, 2, 3, 4].map((i) => ({ user_id: "u" + i, display_name: "Owner" + i, metadata: i === 3 ? { team_name: "Team <b>Three</b>" } : {} }));

function makeFetch(mode) {
  const routes = {
    "/user/diego": { user_id: "u2", display_name: "Diego" },
    "/user/u2/leagues/nfl/2026": [{ league_id: "L1", name: "My League", total_rosters: 4 }],
    "/league/L1": { league_id: "L1", name: "My League", total_rosters: 4, settings: { reserve_slots: 3, taxi_slots: 1 },
      roster_positions: ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "K", "DEF", "BN", "BN", "BN", "BN", "BN", "IR", "IR", "IR"], scoring_settings: { rec: 1 } },
    "/league/L1/rosters": rosters, "/league/L1/users": users,
    "data/ros.json": (() => {
      const t = ["KC", "BUF", "CIN", "LA", "DAL"], mk = (c, k) => Object.fromEntries(t.map((x, i) => [x, { v: c + (i - 2) * k, n: 10 }]));
      return { as_of: [2026, 8], overall: mk(50, 1.5), QB: mk(0, 3), RB: mk(0, 3), RB: mk(0, 3), WR: mk(0, 3), TE: mk(0, 3) };
    })(),
  };
  return async (url) => {
    if (mode === "offline") throw new TypeError("Failed to fetch");
    const hit = Object.keys(routes).find((k) => url.endsWith(k));
    return hit ? { ok: true, status: 200, json: async () => routes[hit] } : { ok: false, status: 404, json: async () => null };
  };
}

async function open(mode, saved = {}) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e.message));
  vc.on("error", (m) => errors.push(String(m)));
  const dom = await JSDOM.fromFile(path.join(site, "index.html"), {
    runScripts: "dangerously", resources: "usable", virtualConsole: vc, pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = makeFetch(mode);
      const mem = { ...saved }; // jsdom has no localStorage for file:// pages; provide a minimal one
      Object.defineProperty(w, "localStorage", { value: { getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); }, removeItem: (k) => { delete mem[k]; } } });
      w.scrollTo = () => {};
    },
  });
  await new Promise((r) => dom.window.addEventListener("load", r));
  return { dom, w: dom.window, d: dom.window.document, errors };
}
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const click = (w, n) => n.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
const change = (w, n, v) => { n.value = v; n.dispatchEvent(new w.Event("change", { bubbles: true })); };

(async () => {
  // ---- happy path
  let { w, d, errors } = await open("ok");
  assert.match(d.querySelector("#asof").textContent, /week \d+ of \d+\. PPR, 12 teams/);
  assert.ok(d.querySelectorAll("#values-table tbody tr").length === 60, "values table renders");
  assert.match(d.querySelector("#page-team").textContent, /Moving up this week/, "a visitor without a league still gets content");
  assert.ok(!d.querySelector("#connect").classList.contains("hidden"), "and the form to connect one");
  assert.match(d.querySelector("#tab-power").textContent, /Connect a Sleeper league/);
  assert.ok([...d.querySelectorAll("#pos-filter button")].some((b) => b.textContent === "DEF") && [...d.querySelectorAll("#pos-filter button")].some((b) => b.textContent === "K"));

  d.querySelector("#username").value = "diego";
  click(w, d.querySelector("#connect-btn"));
  await tick(120);
  assert.match(d.querySelector("#status").textContent, /Loaded "My League" \(4 teams\)/);
  assert.match(d.querySelector("#asof").textContent, /4 teams.*3 IR/);
  // home: the week's lineup in real slots, the connect form out of the way, one line per position
  const home = d.querySelector("#page-team");
  assert.ok(d.querySelector("#connect").classList.contains("hidden"), "the connect form closes once the league is loaded");
  assert.strictEqual(d.querySelector("#league-btn").textContent, "My League");
  assert.deepStrictEqual([...home.querySelectorAll("ol.call .slot-block")].map((x) => x.textContent), ["QB", "RB1", "RB2", "WR1", "WR2", "TE", "FLEX", "K", "DEF"]);
  assert.match(home.textContent, /\d(st|nd|rd|th) of 4/);
  assert.strictEqual(home.querySelectorAll(".yard").length, 7);
  assert.strictEqual(w.localStorage.getItem("ff_league"), "L1", "the league is remembered");
  click(w, d.querySelector('.nav a[data-nav="league"]'));
  assert.ok(!d.querySelector("#page-league").classList.contains("hidden") && home.classList.contains("hidden"));
  assert.strictEqual(w.location.hash, "#/league");
  const rows = [...d.querySelectorAll("#tab-power tbody tr.clickable")];
  assert.strictEqual(rows.length, 4);
  assert.ok(d.querySelector("#tab-power tr.me"), "my team highlighted");
  assert.ok(!d.querySelector("#tab-power").innerHTML.includes("<b>Three</b>"), "team names are not injected as HTML");
  const powers = rows.map((r) => Number(r.children[4].textContent));
  assert.deepStrictEqual(powers, [...powers].sort((a, b) => b - a), "ranked by power, descending");
  assert.strictEqual(d.querySelectorAll("#warnings li").length, 0, "PPR + FLEX league: no warnings");

  // lineup view: real slots incl. FLEX, K and DEF; IR separate from the bench; taxi listed
  click(w, [...rows].find((r) => r.textContent.includes("Owner2") || r.classList.contains("me")));
  const detail = d.querySelector("#tab-power tr.me").nextElementSibling;
  assert.ok(!detail.classList.contains("hidden"), "row expands");
  const slots = [...detail.querySelectorAll(".slot")].map((x) => x.textContent);
  assert.deepStrictEqual(slots, ["QB", "RB1", "RB2", "WR1", "WR2", "TE", "FLEX", "K", "DEF"]);
  assert.match(detail.textContent, /IR \(1\/3\)/);
  assert.ok(detail.querySelector(".mu"), "matchup badges shown");
  rows.forEach((r) => { if (r.nextElementSibling.classList.contains("hidden")) click(w, r); });
  assert.match(d.querySelector("#tab-power").textContent, /Bench \(\d\/5\)/);   // teams with extra players show a bench
  assert.match(d.querySelector("#tab-power").textContent, /Taxi/);                  // team 3 has a taxi player

  // trade tab: pick players from both rosters
  click(w, d.querySelector('.subnav a[data-tab="trade"]'));
  assert.strictEqual(d.querySelector("#me-select").value, "2");
  const giveBtns = d.querySelectorAll("#give-roster button"), getBtns = d.querySelectorAll("#get-roster button");
  assert.ok(giveBtns.length >= 5 && getBtns.length >= 5);
  click(w, giveBtns[0]);
  click(w, getBtns[0]);
  const result = d.querySelector("#trade-result").textContent;
  assert.match(result, /Points a week/);
  assert.match(d.querySelector("#trade-result .answer").firstElementChild.textContent, /accept|decline|toss up|lineup/i, "the answer comes first");
  assert.match(result, /Your rank in the league/);
  assert.ok(d.querySelector(".rank-table"), "League/position rank table renders");
  assert.ok(d.querySelectorAll(".rank-table tbody tr").length >= 6, "one row per group plus League");
  assert.match(result, /availability/);
  assert.match(result, /Role:/);
  // breakdown card: collapsible rows with a YOU / THEM / EVEN badge, the take and what flips the call
  await tick(60);
  const bdRows = d.querySelectorAll("#trade-result .angle");
  assert.ok(bdRows.length >= 3, "breakdown has several rows (best asset, ROS, position impact, lineup...)");
  assert.ok([...d.querySelectorAll("#trade-result .angle .edge")].every((b) => ["Favors you", "Favors them", "Even"].includes(b.textContent)));
  assert.match(d.querySelector("#trade-bar").textContent, /points a week/);

  // user adjustment changes the value (ball knowledge) and persists in localStorage
  const giveId = Object.keys(data.players).find((id) => data.players[id].name === d.querySelector("#give-chips .chip").textContent.split(" (")[0]);
  const before = d.querySelector("#trade-result .give-value").textContent;
  const adjInput = d.querySelector("#trade-result input.adj");
  change(w, adjInput, "-6");
  assert.notStrictEqual(d.querySelector("#trade-result .give-value").textContent, before, "adjusting the player recalculates the trade");
  assert.strictEqual(JSON.parse(w.localStorage.getItem("ff_adj_v1")).players[giveId], -6);

  // free-mode search adds a player not on the roster -> graceful message
  const input = d.querySelector("#give-input");
  input.value = d.querySelector("#player-options option:nth-child(60)").value;
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  assert.match(d.querySelector("#trade-result").textContent, /must be on your roster\. Showing player values only/);

  // clean the invalid pick back up (remove every "give" chip) before the simulation test below
  while (d.querySelector("#give-chips .chip button")) click(w, d.querySelector("#give-chips .chip button"));

  // trade-chain simulation: apply two trades with two different partners and see the running total
  click(w, d.querySelector("#give-roster button"));
  assert.match(d.querySelector("#trade-result").textContent, /Start simulation/);
  click(w, [...d.querySelectorAll("#trade-result button")].find((b) => b.textContent === "Start simulation"));
  assert.ok(d.querySelector("#me-select").disabled, "the 'you' side locks while a simulation is running");
  const applyBtn = () => [...d.querySelectorAll("#trade-result button")].find((b) => b.textContent === "Apply this trade to the simulation");
  assert.ok(applyBtn(), "an apply button appears once give/get are picked");
  click(w, applyBtn());
  assert.match(d.querySelector("#trade-result").textContent, /1 trade applied/);
  assert.strictEqual(d.querySelectorAll("#give-chips .chip").length, 0, "the trade slots clear after applying");
  // switch to a THIRD team and apply a second trade, chained on top of the first
  const partnerSel = d.querySelector("#partner-select");
  const otherPartner = [...partnerSel.options].find((o) => o.value !== partnerSel.value);
  change(w, partnerSel, otherPartner.value);
  click(w, d.querySelector("#give-roster button"));
  click(w, d.querySelector("#get-roster button"));
  if (applyBtn()) {
    click(w, applyBtn());
    assert.match(d.querySelector("#trade-result").textContent, /2 trades applied/);
  }
  click(w, [...d.querySelectorAll("#trade-result button")].find((b) => b.textContent === "End simulation"));
  assert.ok(!d.querySelector("#me-select").disabled, "'you' unlocks once the simulation ends");
  assert.deepStrictEqual(errors, [], "trade simulation did not throw: " + errors.join("; "));

  // trade finder
  click(w, d.querySelector('.subnav a[data-tab="finder"]'));
  assert.ok(d.querySelectorAll("#finder-needs .need").length >= 5, "needs by lineup group");
  const found = d.querySelector("#finder-results").textContent;
  assert.match(found, /Trades that help you|No trades found/);
  const open1 = d.querySelector("#finder-results .offer > button");
  if (open1) {
    click(w, open1);
    assert.ok(!d.querySelector("#tab-trade").classList.contains("hidden"), "finder proposal opens in the calculator");
    assert.match(d.querySelector("#trade-result").textContent, /Points a week/);
  }

  // team-level adjustment
  click(w, d.querySelector('.nav a[data-nav="players"]'));
  d.querySelector("#adj-team").value = data.players[rb[0]].team;
  d.querySelector("#adj-pct").value = "20";
  click(w, d.querySelector("#adj-add"));
  assert.ok(d.querySelector("#adj-list").textContent.includes("+20%"));
  assert.ok(d.querySelector("#matchup-note").textContent.includes("break ties"));
  click(w, d.querySelector("#adj-reset"));
  assert.strictEqual(d.querySelector("#adj-list").textContent, "");

  // players: filter, rank order, more rows, horizon switch
  const posBtn = (t) => [...d.querySelectorAll("#pos-filter button")].find((b) => b.textContent === t);
  const body = () => [...d.querySelectorAll("#values-table tbody tr")];
  click(w, posBtn("DEF"));
  assert.strictEqual(body().length, 32);
  click(w, posBtn("TE"));
  for (const horizon of ["Rest of season", "This week"]) {
    click(w, [...d.querySelectorAll("#horizon button")].find((b) => b.textContent === horizon));
    const labels = body().map((x) => x.children[1].textContent);
    assert.ok(labels.length > 10 && labels.every((p) => /^TE\d+$/.test(p)));
    const nums = labels.map((p) => parseInt(p.slice(2), 10)), overall = body().map((x) => parseInt(x.children[0].textContent, 10));
    assert.deepStrictEqual(nums, nums.slice().sort((a, b) => a - b), horizon + ": TE rows are listed in rank order");
    assert.deepStrictEqual(overall, overall.slice().sort((a, b) => a - b), horizon + ": # column is ascending");
  }
  click(w, posBtn("All"));
  assert.strictEqual(body().length, 60);
  click(w, d.querySelector("#values-more"));
  assert.strictEqual(body().length, 120, "show more adds rows");

  // player panel: opens with its own URL, loads the weeks, edits an adjustment, closes with Escape
  const modal = d.querySelector("#player-modal");
  click(w, d.querySelector("#values-table tbody button.link"));
  assert.ok(!modal.classList.contains("hidden"), "player panel opens");
  assert.match(w.location.hash, /^#\/players\?player=/);
  assert.match(modal.textContent, /this week[\s\S]*rest of season[\s\S]*Why this projection/);
  const pid = decodeURIComponent(w.location.hash.split("player=")[1]);
  change(w, d.querySelector("#pc-adj"), "2");
  assert.strictEqual(JSON.parse(w.localStorage.getItem("ff_adj_v1")).players[pid], 2);
  assert.ok(!modal.classList.contains("hidden"), "panel stays open after an adjustment");
  change(w, d.querySelector("#pc-adj"), "");
  await tick(60);
  assert.ok(modal.querySelector(".wk-chart svg") || /No weekly history/.test(modal.textContent), "points by week or the reason there are none");
  d.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.ok(modal.classList.contains("hidden"), "Escape closes the panel");
  await tick(60);
  assert.strictEqual(w.location.hash, "#/players");

  // player search from any page; a QB's full table shows passing columns
  const search = d.querySelector("#player-search");
  search.value = data.players[qb[0]].name.slice(0, 8);
  search.dispatchEvent(new w.Event("input", { bubbles: true }));
  assert.ok(d.querySelectorAll("#player-suggest li").length >= 1);
  search.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  assert.ok(!modal.classList.contains("hidden") && /QB/.test(modal.querySelector(".pc-head").textContent));
  await tick(60);
  const qbTable = modal.querySelector(".weekly-table");
  if (qbTable) {
    assert.match(qbTable.querySelectorAll("thead tr")[0].textContent, /PASS/);
    assert.doesNotMatch(qbTable.querySelectorAll("thead tr")[0].textContent, /RECEIVING/);
  }
  click(w, d.querySelector("#player-modal-close"));
  assert.ok(modal.classList.contains("hidden"), "Close closes the panel");
  await tick(60);

  assert.deepStrictEqual(errors, [], "no script errors: " + errors.join("; "));

  // Season stats tab: team + position selectors, table renders (or the empty-state note) without throwing
  click(w, d.querySelector('.subnav a[data-tab="usage"]'));
  await tick(60);
  assert.ok(!d.querySelector("#tab-usage").classList.contains("hidden"));
  assert.match(d.querySelector("#usage-note").textContent, /Routes|No data/);
  assert.deepStrictEqual(errors, [], "usage tab did not throw: " + errors.join("; "));

  // Stats charts tab: renders an SVG scatter (or the "no data yet" note) for every chart kind without throwing
  click(w, d.querySelector('.subnav a[data-tab="charts"]'));
  await tick(60);
  assert.ok(!d.querySelector("#tab-charts").classList.contains("hidden"));
  let charts = 0;
  for (const g of ["QB", "RB", "WR", "TE", "Teams"]) {
    click(w, [...d.querySelectorAll("#chart-group button")].find((b) => b.textContent === g));
    await tick(20);
    for (const k of [...d.querySelectorAll("#chart-kind option")].map((o) => o.value)) {
      change(w, d.querySelector("#chart-kind"), k);
      await tick(20);
      charts++;
      assert.ok(d.querySelector("#chart-box svg") || /No chart data/.test(d.querySelector("#chart-note").textContent), k + " renders or explains why not");
    }
  }
  assert.strictEqual(charts, 14, "14 charts (QB, RB, 5 WR, 5 TE, team offense and defense)");
  assert.deepStrictEqual(errors, [], "charts tab did not throw: " + errors.join("; "));

  // ROS tab: the four views render a bar per team (or explain why not) without throwing
  click(w, d.querySelector('.subnav a[data-tab="ros"]'));
  await tick(60);
  assert.ok(!d.querySelector("#tab-ros").classList.contains("hidden"));
  const rosKinds = [...d.querySelectorAll("#ros-kind button")];
  assert.strictEqual(rosKinds.length, 5, "ROS views: all teams, QB, RB, WR, TE");
  for (let i = 0; i < rosKinds.length; i++) {
    click(w, [...d.querySelectorAll("#ros-kind button")][i]);
    await tick(30);
    assert.strictEqual(d.querySelectorAll("#ros-box svg image.logo").length, 5, "ROS view " + i + " draws one logo per team");
  }
  assert.deepStrictEqual(errors, [], "ROS tab did not throw: " + errors.join("; "));

  // ---- a returning visitor: the saved league loads by itself, and disconnecting forgets it
  ({ w, d, errors } = await open("ok", { ff_league: "L1", ff_username: "diego", ff_user_id: "u2" }));
  await tick(120);
  assert.strictEqual(d.querySelector("#league-btn").textContent, "My League");
  assert.ok(d.querySelector("#page-team ol.call"), "straight to my lineup");
  click(w, d.querySelector("#disconnect-btn"));
  assert.strictEqual(w.localStorage.getItem("ff_league"), null);
  assert.match(d.querySelector("#page-team").textContent, /Moving up this week/);

  // ---- loaded by ID without a username: it asks which team is yours
  ({ w, d, errors } = await open("ok"));
  d.querySelector("#league-id").value = "L1";
  click(w, d.querySelector("#load-id-btn"));
  await tick(120);
  const pick = [...d.querySelectorAll("#me-list button")];
  assert.strictEqual(pick.length, 4);
  click(w, pick[0]);
  assert.match(d.querySelector("#page-team h1").textContent, /Owner1/);
  assert.deepStrictEqual(errors, []);

  // ---- Sleeper unreachable (e.g. CORS): clear message, page still usable
  ({ w, d, errors } = await open("offline"));
  d.querySelector("#username").value = "diego";
  click(w, d.querySelector("#connect-btn"));
  await tick(60);
  const st = d.querySelector("#status");
  assert.match(st.textContent, /could not reach Sleeper/);
  assert.ok(st.classList.contains("error"));
  assert.strictEqual(d.querySelectorAll("#values-table tbody tr").length, 60);
  assert.deepStrictEqual(errors, []);

  console.log("smoke.test.js: all checks passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

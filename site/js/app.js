/* UI layer. All numbers come from FF (core.js); this file only reads data, wires events and renders. */
(function () {
  "use strict";

  const DATA = window.FF_DATA;
  const $ = (sel) => document.querySelector(sel);
  const fmt = (n, d = 1) => (n === null || n === undefined || Number.isNaN(n) ? "–" : Number(n).toFixed(d));
  const signed = (n, d = 1) => (n > 0 ? "+" : "") + fmt(n, d);
  const listNames = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);
  const pct = (x) => (x === null || x === undefined ? "–" : Math.round(x * 100) + "%");

  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v === true) n.setAttribute(k, "");
      else n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return n;
  }
  const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); return n; };

  if (!DATA || !DATA.players) {
    $("#asof").textContent = "Data file missing: run `python -m ff.models.value` to generate site/data/player_values.js.";
    return;
  }

  const MODEL = DATA.model;
  const SLEEPER_BASE = (window.FF_CONFIG && window.FF_CONFIG.sleeperBase) || "https://api.sleeper.app/v1";
  const api = FF.createSleeper(SLEEPER_BASE, (...a) => window.fetch(...a));

  const state = {
    league: { ...DATA.default_league }, leagueName: null, repl: {}, values: {}, ctx: null, ranks: {}, tiers: {},
    user: null, leagues: [], teams: [],
    adj: { players: {}, teams: {} },
    trade: { meId: null, partnerId: null, give: [], get: [] },
    sim: null, // trade-chain simulation: { rosters, log, baseline } — see startSim()/applySimTrade()
    finder: { focus: [], results: null },
    weeks: null, weeksPromise: null, // lazy-loaded site/data/player_weeks.json (see ensureWeeklyData)
    usage: { data: null, promise: null, team: null, pos: null }, // lazy-loaded site/data/team_usage.json
    ros: { data: null, promise: null, kind: "overall" }, // lazy-loaded site/data/ros.json
    charts: { data: null, promise: null, kind: "qb", min: {} }, // lazy-loaded site/data/stats_charts.json
    sort: { key: "rank", dir: 1 }, pos: "ALL", q: "", limit: 60, horizon: "week",
    route: null, connectOpen: false, restoring: false,
  };
  const teamById = (id) => state.teams.find((t) => String(t.rosterId) === String(id));
  // team's roster during a trade simulation (see startSim); real Sleeper roster otherwise
  function activeRoster(id) {
    const t = teamById(id);
    if (!t) return null;
    const r = state.sim && state.sim.rosters[String(id)];
    return r ? { ...t, players: r.players, reserve: r.reserve, taxi: r.taxi } : t;
  }

  // ------------------------------------------------------------------ adjustments + recompute
  function loadAdj() {
    try { const a = JSON.parse(localStorage.getItem("ff_adj_v1") || "null"); if (a && a.players && a.teams) state.adj = a; } catch (e) { /* ignore */ }
  }
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* storage may be blocked */ } },
  };
  function saveAdj() { try { localStorage.setItem("ff_adj_v1", JSON.stringify(state.adj)); } catch (e) { /* ignore */ } }

  function recompute() {
    state.repl = FF.replacementLevels(DATA.pools, state.league, MODEL);
    state.values = FF.valuesForLeague(DATA.players, state.repl, state.adj.players, state.adj.teams, MODEL.now_until);
    state.nowRanks = FF.computeNowRanks(state.values);
    state.ctx = { elig: MODEL.slot_eligible, repl: state.repl, league: state.league };
    state.ranks = FF.computeRanks(state.values);
    state.tiers = FF.computeTiers(state.values);
    // the same ranking for this week only
    const week = Object.entries(state.values).sort((a, b) => b[1].now - a[1].now || (a[1].t || 0) - (b[1].t || 0) || b[1].ppg - a[1].ppg);
    state.weekRanks = {};
    week.forEach(([id], i) => { state.weekRanks[id] = { overall: i + 1, pos: state.nowRanks[id] }; });
    state.weekTiers = FF.computeTiers(Object.fromEntries(week.map(([id, p]) => [id, { ...p, value: p.now }])));
  }

  function setAdj(id, delta) {
    if (!delta || Number.isNaN(delta)) delete state.adj.players[id]; else state.adj.players[id] = delta;
    saveAdj(); recompute(); renderAll();
  }

  // ------------------------------------------------------------------ small view helpers
  const WEEK = DATA.as_of.week;
  const posBlock = (pos, text) => el("span", { class: "pb p-" + pos, text: text || pos });
  function matchupBadge(p) {
    if (!p || ["K", "DEF"].includes(p.pos)) return p && p.opp ? el("span", { class: "mu", text: `vs ${p.opp}` }) : null;
    if (!p.opp) return el("span", { class: "mu", text: p.team ? "Bye" : "No team" });
    const m = FF.matchupLabel(p.mu, MODEL);
    const words = { good: "easy matchup", bad: "tough matchup", mid: "average matchup" };
    return el("span", { class: "mu " + m.cls, title: `Opponent ${p.opp}: matchup score ${p.mu}/100 (100 = easiest defense for ${p.pos})`, text: `vs ${p.opp}, ${words[m.cls] || m.label}` });
  }
  function statusTag(p) {
    if (!p.status) return null;
    return el("span", { class: "tag " + (p.status === "IR" ? "ir" : p.status === "Questionable" ? "q" : "out"), text: p.status });
  }
  /* One short line: who is out (or back) and which way it moves him. Only when it is worth half a point. */
  function whyLine(p) {
    const c = p.ctx;
    if (!c || Math.abs(c.d) < 0.5) return null;
    const who = c.who && c.who.length ? `${listNames(c.who)} out` : "teammates out";
    return el("span", { class: "why " + (c.d > 0 ? "up" : "down"), text: `${signed(c.d)}, ${c.d > 0 ? who : "teammates back"}` });
  }
  function roleText(p) {
    if (p.share === null || p.share === undefined) return null;
    let t = `Role: ${pct(p.share)} of team touches (last season ${pct(p.share_prev)})`;
    if (p.mate) t += `, shares with ${p.mate} (${pct(p.mate_share)})`;
    return t;
  }
  /* Why his projection moved with his teammates' absences (or returns): the numbers behind the "Now" value. */
  function contextText(p) {
    const c = p.ctx;
    if (!c) return null;
    const work = [["carries", c.car], ["targets", c.tgt]].filter(([, v]) => Math.abs(v) >= 0.5).map(([k, v]) => `${signed(v)} ${k}`).join(", ");
    const who = c.who && c.who.length ? `${listNames(c.who)} out` : c.d > 0 ? "Teammates out" : "Teammates back";
    return `${signed(c.d)} points this week: ${c.d > 0 ? who : "teammates back"}${work ? ` (${work} a game)` : ""}.`;
  }
  const NOW_TITLE = "Value now: points above replacement this week only (0 on a bye). Value: over the rest of the season (trades use this one).";
  /* Whether he practiced in the MOST RECENT practice report — for every player, not just hurt ones.
   * Deliberately just this fact and nothing guessed from it: we used to show a specific "games until he's
   * back" estimate, but on a thin per-injury sample (especially a player who went straight to IR with no
   * weekly report history at all) that number could be badly wrong, so it's gone. This is the latest
   * verified signal the public report gives, full stop. */
  const PRACTICE_LABEL = { Full: "Practiced fully", Limited: "Limited practice", "Did Not": "Did not practice" };
  function practiceText(p) {
    if (!p.practice) return p.status ? "No practice report found for the most recent week." : "Not on this week's injury report (expected to be full go).";
    return `Last practice: ${PRACTICE_LABEL[p.practice] || p.practice}`;
  }
  /* Sleeper's own injury detail ("Knee - ACL · Surgery · updated Oct 21"), present only when Sleeper currently lists him as hurt. */
  function injuryText(p) {
    if (!p.sl || !p.sl.part) return null;
    const when = p.sl.ts ? new Date(p.sl.ts).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : null;
    return `Injury (Sleeper): ${p.sl.part}${p.sl.note ? ", " + p.sl.note : ""}${when ? ", updated " + when : ""}`;
  }
  /* Tiny samples drive the projection a lot: say so. */
  /* Within 0.6 ppg of a replacement-level player (and a real sample): his value is ~0 because he IS the replacement, not because he is bad. */
  const nearReplacement = (p) => {
    const repl = state.repl && state.repl[p.pos];
    return !!repl && !p.t && (p.g === undefined || p.g === null || p.g >= 3) && Math.abs(p.ppg - repl) <= 0.6;
  };
  const replText = (p) => `Projected ${fmt(p.ppg)} ppg, within 0.6 of a replacement-level ${p.pos} (${fmt(state.repl[p.pos])} ppg in this league), so his value is about zero.`;
  const sampleText = (p) => (p.g !== undefined && p.g !== null && p.g < 3 ? `Small sample: only ${p.g} game${p.g === 1 ? "" : "s"} behind this projection.` : null);
  const label = (p) => `${p.name} · ${p.pos}${p.team ? " " + p.team : ""}`;
  const TIER_TITLE = "Tier: natural groupings in the value gaps for this position (S = best). Two players a tier apart differ more than two in the same tier.";
  function rankBadges(id) {
    const r = state.ranks[id];
    if (!r) return null;
    const p = state.values[id];
    const tier = state.tiers[id];
    return el("span", { class: "ranks" },
      el("span", { class: "tag rk", title: "Overall rank among rostered players" }, `#${r.overall} ovr`),
      el("span", { class: "tag rk", title: `Rank among ${p.pos}s, rest of season` }, FF.posLabel(p.pos, r.pos)),
      state.nowRanks[id] && state.nowRanks[id] !== r.pos ? el("span", { class: "tag rk now", title: NOW_TITLE }, `Now ${FF.posLabel(p.pos, state.nowRanks[id])}`) : null,
      tier ? el("span", { class: "tag tier tier-" + tier, title: TIER_TITLE }, "Tier " + tier) : null);
  }

  // ------------------------------------------------------------------ player card modal
  async function ensureWeeklyData() {
    if (state.weeks) return state.weeks;
    if (!state.weeksPromise) {
      state.weeksPromise = fetch("data/player_weeks.json")
        .then((r) => (r.ok ? r.json() : {}))
        .then((d) => { state.weeks = d; return d; })
        .catch(() => { state.weeks = {}; return {}; });
    }
    return state.weeksPromise;
  }
  const per = (num, den) => (den ? (num / den).toFixed(1) : "–");
  function weeklyTable(rows, pos) {
    const dash = (v) => (v === null || v === undefined ? "–" : v);
    const played = (g) => g.fpts !== null && g.fpts !== undefined;
    const isQb = pos === "QB";
    const head = isQb
      ? ["WK", "OPP", "PROJ", "FPTS", "SNP%", "ATT", "CMP", "YD", "TD", "INT", "ATT", "YD", "YPC", "TD", "SK", "YDS", "FUM", "LOST"]
      : ["WK", "OPP", "PROJ", "FPTS", "SNP%", "ATT", "YD", "YPC", "TD", "TAR", "REC", "YD", "Y/T", "Y/R", "TD", "FUM", "LOST", "KR", "KYD", "PR", "SP TD"];
    const groups = isQb
      ? [["", 2], ["FANTASY", 2], ["", 1], ["PASS", 5], ["RUSHING", 4], ["SACKED", 2], ["FUMBLE", 2]]
      : [["", 2], ["FANTASY", 2], ["", 1], ["RUSHING", 4], ["RECEIVING", 5], ["FUMBLE", 2], ["RETURNING", 5]];
    const cells = (g) => {
      const p = played(g);
      const common = [
        el("td", { text: g.wk }),
        el("td", { class: g.inj ? "inj" : "", title: g.inj || null }, g.opp || "BYE"),
        el("td", { class: "num", text: dash(g.proj) }), el("td", { class: "num strong", text: dash(g.fpts) }),
        el("td", { class: "num", text: g.snap === null || g.snap === undefined ? "–" : g.snap + "%" }),
      ];
      if (isQb) {
        return [...common,
          el("td", { class: "num", text: dash(g.pa) }), el("td", { class: "num", text: dash(g.pc) }), el("td", { class: "num", text: dash(g.py) }),
          el("td", { class: "num", text: dash(g.pt) }), el("td", { class: "num", text: dash(g.pi) }),
          el("td", { class: "num", text: dash(g.ra) }), el("td", { class: "num", text: dash(g.ry) }),
          el("td", { class: "num", text: p ? per(g.ry, g.ra) : "–" }), el("td", { class: "num", text: dash(g.rt) }),
          el("td", { class: "num", text: dash(g.sk) }), el("td", { class: "num", text: dash(g.sky) }),
          el("td", { class: "num", text: dash(g.fm) }), el("td", { class: "num", text: dash(g.fl) })];
      }
      return [...common,
        el("td", { class: "num", text: dash(g.ra) }), el("td", { class: "num", text: dash(g.ry) }),
        el("td", { class: "num", text: p ? per(g.ry, g.ra) : "–" }), el("td", { class: "num", text: dash(g.rt) }),
        el("td", { class: "num", text: dash(g.tg) }), el("td", { class: "num", text: dash(g.rc) }), el("td", { class: "num", text: dash(g.cy) }),
        el("td", { class: "num", text: p ? per(g.cy, g.tg) : "–" }), el("td", { class: "num", text: p ? per(g.cy, g.rc) : "–" }),
        el("td", { class: "num", text: dash(g.ct) }),
        el("td", { class: "num", text: dash(g.fm) }), el("td", { class: "num", text: dash(g.fl) }),
        el("td", { class: "num", text: dash(g.kr) }), el("td", { class: "num", text: dash(g.kyd) }), el("td", { class: "num", text: dash(g.pr) }), el("td", { class: "num", text: dash(g.spt) })];
    };
    return el("div", { class: "table-wrap" }, el("table", { class: "weekly-table" },
      el("thead", {},
        el("tr", {}, groups.map(([g, span]) => el("th", { colspan: String(span), class: g ? "grp" : "" }, g || ""))),
        el("tr", {}, head.map((h) => el("th", { text: h })))),
      el("tbody", {}, rows.map((g) => el("tr", { class: played(g) ? "" : "future" }, cells(g))))));
  }
  /* Points scored each week (bars) against what he is projected for in the weeks left (dashed line). */
  function weekChart(rows, pos) {
    const W = 500, H = 170, L = 26, B = 22, T = 8;
    const top = Math.max(10, ...rows.map((g) => Math.max(g.fpts || 0, g.proj || 0))) * 1.05, step = (W - L) / rows.length;
    const y = (v) => T + (H - T - B) * (1 - Math.max(0, v) / top);
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Fantasy points by week. The full table is below." });
    const tickStep = top > 32 ? 20 : top > 16 ? 10 : 5;
    for (let v = tickStep; v < top; v += tickStep) svg.append(svgEl("line", { class: "grid", x1: L, x2: W, y1: y(v), y2: y(v) }), svgEl("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" }, String(v)));
    const read = el("p", { class: "wk-read muted", role: "status", text: "Tap or hover a week for details." });
    rows.forEach((g, i) => {
      const x = L + i * step, has = g.fpts !== null && g.fpts !== undefined, w = Math.min(18, step - 4), bx = x + (step - w) / 2;
      if (has && g.fpts > 0) {
        const t = y(g.fpts), r = Math.min(4, (y(0) - t) / 2);
        svg.append(svgEl("path", { class: "bar", d: `M${bx} ${y(0)}V${t + r}Q${bx} ${t} ${bx + r} ${t}H${bx + w - r}Q${bx + w} ${t} ${bx + w} ${t + r}V${y(0)}Z` }));
      } else if (!has && g.proj && g.wk >= WEEK) svg.append(svgEl("line", { class: "proj", x1: x + 1, x2: x + step - 1, y1: y(g.proj), y2: y(g.proj) }));
      svg.append(svgEl("text", { x: x + step / 2, y: H - 6, "text-anchor": "middle" }, String(g.wk)));
      const say = () => { read.textContent = `Week ${g.wk}${g.opp ? " vs " + g.opp : ", bye"}: ${has ? fmt(g.fpts) + " points" : !g.opp ? "no game" : g.wk >= WEEK && g.proj ? "projected " + fmt(g.proj) : "did not play"}${g.inj ? `. ${g.inj}` : ""}`; };
      const hit = svgEl("rect", { class: "hit", x, y: T, width: step, height: H - T });
      ["mouseenter", "click"].forEach((ev) => hit.addEventListener(ev, say));
      svg.append(hit);
    });
    svg.append(svgEl("line", { class: "base", x1: L, x2: W, y1: y(0), y2: y(0) }));
    return el("div", { class: "wk-chart p-" + pos }, el("div", { class: "legend" }, el("span", {}, el("i", { class: "sw" }), "Scored"), el("span", {}, el("i", { class: "dash" }), "Projected")), svg, read);
  }
  const ownerOf = (id) => state.teams.find((t) => t.players.includes(id));
  function renderPlayerPanel(id) {
    const p = state.values[id], body = clear($("#player-modal-body"));
    const r = state.ranks[id], wr = state.weekRanks[id], owner = ownerOf(id), tier = state.tiers[id];
    document.querySelector("#player-modal .modal-box").className = "modal-box p-" + p.pos;
    const why = [contextText(p), injuryText(p), practiceText(p), roleText(p),
      p.opp && p.mu !== null && p.mu !== undefined ? `Matchup: ${p.opp} is ${p.mu}/100 for ${p.pos}s (100 = easiest defense).` : null,
      p.xp ? `Experts see him ${fmt(Math.abs(p.xp))} points ${p.xp > 0 ? "higher" : "lower"} than our own numbers; the projection is a mix of both.` : null,
      sampleText(p), nearReplacement(p) ? replText(p) : null].filter(Boolean);
    const figure = (v, l) => el("div", {}, el("b", { text: v }), el("span", { text: l }));
    const weekSlot = el("div", {}, el("p", { class: "muted", text: "Loading weeks…" }));
    body.append(
      el("div", { class: "pc-head" }, el("h2", { id: "pc-name", text: p.name }),
        el("div", { class: "line" }, posBlock(p.pos), el("span", { text: p.team || "No team" }), statusTag(p), matchupBadge(p),
          state.teams.length ? el("span", { class: "muted small", text: owner ? `On ${owner.name}` : "Free agent" }) : null)),
      el("div", { class: "figures" },
        figure(fmt(p.ppg), "points projected if he plays"),
        figure(FF.posLabel(p.pos, wr.pos), `this week, ${fmt(p.now, 0)} value`),
        figure(FF.posLabel(p.pos, r.pos), `rest of season, ${fmt(p.value, 0)} value${tier ? `, tier ${tier}` : ""}`)),
      el("section", { class: "pc-sec" }, el("h3", { text: "Why this projection" }), el("ul", { class: "reasons" }, why.map((t) => el("li", { text: t })))),
      el("section", { class: "pc-sec" }, el("h3", { text: "Points by week" }), weekSlot),
      el("section", { class: "pc-sec" }, el("h3", { text: "Your adjustment" }),
        el("div", { class: "adj-row" }, el("input", { class: "adj", id: "pc-adj", type: "number", step: "0.5", "aria-label": "Points per game to add or subtract", placeholder: "0",
          value: state.adj.players[id] === undefined ? "" : String(state.adj.players[id]), onchange: (e) => { setAdj(id, parseFloat(e.target.value)); renderPlayerPanel(id); $("#pc-adj").focus(); } }),
        el("span", { class: "muted small", text: "points per game, for example 2 or -1.5. Changes his value everywhere on this site." }))));
    ensureWeeklyData().then((weeks) => {
      const rows = weeks[id];
      clear(weekSlot);
      if (!rows || !rows.length) { weekSlot.append(el("p", { class: "muted", text: "No weekly history for this player yet." })); return; }
      weekSlot.append(weekChart(rows, p.pos), el("details", { class: "more" }, el("summary", { text: "Full stats by week" }), weeklyTable(rows, p.pos),
        el("p", { class: "muted small", text: "Projected points assume he plays. They change with teammates who are out or coming back, not with the opponent." })));
    });
  }
  let panelFocus = null, panelPushed = false;
  function openPlayerCard(id) {
    if (!state.values[id]) return;
    const open = !!state.route.player;
    navigate({ ...state.route, player: id }, open);
    if (!open) panelPushed = true;
  }
  function closePlayerCard() {
    const back = panelPushed;
    panelPushed = false;
    const r = { ...state.route, player: null };
    if (back) { applyRoute(r); window.history.back(); } else navigate(r, true);
  }
  function showPanel(id) {
    const modal = $("#player-modal"), was = !modal.classList.contains("hidden");
    const outside = [document.querySelector(".topbar"), $("#main"), document.querySelector("footer")];
    if (!id) {
      if (!was) return;
      modal.classList.add("hidden"); document.body.style.overflow = "";
      outside.forEach((n) => { n.inert = false; });
      if (panelFocus && panelFocus.isConnected) panelFocus.focus();
      panelFocus = null;
      return;
    }
    if (!was) panelFocus = document.activeElement;
    renderPlayerPanel(id);
    modal.classList.remove("hidden"); document.body.style.overflow = "hidden";
    outside.forEach((n) => { n.inert = true; });
    document.querySelector("#player-modal .modal-box").scrollTop = 0;
    $("#player-modal-close").focus();
  }
  function wirePlayerCard() {
    $("#player-modal").addEventListener("click", (e) => { if (e.target.id === "player-modal") closePlayerCard(); });
    $("#player-modal-close").addEventListener("click", closePlayerCard);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.route.player) closePlayerCard(); });
  }
  const nameLink = (id, text) => el("button", { class: "link", onclick: () => openPlayerCard(id), text: text || (state.values[id] && state.values[id].name) || id });

  // small green/amber/red chip for a power delta, so "who gains, who loses" reads at a glance
  function deltaChip(value, labelText) {
    const cls = value > 0.3 ? "good" : value < -0.3 ? "bad" : "mid";
    const arrow = value > 0.3 ? "▲" : value < -0.3 ? "▼" : "•";
    return el("span", { class: "delta-chip " + cls },
      el("span", { class: "dc-label", text: labelText }), el("span", { class: "dc-val", text: `${arrow} ${signed(value)}` }));
  }
  function deltaBar(myDelta, theirDelta) {
    return el("div", { class: "delta-row" }, deltaChip(myDelta, "You"), deltaChip(theirDelta, "Them"));
  }

  // ------------------------------------------------------------------ status / header
  function setStatus(msg, kind) {
    const s = $("#status");
    s.textContent = msg || "";
    s.className = "status" + (kind ? " " + kind : "");
  }
  function renderHeader() {
    const l = state.league, on = state.teams.length > 0;
    $("#asof").textContent = `Projections for week ${WEEK} of ${DATA.as_of.season}. PPR, ${l.teams} teams, ` +
      `${l.slots.join(", ")}, ${l.bench} bench, ${l.ir} IR.`;
    const btn = $("#league-btn"), needsTeam = on && !myTeam();
    btn.textContent = on ? state.leagueName : state.restoring ? "Loading league" : "Connect league";
    btn.title = on ? "Change league" : "";
    $("#connect-title").textContent = on ? `Connected to ${state.leagueName}` : "Connect your Sleeper league";
    $("#connect-sub").classList.toggle("hidden", on);
    $("#disconnect-btn").classList.toggle("hidden", !on);
    $("#me-row").classList.toggle("hidden", !needsTeam);
    const me = clear($("#me-list"));
    if (needsTeam) state.teams.forEach((t) => me.append(el("button", { text: t.name, onclick: () => setMyTeam(t.rosterId) })));
    const show = state.connectOpen || needsTeam || (!on && !state.restoring && !!state.route && state.route.page === "team");
    $("#connect").classList.toggle("hidden", !show);
    btn.setAttribute("aria-expanded", String(show));
  }
  const myTeam = () => state.teams.find((t) => t.isMe) || null;
  function setMyTeam(id) {
    state.teams.forEach((t) => { t.isMe = String(t.rosterId) === String(id); });
    store.set("ff_team", String(id));
    state.connectOpen = false; setStatus("");
    resetTrade(); renderAll();
  }
  function disconnect() {
    ["ff_league", "ff_team"].forEach((k) => store.set(k, null));
    Object.assign(state, { league: { ...DATA.default_league }, leagueName: null, teams: [], user: null, sim: null, connectOpen: false });
    state.finder = { focus: [], results: null };
    renderWarnings([]); setStatus("League disconnected.");
    clear($("#finder-results")); $("#league-row").classList.add("hidden");
    resetTrade(); recompute(); renderAll();
  }
  function renderWarnings(list) {
    const ul = clear($("#warnings"));
    list.forEach((w) => ul.append(el("li", { text: w })));
  }

  // ------------------------------------------------------------------ Sleeper connection
  async function findLeagues() {
    const username = $("#username").value.trim();
    const season = Number($("#season").value) || DATA.as_of.season;
    if (!username) return setStatus("Type your Sleeper username first.", "error");
    setStatus("Looking up your leagues…");
    try {
      const user = await api.getUser(username);
      const leagues = await api.getLeagues(user.user_id, season);
      state.user = user;
      state.leagues = leagues || [];
      store.set("ff_username", username); store.set("ff_user_id", user.user_id);
      if (!state.leagues.length) return setStatus(`No NFL leagues found for ${user.display_name || username} in ${season}.`, "error");
      if (state.leagues.length === 1) { await loadLeague(state.leagues[0].league_id); return; }
      const list = clear($("#league-list"));
      state.leagues.forEach((l) => list.append(el("button", { onclick: () => loadLeague(l.league_id), text: `${l.name} (${l.total_rosters} teams)` })));
      $("#league-row").classList.remove("hidden");
      setStatus("");
    } catch (e) {
      setStatus(e.message, "error");
    }
  }

  async function loadLeague(leagueId) {
    if (!leagueId) return setStatus("Type a league ID first.", "error");
    setStatus("Loading league…");
    try {
      const { league, rosters, users } = await api.loadLeague(leagueId);
      const parsed = FF.parseLeague(league, MODEL, DATA.default_league);
      state.league = parsed.league;
      state.leagueName = league.name;
      state.teams = FF.buildTeams(rosters, users, state.user ? state.user.user_id : store.get("ff_user_id"));
      if (store.get("ff_league") !== String(leagueId)) store.set("ff_team", null);
      store.set("ff_league", String(leagueId));
      const mine = store.get("ff_team");
      if (mine && !myTeam()) state.teams.forEach((t) => { t.isMe = String(t.rosterId) === mine; });
      state.restoring = false; state.connectOpen = parsed.warnings.length > 0;
      $("#league-row").classList.add("hidden"); clear($("#finder-results"));
      state.finder = { focus: [], results: null };
      recompute();
      renderWarnings(parsed.warnings);
      state.sim = null;
      resetTrade();
      renderAll();
      setStatus(`Loaded "${league.name}" (${state.teams.length} teams).`, "ok");
    } catch (e) {
      state.restoring = false; state.connectOpen = true; renderHeader(); renderHome();
      setStatus(e.message, "error");
    }
  }

  // ------------------------------------------------------------------ power rankings
  function lineupView(r) {
    const labels = FF.slotLabels(state.league.slots);
    const rows = r.lineup.map((x, i) => el("tr", {},
      el("td", {}, el("span", { class: "slot", text: labels[i] })),
      x.player
        ? [el("td", {}, nameLink(x.player.id), el("span", { class: "muted small", text: ` ${x.player.pos}${x.player.team ? " " + x.player.team : ""}` })),
           el("td", { class: "num", text: fmt(x.player.ppg) + " ppg" }),
           el("td", {}, statusTag(x.player), " ", matchupBadge(x.player))]
        : [el("td", { class: "muted", text: "empty (waiver replacement assumed)" }), el("td"), el("td")]));
    const simple = (title, list) => list.length ? [
      el("div", { class: "section-label", text: title }),
      el("table", { class: "lineup-table" }, el("tbody", {}, list.map((p) => el("tr", {},
        el("td", {}, nameLink(p.id), el("span", { class: "muted small", text: ` ${p.pos}${p.team ? " " + p.team : ""}` })), el("td", { class: "num", text: fmt(p.ppg) + " ppg" }),
        el("td", {}, statusTag(p), " ", matchupBadge(p)))))),
    ] : [];
    return el("div", {},
      el("div", { class: "section-label", text: "Starting lineup (expected)" }),
      el("table", { class: "lineup-table" }, el("tbody", {}, rows)),
      simple(`Bench (${r.bench.length}/${state.league.bench})`, r.bench),
      simple(`IR (${r.ir.length}/${state.league.ir})`, r.ir),
      simple("Taxi", r.taxi));
  }

  function renderPower() {
    const root = clear($("#tab-power"));
    const card = el("div", { class: "card" });
    root.append(card);
    if (!state.teams.length) {
      card.append(el("p", { text: "Connect a Sleeper league to rank every team by lineup strength and depth." }), connectButton());
      return;
    }
    const ranked = FF.powerRankings(state.teams, state.values, state.ctx);
    const table = el("table", { class: "power-table" });
    table.append(el("thead", {}, el("tr", {}, ...[["#", "num"], ["Team", ""], ["Lineup", "num wide-only"], ["Depth", "num wide-only"], ["Power", "num"]].map(([h, c]) => el("th", { class: c, text: h })))));
    const body = el("tbody");
    ranked.forEach((r) => {
      const detail = el("tr", { class: "detail hidden" }, el("td", { colspan: "5" }, lineupView(r)));
      const btn = el("button", { class: "link", "aria-expanded": "false", text: r.team.name });
      const row = el("tr", { class: "clickable" + (r.team.isMe ? " me" : ""), onclick: () => btn.setAttribute("aria-expanded", String(!detail.classList.toggle("hidden"))) },
        el("td", { class: "num", text: r.rank }),
        el("td", {}, el("div", { class: "who" }, el("span", { class: "line" }, btn, r.team.isMe ? el("span", { class: "badge", text: "You" }) : null,
          r.team.owner && r.team.owner !== r.team.name ? el("span", { class: "sub", text: r.team.owner }) : null),
        r.topPlayer ? el("span", { class: "sub", text: `Best player: ${r.topPlayer}` }) : null)),
        el("td", { class: "num wide-only", text: fmt(r.startersPpg) }),
        el("td", { class: "num wide-only", text: fmt(r.depth) }),
        el("td", { class: "num" }, el("span", { class: "big", text: fmt(r.power) })));
      body.append(row, detail);
    });
    table.append(body);
    card.append(el("p", { class: "muted", text: "Points each team can expect in a normal week. Choose a team to see its lineup." }), el("div", { class: "table-wrap" }, table),
      el("details", { class: "more" }, el("summary", { text: "How power works" }),
        el("p", { text: "Power is the expected points of the best lineup (flex, K and DEF included) plus depth. Hurt players count only for the games they should play. Depth counts as much as the starters are likely to miss games, so a thin team with great starters is not punished. IR and taxi players do not use bench spots." })));
  }

  // ------------------------------------------------------------------ trade-chain simulation
  function startSim() {
    state.sim = {
      rosters: Object.fromEntries(state.teams.map((t) => [String(t.rosterId), { players: t.players.slice(), reserve: t.reserve.slice(), taxi: t.taxi.slice() }])),
      log: [], meId: state.trade.meId,
    };
    state.sim.baseline = FF.teamPower(activeRoster(state.sim.meId).players, state.values, state.ctx, activeRoster(state.sim.meId).reserve, activeRoster(state.sim.meId).taxi).power;
    renderTradeTeams(); renderTradeSides(); renderTradeResult();
  }
  function endSim() {
    state.sim = null;
    renderTradeTeams(); renderTradeSides(); renderTradeResult();
  }
  function applySimTrade(full) {
    const { meId, partnerId, give, get } = state.trade;
    state.sim.rosters = FF.applyTrade(state.sim.rosters, meId, partnerId, give, get, state.ctx);
    state.sim.log.push({ partner: teamById(partnerId).name, give: give.slice(), get: get.slice(), delta: full.you.deltaPower });
    state.trade.give = []; state.trade.get = [];
    renderTradeSides(); renderTradeResult();
  }
  function simPanel() {
    if (!state.sim) {
      if (state.teams.length < 2) return null;
      return el("details", { class: "card more sim" }, el("summary", { text: "Try several trades in a row" }),
        el("p", { text: "Each trade you apply stays on the rosters, and the next one starts from there, with any team. Nothing changes in Sleeper." }),
        el("button", { text: "Start simulation", onclick: startSim }));
    }
    const me = activeRoster(state.sim.meId);
    const cum = FF.teamPower(me.players, state.values, state.ctx, me.reserve, me.taxi).power - state.sim.baseline, n = state.sim.log.length;
    const names = (ids) => listNames(ids.map((id) => (state.values[id] ? state.values[id].name : id)));
    return el("div", { class: "card sim-on" },
      el("div", { class: "sheet-head" }, el("h2", { text: "Simulation" }), el("button", { text: "End simulation", onclick: endSim })),
      el("p", {}, `${n} ${n === 1 ? "trade" : "trades"} applied for ${teamById(state.sim.meId).name}: `, deltaChip(cum, ""), " points a week."),
      n ? el("ol", { class: "sim-log" }, state.sim.log.map((l) => el("li", {}, `With ${l.partner}: you give ${names(l.give)} and get ${names(l.get)}. `, deltaChip(l.delta, "")))) : null);
  }

  // ------------------------------------------------------------------ trade calculator
  function resetTrade() {
    const me = state.teams.find((t) => t.isMe) || state.teams[0];
    const partner = state.teams.find((t) => me && t.rosterId !== me.rosterId);
    state.trade = { meId: me ? String(me.rosterId) : null, partnerId: partner ? String(partner.rosterId) : null, give: [], get: [] };
  }

  function renderTradeTeams() {
    const has = state.teams.length > 1;
    $("#trade-teams").classList.toggle("hidden", !has);
    if (!has) return;
    const me = clear($("#me-select"));
    state.teams.forEach((t) => me.append(el("option", { value: String(t.rosterId), text: t.name })));
    me.value = state.trade.meId;
    me.disabled = !!state.sim; // locked mid-simulation so the running total stays about one team
    fillPartners();
  }
  function fillPartners() {
    const sel = clear($("#partner-select"));
    state.teams.filter((t) => String(t.rosterId) !== state.trade.meId)
      .forEach((t) => sel.append(el("option", { value: String(t.rosterId), text: t.name })));
    sel.value = state.trade.partnerId;
  }

  const labelToId = new Map();
  function renderPlayerOptions() {
    const list = clear($("#player-options"));
    labelToId.clear();
    Object.entries(state.values).sort((a, b) => b[1].value - a[1].value).forEach(([id, p]) => {
      let l = label(p);
      if (labelToId.has(l)) l += ` #${id}`;
      labelToId.set(l, id);
      list.append(el("option", { value: l }));
    });
  }

  function toggle(side, id) {
    const arr = state.trade[side];
    const i = arr.indexOf(id);
    if (i >= 0) arr.splice(i, 1); else arr.push(id);
    const top = { give: $("#give-roster").scrollTop, get: $("#get-roster").scrollTop };
    renderTradeSides();
    Object.entries(top).forEach(([s, y]) => { $(`#${s}-roster`).scrollTop = y; }); // the list is redrawn: keep the reader's place
    const again = document.querySelector(`#${side}-roster [data-id="${id}"]`);
    if (again) again.focus({ preventScroll: true });
    renderTradeResult();
  }

  function renderSide(side, teamId) {
    const arr = state.trade[side];
    const chips = clear($(`#${side}-chips`));
    arr.forEach((id) => {
      const p = state.values[id];
      chips.append(el("span", { class: "chip" }, p ? `${p.name} (${p.pos}) ${fmt(p.ppg)} ppg` : id, el("button", { title: "Remove", onclick: () => toggle(side, id), text: "×" })));
    });
    const list = clear($(`#${side}-roster`));
    const team = teamId ? activeRoster(teamId) : null;
    if (!team) return;
    const inSlot = (id) => (team.reserve.includes(id) ? " (IR)" : team.taxi.includes(id) ? " (taxi)" : "");
    team.players.filter((id) => state.values[id])
      .sort((a, b) => state.values[b].value - state.values[a].value)
      .forEach((id) => {
        const p = state.values[id];
        list.append(el("button", { class: arr.includes(id) ? "on" : "", "aria-pressed": String(arr.includes(id)), "data-id": id, onclick: () => toggle(side, id) },
          el("span", { class: "line" }, posBlock(p.pos), el("span", { text: p.name + inSlot(id) })), el("span", { class: "muted", title: "Value over the rest of the season", text: fmt(p.value, 0) })));
      });
  }
  function renderTradeSides() {
    renderSide("give", state.trade.meId);
    renderSide("get", state.trade.partnerId);
  }

  function contextCard(title, ids) {
    if (!ids.length) return null;
    return el("div", {}, el("div", { class: "section-label", text: title }), ids.map((id) => {
      const p = state.values[id];
      if (!p) return null;
      const adj = state.adj.players[id];
      return el("div", { class: "proposal" },
        el("div", { class: "head" }, nameLink(id), " ", el("span", { class: "muted", text: `${p.pos} ${p.team || ""}` }), " ", statusTag(p), " ", matchupBadge(p)),
        el("div", {}, rankBadges(id)),
        el("div", { class: "ctx", text: `Projection ${fmt(p.ppg)} ppg over ${fmt(p.exp_games)} expected games (${Math.round(p.avail * 100)}% availability): ${fmt(p.value, 0)} value (${fmt(p.now, 0)} this week)` }),
        contextText(p) ? el("div", { class: "ctx", text: contextText(p) }) : null,
        roleText(p) ? el("div", { class: "ctx", text: roleText(p) }) : null,
        el("div", { class: "ctx", text: practiceText(p) }),
        injuryText(p) ? el("div", { class: "ctx", text: injuryText(p) }) : null,
        sampleText(p) ? el("div", { class: "ctx", text: sampleText(p) }) : null,
        el("label", { class: "small" }, "Your adjustment (ppg) ",
          el("input", { class: "adj", type: "number", step: "0.5", value: adj === undefined ? "" : String(adj), placeholder: "0",
            onchange: (e) => setAdj(id, parseFloat(e.target.value)) })));
    }));
  }

  function leagueRankPair(give, get) {
    const teamsForRanks = state.teams.map((t) => { const r = activeRoster(t.rosterId); return { rosterId: t.rosterId, players: r.players, reserve: r.reserve, taxi: r.taxi }; });
    const afterTeams = teamsForRanks.map((t) => {
      if (String(t.rosterId) === String(state.trade.meId)) return { ...t, players: t.players.filter((id) => !give.includes(id)).concat(get) };
      if (String(t.rosterId) === String(state.trade.partnerId)) return { ...t, players: t.players.filter((id) => !get.includes(id)).concat(give) };
      return t;
    });
    const before = FF.leagueRanks(teamsForRanks, state.values, state.ctx, state.trade.meId);
    const after = FF.leagueRanks(afterTeams, state.values, state.ctx, state.trade.meId);
    return before && after ? { before, after } : null;
  }
  function rankTable(pair) {
    if (!pair) return null;
    const { before, after } = pair;
    return el("table", { class: "rank-table" },
      el("thead", {}, el("tr", {}, el("th", { text: "Your rank in the league" }), el("th", { class: "num", text: "Now" }), el("th", { class: "num", text: "After" }))),
      el("tbody", {}, Object.keys(before).map((k) => el("tr", {}, el("td", { text: k === "League" ? "Overall" : k }), el("td", { class: "num", text: FF.ordinal(before[k]) }),
        el("td", { class: "num " + (after[k] < before[k] ? "better" : after[k] > before[k] ? "worse" : "") },
          `${after[k] < before[k] ? "▲ " : after[k] > before[k] ? "▼ " : ""}${FF.ordinal(after[k])}`)))));
  }

  const EDGE_LABEL = { you: "Favors you", them: "Favors them", even: "Even" };
  const ANGLE_TITLE = { best: "Best player", ros: "Schedule left", range: "Week-to-week scores", position: "Your rank by position", lineup: "Your lineup", byes: "Bye weeks" };
  /* The answer first: accept or decline, what it does to both lineups, and the main reason. Everything else is folded below.
     Schedule and weekly data load lazily; the card is repainted once they arrive. */
  function answerCard(give, get, base, full) {
    const host = el("section", { class: "card answer" });
    const paint = (ros, weeks) => {
      const pair = full ? leagueRankPair(give, get) : null;
      const bd = FF.tradeBreakdown({
        give, get, values: state.values, ranks: state.ranks, ros: ros && ros.overall ? ros : null, weeks: weeks && Object.keys(weeks).length ? weeks : null,
        full, rankBefore: pair && pair.before, rankAfter: pair && pair.after, repl: state.repl,
      });
      const open = new Set([...host.querySelectorAll("details[open]")].map((d) => d.dataset.key));
      const fold = (key, title, ...kids) => el("details", { class: "fold", "data-key": key, open: open.has(key) }, el("summary", { text: title }), ...kids);
      const head = FF.tradeHeadline(bd.label, base.fairness, full ? full.you.deltaPower : null), tone = head.tone;
      const reason = bd.take.replace(bd.label + ". ", "").replace(/ Your starting lineup projects \S+ pts per week[;.]/, "").replace("ros schedule", "schedule left").replace(/Counterweight: (\w)/, (m, c) => c.toUpperCase());
      const change = (name, s) => el("tr", {}, el("td", { text: name }), el("td", { class: "num", text: fmt(s.before) }), el("td", { class: "num", text: fmt(s.after) }), el("td", { class: "num" }, deltaChip(s.deltaPower, "")));
      clear(host).append(
        el("p", { class: "verdict " + tone, text: head.text }),
        full ? el("table", { class: "effect" },
          el("thead", {}, el("tr", {}, el("th", { text: "Points a week" }), el("th", { class: "num", text: "Now" }), el("th", { class: "num", text: "After" }), el("th", { class: "num", text: "Change" }))),
          el("tbody", {}, change("You", full.you), change("Them", full.them))) : "",
        el("p", { class: "deal" }, "You give ", el("b", { class: "give-value", text: fmt(base.giveValue) }), " in value and get ", el("b", { text: fmt(base.getValue) }), "."),
        el("p", { text: reason }),
        bd.flips && Math.abs(base.fairness) > 0.1 ? el("p", { class: "muted", text: bd.flips.replace(/^The value call/, "The value side").replace("replacement level", "the level of a free agent") }) : "",
        full && get.length > give.length ? el("p", { text: `You get ${get.length - give.length} more than you send, so you would have to drop someone.` }) : "",
        full && state.sim ? el("button", { class: "primary", text: "Apply this trade to the simulation", onclick: () => applySimTrade(full) }) : "",
        fold("why", "Every angle", ...bd.sections.map((x) => el("div", { class: "angle" }, el("div", { class: "sheet-head" }, el("h3", { text: ANGLE_TITLE[x.key] || x.title }), el("span", { class: "edge " + x.edge, text: EDGE_LABEL[x.edge] })), el("p", { text: x.text })))),
        pair ? fold("rank", "Your rank by position", rankTable(pair)) : "",
        fold("players", "The players", contextCard("You give", give), contextCard("You get", get)),
        fold("how", "How this is decided", el("p", { text: "The answer weighs two things. Value is what each player is worth on any roster over the rest of the season. Points a week is what your real lineup gains or loses, flex included. A third running back is worth little to a team that already starts two good ones." }),
          el("p", { text: "The numbers cannot know about everything. If you see something they miss, adjust a player above and the answer updates." })));
      paintTradeBar(head.text, tone, full);
    };
    paint(state.ros.data, state.weeks);
    if (!state.ros.data || !state.weeks) Promise.all([ensureRosData(), ensureWeeklyData()]).then(([ros, weeks]) => { if (host.isConnected) paint(ros, weeks); });
    return host;
  }
  /* Phones: the answer stays in sight while you pick players. */
  function paintTradeBar(label, tone, full) {
    const bar = clear($("#trade-bar"));
    bar.classList.toggle("hidden", !label);
    if (!label) return;
    bar.append(el("span", {}, el("b", { class: "edge " + (tone === "good" ? "you" : tone === "bad" ? "them" : ""), text: label }), full ? el("span", { class: "sub", text: `${signed(full.you.deltaPower)} points a week` }) : ""),
      el("button", { class: "primary", text: "See why", onclick: () => { $("#trade-result").scrollIntoView({ block: "start" }); $("#trade-result").focus({ preventScroll: true }); } }));
  }

  function renderTradeResult() {
    const kept = new Set([...document.querySelectorAll("#trade-result details[open]")].map((d) => d.dataset.key).filter(Boolean));
    const root = clear($("#trade-result")), connected = state.teams.length > 1;
    const { give, get } = state.trade;
    $("#trade-hint").textContent = connected ? "Choose players from both rosters." : "Add players by name. Connect your league to also see how each lineup changes.";
    paintTradeBar(null);
    if (state.sim) root.append(simPanel());
    if (!give.length || !get.length) {
      const none = !give.length && !get.length;
      root.append(el("section", { class: "card answer wait" }, el("p", { class: "verdict even", text: none ? "Is it a good trade?" : give.length ? "Now choose who you get" : "Now choose who you give" }),
        el("p", { class: "muted", text: "The answer appears here as soon as both sides have a player." })));
    } else {
      let full = null, note = null;
      const me = activeRoster(state.trade.meId), them = activeRoster(state.trade.partnerId);
      if (me && them) {
        try { full = FF.evaluateTrade(me, them, give, get, state.values, state.ctx); }
        catch (e) { note = `${e.message}. Showing player values only.`; }
      }
      if (note) root.append(el("p", { class: "status error", text: note }));
      const card = answerCard(give, get, full || FF.evaluateValue(give, get, state.values), full);
      card.querySelectorAll("details").forEach((d) => { if (kept.has(d.dataset.key)) d.open = true; });
      root.append(card);
    }
    const sim = !state.sim && simPanel();
    if (sim) root.append(sim);
  }

  function wireSearch(side) {
    const input = $(`#${side}-input`);
    const tryAdd = () => {
      const id = labelToId.get(input.value);
      if (!id) return;
      if (!state.trade[side].includes(id)) state.trade[side].push(id);
      input.value = "";
      renderTradeSides();
      renderTradeResult();
    };
    input.addEventListener("input", tryAdd);
    input.addEventListener("change", tryAdd);
  }

  // ------------------------------------------------------------------ trade finder
  function renderFinderSetup() {
    const has = state.teams.length > 1;
    const sel = $("#finder-team");
    const prev = sel.value;
    clear(sel);
    state.teams.forEach((t) => sel.append(el("option", { value: String(t.rosterId), text: t.name })));
    if (has) sel.value = state.teams.some((t) => String(t.rosterId) === prev) ? prev : state.trade.meId;
    const box = clear($("#finder-focus"));
    box.append(el("button", { class: state.finder.focus.length ? "" : "active", "aria-pressed": String(!state.finder.focus.length), text: "Any", onclick: () => { state.finder.focus = []; renderFinderSetup(); runFinder(); } }));
    ["QB", "RB", "WR", "TE"].forEach((pos) => box.append(el("button", {
      class: state.finder.focus.includes(pos) ? "active" : "", text: pos,
      "aria-pressed": String(state.finder.focus.includes(pos)),
      onclick: () => { const f = state.finder.focus; const i = f.indexOf(pos); if (i >= 0) f.splice(i, 1); else f.push(pos); renderFinderSetup(); runFinder(); },
    })));
    const needs = clear($("#finder-needs"));
    if (!has) { needs.append(el("p", { text: "Connect a Sleeper league to find trades." }), connectButton()); return; }
    const rows = FF.teamNeeds(state.teams, state.values, state.ctx, sel.value);
    needs.append(el("p", { class: "muted small", text: "Your rank at each position, weakest first" }),
      ...rows.map((n, i) => el("span", { class: "need" + (i < 2 ? " weak" : "") },
        el("b", { text: n.group }), `${FF.ordinal(n.rank)} of ${n.of}`)));
  }

  function runFinder() {
    const root = clear($("#finder-results"));
    if (state.teams.length < 2) return;
    const meId = $("#finder-team").value;
    const focus = state.finder.focus.length ? state.finder.focus : null;
    const results = FF.findTrades(state.teams, meId, state.values, state.ctx, { focus });
    const card = el("div", { class: "card" }, el("h2", { text: results.length ? "Trades that help you" : "No trades found" }));
    if (!results.length) {
      card.append(el("p", { text: focus ? `No fair trade for a ${listNames(focus)} improves your lineup by half a point a week. Choose Any to look at every position.` : "No fair trade improves your lineup by half a point a week without hurting the other team. Check a trade yourself, or adjust a player you see differently." }));
    } else {
      card.append(el("p", { class: "muted", text: "Fair on value, best first. Trades that help both teams rank higher, because they are easier to get accepted." }));
    }
    const people = (ids) => el("div", { class: "people" }, ids.map((id) => el("span", { class: "line" }, posBlock(state.values[id].pos), nameLink(id))));
    results.forEach((r) => {
      const thin = r.give.concat(r.get).map((id) => state.values[id]).filter((p) => p && p.g !== undefined && p.g !== null && p.g < 3);
      card.append(el("article", { class: "offer" },
        el("div", {}, el("span", { class: "muted small", text: "You give" }), people(r.give)),
        el("div", {}, el("span", { class: "muted small", text: `${r.partner.name} gives` }), people(r.get)),
        el("div", { class: "gain" }, deltaBar(r.myDelta, r.theirDelta), el("span", { class: "muted small", text: r.mutual ? "Points a week, helps both teams" : "Points a week" })),
        el("button", { text: "Check this trade", onclick: () => openInCalculator(meId, r) }),
        thin.length ? el("p", { class: "small neg", text: "Small sample: " + thin.map((p) => `${p.name} (${p.g} game${p.g === 1 ? "" : "s"})`).join(", ") }) : null));
    });
    root.append(card);
  }

  function openInCalculator(meId, r) {
    state.trade = { meId: String(meId), partnerId: String(r.partner.rosterId), give: r.give.slice(), get: r.get.slice() };
    renderTradeTeams(); renderTradeSides(); renderTradeResult();
    showTab("trade");
  }

  // ------------------------------------------------------------------ player values table
  const COLUMNS = [ // key, heading, number, extra class
    ["rank", "#", true, ""], ["pos_rank", "Rank", false, ""], ["name", "Player", false, ""], ["mu", "Opponent", false, "wide-only"],
    ["tier", "Tier", false, "wide-only"], ["ppg", "Points", true, ""], ["value", "Value", true, ""],
  ];
  const COLUMN_TITLE = { ppg: "Projected points if he plays (PPR)", value: "Points above a free-agent replacement", tier: "Players in the same tier are close in value (S is best)", pos_rank: "Rank at his position" };
  function renderPosFilter() {
    const box = clear($("#pos-filter"));
    ["ALL", "QB", "RB", "WR", "TE", "K", "DEF"].forEach((p) => box.append(el("button", {
      class: state.pos === p ? "active" : "", "aria-pressed": String(state.pos === p), text: p === "ALL" ? "All" : p, onclick: () => { state.pos = p; state.limit = 60; renderPosFilter(); renderValues(); },
    })));
  }
  function renderHorizon() {
    const box = clear($("#horizon"));
    [["week", "This week"], ["season", "Rest of season"]].forEach(([k, t]) => box.append(el("button", { "aria-pressed": String(state.horizon === k), text: t,
      onclick: () => { state.horizon = k; state.sort = { key: "rank", dir: 1 }; state.limit = 60; renderHorizon(); renderValues(); } })));
    $("#values-sub").textContent = state.horizon === "week" ? `Ranked by value in week ${WEEK} only.` : "Ranked by value over every game left. Trades use this one.";
  }
  function renderValues() {
    const week = state.horizon === "week", ranks = week ? state.weekRanks : state.ranks, tiers = week ? state.weekTiers : state.tiers;
    let rows = Object.entries(state.values).map(([id, p]) => ({
      ...p, id, value: week ? p.now : p.value, rank: ranks[id] ? ranks[id].overall : null, pos_rank: ranks[id] ? ranks[id].pos : null, tier: tiers[id] || null,
    }));
    if (state.pos !== "ALL") rows = rows.filter((r) => r.pos === state.pos);
    if (state.q) rows = rows.filter((r) => r.name.toLowerCase().includes(state.q.toLowerCase()));
    const { key, dir } = state.sort, tierOrder = "SABCDF";
    const val = (r) => (key === "tier" && r.tier ? tierOrder.indexOf(r.tier) : r[key]);
    rows.sort((a, b) => {
      const x = val(a), y = val(b);
      const byRank = (a.rank ?? 1e9) - (b.rank ?? 1e9); // ties (e.g. a block of 0-value players) keep the ranking order
      if (x === y) return byRank;
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      return (x > y ? 1 : -1) * dir;
    });
    const table = clear($("#values-table"));
    const sortBy = (k) => { state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : (["ppg", "value", "mu"].includes(k) ? -1 : 1) }; renderValues(); const b = table.querySelector(`[data-key="${k}"]`); if (b) b.focus(); };
    table.append(el("thead", {}, el("tr", {}, ...COLUMNS.map(([k, lab, num, cls]) =>
      el("th", { class: `sortable ${num ? "num" : ""} ${cls}`, "aria-sort": key === k ? (dir > 0 ? "ascending" : "descending") : null, title: COLUMN_TITLE[k] },
        el("button", { "data-key": k, onclick: () => sortBy(k), text: lab + (key === k ? (dir > 0 ? " ▲" : " ▼") : "") }))))));
    table.append(el("tbody", {}, rows.slice(0, state.limit).map((r) => el("tr", {},
      el("td", { class: "num muted", text: r.rank }), el("td", {}, posBlock(r.pos, FF.posLabel(r.pos, r.pos_rank))),
      el("td", {}, el("div", { class: "who" },
        el("span", { class: "line" }, nameLink(r.id), el("span", { class: "sub", text: r.team || "No team" }), statusTag(r), state.adj.players[r.id] ? el("span", { class: "tag", text: `yours ${signed(state.adj.players[r.id])}` }) : null),
        el("span", { class: "phone-only" }, matchupBadge(r)), whyLine(r))),
      el("td", { class: "wide-only" }, matchupBadge(r)),
      el("td", { class: "wide-only", text: r.tier || "" }),
      el("td", { class: "num", text: fmt(r.ppg) }),
      el("td", { class: "num" }, el("span", { class: "big", text: fmt(r.value, 0) })))),
    rows.length ? null : el("tr", {}, el("td", { colspan: "7", text: "No player matches. Check the spelling or choose another position." }))));
    const more = $("#values-more"), left = rows.length - state.limit;
    more.classList.toggle("hidden", left <= 0);
    more.textContent = `Show ${Math.min(60, left)} more players`;
    $("#matchup-note").textContent =
      `Opponent compares the fantasy points the week ${WEEK} defense allows to that position with every other defense. In our tests it predicted little, so use it to break ties.`;
  }

  // ------------------------------------------------------------------ my team (home)
  const connectButton = () => el("button", { class: "primary", text: "Connect league", onclick: () => { state.connectOpen = true; renderHeader(); $("#username").focus(); } });
  /* Everybody whose projection rises this week because a teammate is out. */
  function risers(limit) {
    return Object.entries(state.values).filter(([, p]) => p.ctx && p.ctx.d >= 1 && p.now > 0 && p.status !== "IR" && p.status !== "Out")
      .sort((a, b) => b[1].ctx.d - a[1].ctx.d).slice(0, limit).map(([id, p]) => ({ id, ...p }));
  }
  function risersCard(limit) {
    const list = risers(limit), me = myTeam();
    return el("section", { class: "card" }, el("div", { class: "sheet-head" }, el("h2", { text: "Moving up this week" })),
      list.length ? el("ul", { class: "notes" }, list.map((p) => {
        const o = ownerOf(p.id);
        return el("li", {}, posBlock(p.pos, FF.posLabel(p.pos, state.nowRanks[p.id])), el("div", { class: "who" }, el("span", { class: "line" }, nameLink(p.id), el("span", { class: "sub", text: p.team })), whyLine(p)),
          state.teams.length ? el("span", { class: "owner" + (o ? "" : " free"), text: !o ? "Free agent" : o === me ? "Yours" : o.name }) : el("span", { class: "owner", text: `${fmt(p.ppg)} pts` }));
      })) : el("p", { class: "muted", text: "No backup gains a bigger role this week." }));
  }
  function callRow(slotText, pos, p) {
    if (!p) return el("li", { class: "empty" }, el("span", { class: "slot-block", text: slotText }), el("div", { class: "who" }, el("b", { text: "Nobody available" }), el("span", { class: "sub", text: "Look for a free agent" })), el("span"));
    return el("li", { class: "p-" + pos }, el("span", { class: "slot-block", text: slotText }),
      el("div", { class: "who" }, el("span", { class: "line" }, nameLink(p.id), el("span", { class: "sub", text: `${p.pos === slotText.replace(/\d+$/, "") ? "" : p.pos + " "}${p.team || ""}` }), statusTag(p)), el("span", { class: "line" }, matchupBadge(p))),
      el("span", { class: "pts big", title: "Expected points this week, counting the chance he sits out", text: p.plays ? fmt(p.pts) : "–" }));
  }
  function standingCard(me) {
    const needs = FF.teamNeeds(state.teams, state.values, state.ctx, me.rosterId), n = state.teams.length;
    const order = ["QB", "RB", "WR", "TE", "FLEX", "K", "DEF"], rows = needs.slice().sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
    const weak = needs.find((x) => ["QB", "RB", "WR", "TE"].includes(x.group) && x.rank > 1);
    return el("section", { class: "card" }, el("div", { class: "sheet-head" }, el("h2", { text: "Where you stand" }), el("span", { class: "muted small", text: "Best at the left" })),
      el("div", { class: "yards" }, rows.map((r) => el("div", { class: `yard p-${r.group}${weak && r.group === weak.group ? " weak" : ""}` }, posBlock(r.group),
        el("div", { class: "track", style: `--step: calc((100% - 1px) / ${Math.max(1, n - 1)})` }, el("span", { class: "mark", style: `left: ${n > 1 ? ((r.rank - 1) / (n - 1)) * 100 : 0}%` })),
        el("span", { class: "place" }, el("b", { text: FF.ordinal(r.rank) }), ` of ${r.of}`)))),
      weak ? el("button", { class: "primary", text: `Find ${weak.group} trades`, onclick: () => { state.finder.focus = [weak.group]; renderFinderSetup(); $("#finder-team").value = String(me.rosterId); navigate({ page: "trades", tab: "finder" }); } }) : null);
  }
  function renderHome() {
    const root = clear($("#page-team")), me = myTeam();
    if (!me) {
      if (state.restoring) { root.append(el("p", { class: "muted", text: "Loading your league…" })); return; }
      if (!state.teams.length) root.append(risersCard(10), el("a", { class: "button", href: "#/players", text: "See all player values" }));
      return;
    }
    const ranked = FF.powerRankings(state.teams, state.values, state.ctx).find((r) => r.team === me);
    const wk = FF.weekLineup(me.players, state.values, state.ctx, WEEK, me.reserve, me.taxi), labels = FF.slotLabels(state.league.slots);
    const gone = wk.lineup.every((x) => !x.player);
    root.append(
      el("div", { class: "page-head" }, el("div", {}, el("h1", { text: me.name }), el("p", {}, `${FF.ordinal(ranked.rank)} of ${state.teams.length} in `, el("a", { href: "#/league", text: "power rankings" })))),
      el("div", { class: "home-grid" },
        el("div", {}, el("section", { class: "card o1" },
          el("div", { class: "sheet-head" }, el("h2", { text: `Best lineup for week ${WEEK}` }), el("span", {}, el("span", { class: "big", text: fmt(wk.total) }), " points")),
          gone ? el("p", { text: "Nobody on your roster has a game left this season." }) : el("ol", { class: "call" }, wk.lineup.map((x, i) => callRow(labels[i], x.player ? x.player.pos : "", x.player)))),
        el("section", { class: "card o4" }, el("div", { class: "sheet-head" }, el("h2", { text: "Bench" })),
          el("ul", { class: "call bench" }, wk.bench.map((p) => callRow(p.pos, p.pos, p)), me.reserve.filter((id) => state.values[id]).map((id) => callRow("IR", state.values[id].pos, { id, ...state.values[id], plays: false }))))),
        el("div", {}, alertsCard(me), standingCard(me), risersCard(6))));
  }
  function alertsCard(me) {
    const off = new Set([...me.reserve, ...me.taxi]), items = [];
    me.players.filter((id) => state.values[id] && !off.has(id)).forEach((id) => {
      const p = state.values[id], hasGame = p.wk.some((g) => g[0] === WEEK);
      const text = p.status ? injuryText(p) || practiceText(p) : !p.opp && !hasGame ? "On bye this week." : p.ctx && Math.abs(p.ctx.d) >= 1 ? contextText(p) : null;
      if (text) items.push({ id, p, text, order: p.status ? 0 : !p.opp ? 1 : 2 });
    });
    items.sort((a, b) => a.order - b.order || b.p.value - a.p.value);
    return el("section", { class: "card o2" }, el("div", { class: "sheet-head" }, el("h2", { text: "Check before kickoff" })),
      items.length ? el("ul", { class: "notes" }, items.map(({ id, p, text }) => el("li", {}, posBlock(p.pos), el("div", { class: "who" }, el("span", { class: "line" }, nameLink(id), statusTag(p)), el("span", { class: "sub", text })), el("span"))))
        : el("p", { class: "muted", text: "Nobody on your roster is hurt or on bye." }));
  }

  // ------------------------------------------------------------------ team adjustments
  function renderAdjustments() {
    const teams = [...new Set(Object.values(DATA.players).filter((p) => ["QB", "RB", "WR", "TE"].includes(p.pos)).map((p) => p.team))].filter(Boolean).sort();
    const sel = $("#adj-team");
    if (!sel.options.length) teams.forEach((t) => sel.append(el("option", { value: t, text: t })));
    const list = clear($("#adj-list"));
    Object.entries(state.adj.teams).forEach(([t, v]) => list.append(el("span", { class: "chip" }, `${t} offense ${signed(v, 0)}%`, el("button", { title: "Remove", text: "×", onclick: () => { delete state.adj.teams[t]; saveAdj(); recompute(); renderAll(); } }))));
    const n = Object.keys(state.adj.players).length;
    if (n) list.append(el("span", { class: "muted small", text: `${n} player adjustment(s) set.` }));
  }

  // ------------------------------------------------------------------ wiring
  const PAGES = { // page -> {path segment: tab id}; "" is the page's first tab
    team: { "": null }, trades: { "": "trade", finder: "finder" }, players: { "": null }, league: { "": "power", schedule: "ros", touches: "usage", charts: "charts" },
  };
  const PAGE_TITLE = { team: "My team", trades: "Trades", players: "Players", league: "League" };
  function parseRoute(hash) {
    const [path, query] = String(hash || "").replace(/^#\/?/, "").split("?"), [page, seg = ""] = path.split("/");
    const m = /(?:^|&)player=([^&]+)/.exec(query || ""), player = m && state.values[decodeURIComponent(m[1])] ? decodeURIComponent(m[1]) : null;
    return PAGES[page] ? { page, tab: PAGES[page][seg] === undefined ? PAGES[page][""] : PAGES[page][seg], player } : { page: "team", tab: null, player };
  }
  function routeHash(r) {
    const seg = Object.keys(PAGES[r.page]).find((k) => PAGES[r.page][k] === r.tab) || "";
    return `#/${r.page}${seg ? "/" + seg : ""}${r.player ? "?player=" + encodeURIComponent(r.player) : ""}`;
  }
  function navigate(r, replace) {
    try { window.history[replace ? "replaceState" : "pushState"](null, "", routeHash(r)); } catch (e) { // some browsers refuse this for a page opened from disk: change the address the plain way
      try { if (replace) window.location.replace(routeHash(r)); else window.location.hash = routeHash(r); } catch (e2) { /* embedded preview: no address to update */ }
    }
    applyRoute(r);
  }
  function applyRoute(r) {
    const prev = state.route, moved = !prev || prev.page !== r.page || (prev.tab || null) !== (r.tab || null);
    state.route = { page: r.page, tab: r.tab || PAGES[r.page][""], player: r.player || null };
    if (moved) {
      if (prev) state.connectOpen = false;
      document.querySelectorAll(".page").forEach((n) => n.classList.toggle("hidden", n.id !== "page-" + r.page));
      document.querySelectorAll(".nav a").forEach((n) => { if (n.dataset.nav === r.page) n.setAttribute("aria-current", "page"); else n.removeAttribute("aria-current"); });
      document.querySelectorAll(".subnav a").forEach((n) => { if (n.dataset.tab === state.route.tab) n.setAttribute("aria-current", "page"); else n.removeAttribute("aria-current"); });
      document.querySelectorAll(".tab").forEach((n) => n.classList.toggle("hidden", n.id !== "tab-" + state.route.tab));
      if (prev) { try { window.scrollTo(0, 0); } catch (e) { /* not available in tests */ } }
      renderHeader();
      if (state.route.tab === "charts") renderCharts();
      if (state.route.tab === "ros") renderRos();
      if (state.route.tab === "finder") runFinder();
      const on = document.querySelector('.page:not(.hidden) .subnav a[aria-current="page"]');
      if (on && on.scrollIntoView) on.scrollIntoView({ block: "nearest", inline: "center" });
    }
    showPanel(state.route.player);
    const p = state.route.player && state.values[state.route.player];
    document.title = `${p ? p.name : PAGE_TITLE[r.page]} | FF Analytics`;
  }
  const showTab = (name) => navigate({ page: Object.keys(PAGES).find((k) => Object.values(PAGES[k]).includes(name)), tab: name });

  /* Player search in the top bar: type, arrow keys, Enter. */
  function wirePlayerSearch() {
    const input = $("#player-search"), list = $("#player-suggest");
    let hits = [], at = 0;
    const close = () => { list.classList.add("hidden"); input.setAttribute("aria-expanded", "false"); input.removeAttribute("aria-activedescendant"); };
    const pick = (id) => { input.value = ""; close(); openPlayerCard(id); };
    const mark = () => {
      [...list.children].forEach((li, i) => li.setAttribute("aria-selected", String(i === at)));
      if (hits.length) input.setAttribute("aria-activedescendant", "ps-" + at);
    };
    const draw = () => {
      hits = FF.searchPlayers(state.values, input.value, 7); at = 0; clear(list);
      if (!input.value.trim()) return close();
      hits.forEach((p, i) => list.append(el("li", { role: "option", id: "ps-" + i, onmousedown: (e) => { e.preventDefault(); pick(p.id); } }, posBlock(p.pos), el("span", { text: p.name }), el("span", { class: "muted small", text: p.team || "No team" }))));
      if (!hits.length) list.append(el("li", { class: "none", text: "No player with that name" }));
      list.classList.remove("hidden"); input.setAttribute("aria-expanded", "true"); mark();
    };
    input.addEventListener("input", draw); input.addEventListener("focus", draw); input.addEventListener("blur", close);
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (hits.length) { at = (at + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length; mark(); } }
      else if (e.key === "Enter" && hits[at]) { e.preventDefault(); pick(hits[at].id); }
      else if (e.key === "Escape") { input.value = ""; close(); }
    });
  }

  // ------------------------------------------------------------------ season stats (usage) tab
  const USAGE_COLUMNS = {
    RB: [["gms", "Games", (p) => p.gms], ["snap", "Snaps", (p) => pct(p.snap)], ["rush_att", "Carries", (p) => pct(p.rush_att)], ["targets", "Targets", (p) => pct(p.targets)]],
    FB: [["gms", "Games", (p) => p.gms], ["snap", "Snaps", (p) => pct(p.snap)], ["rush_att", "Carries", (p) => pct(p.rush_att)], ["targets", "Targets", (p) => pct(p.targets)]],
    WR: [["gms", "Games", (p) => p.gms], ["snap", "Snaps", (p) => pct(p.snap)], ["targets", "Targets", (p) => pct(p.targets)],
      ["catchable", "Catchable", (p) => pct(p.catchable)], ["adot", "Target depth", (p) => fmt(p.adot)], ["air_yards", "Air yards", (p) => pct(p.air_yards)],
      ["ez", "End zone", (p) => pct(p.ez)], ["d34", "3rd/4th down", (p) => pct(p.d34)]],
    TE: [["gms", "Games", (p) => p.gms], ["snap", "Snaps", (p) => pct(p.snap)], ["targets", "Targets", (p) => pct(p.targets)],
      ["catchable", "Catchable", (p) => pct(p.catchable)], ["adot", "Target depth", (p) => fmt(p.adot)], ["air_yards", "Air yards", (p) => pct(p.air_yards)],
      ["ez", "End zone", (p) => pct(p.ez)], ["d34", "3rd/4th down", (p) => pct(p.d34)]],
  };
  async function ensureUsageData() {
    if (state.usage.data) return state.usage.data;
    if (!state.usage.promise) {
      state.usage.promise = fetch("data/team_usage.json")
        .then((r) => (r.ok ? r.json() : {}))
        .then((d) => { state.usage.data = d; return d; })
        .catch(() => { state.usage.data = {}; return {}; });
    }
    return state.usage.promise;
  }
  async function renderUsageSetup() {
    const data = await ensureUsageData();
    const teams = Object.keys(data).sort();
    const sel = $("#usage-team");
    if (!sel.options.length) {
      teams.forEach((t) => sel.append(el("option", { value: t, text: t })));
      if (teams.length) { sel.value = teams[0]; state.usage.team = teams[0]; }
    }
    renderUsageTable();
  }
  function renderUsagePills() {
    const team = state.usage.data && state.usage.data[state.usage.team];
    const positions = team ? Object.keys(USAGE_COLUMNS).filter((p) => team[p] && team[p].length) : [];
    if (!positions.includes(state.usage.pos)) state.usage.pos = positions[0] || null;
    const box = clear($("#usage-pos"));
    positions.forEach((p) => box.append(el("button", { class: state.usage.pos === p ? "active" : "", text: p,
      onclick: () => { state.usage.pos = p; renderUsagePills(); renderUsageTable(); } })));
  }
  function renderUsageTable() {
    renderUsagePills();
    const table = clear($("#usage-table"));
    const data = state.usage.data;
    const rows = (data && state.usage.team && state.usage.pos && data[state.usage.team][state.usage.pos]) || [];
    const cols = USAGE_COLUMNS[state.usage.pos] || USAGE_COLUMNS.RB;
    table.append(el("thead", {}, el("tr", {}, el("th", { text: "Player" }), ...cols.map(([, label]) => el("th", { class: "num", text: label })))));
    table.append(el("tbody", {}, rows.map((p) => el("tr", {},
      el("td", {}, nameLink(p.id, p.name)), ...cols.map(([key, , fn]) => el("td", { class: "num", text: p[key] === null || p[key] === undefined ? "–" : fn(p) }))))));
    $("#usage-note").textContent = rows.length
      ? "Share of the team's total this season. Catchable, end zone and 3rd/4th down are shares of the player's own targets. Routes run are not published during the season."
      : "No data for this team/position yet.";
  }

  // ------------------------------------------------------------------ stats charts tab (RBSDM-style scatters)
  const TEAM_COLORS = {
    ARI: "#97233f", ATL: "#a71930", BAL: "#241773", BUF: "#00338d", CAR: "#0085ca", CHI: "#c83803", CIN: "#fb4f14", CLE: "#ff3c00",
    DAL: "#003594", DEN: "#fb4f14", DET: "#0076b6", GB: "#203731", HOU: "#a71930", IND: "#002c5f", JAX: "#006778", KC: "#e31837",
    LA: "#003594", LAC: "#0080c6", LV: "#a5acaf", MIA: "#008e97", MIN: "#4f2683", NE: "#002244", NO: "#d3bc8d", NYG: "#0b2265",
    NYJ: "#125740", PHI: "#004c54", PIT: "#ffb612", SEA: "#69be28", SF: "#aa0000", TB: "#d50a0a", TEN: "#4b92db", WAS: "#773141",
  };
  const lastName = (full) => {
    const parts = String(full).split(" ");
    while (parts.length > 1 && /^(Jr\.?|Sr\.?|II|III|IV|V)$/i.test(parts[parts.length - 1])) parts.pop();
    return parts[parts.length - 1];
  };
  const teamColor = (t) => TEAM_COLORS[t] || "#888";
  // ESPN's public logo CDN (same abbreviations as ours except WAS/LA); if a logo fails to load we fall back to a colored dot.
  const LOGO_ABBR = { WAS: "wsh", LA: "lar" };
  const logoUrl = (t) => `img/logos/${t}.png`; // saved next to the site by the pipeline
  const logoFallback = (t) => `https://a.espncdn.com/i/teamlogos/nfl/500/${LOGO_ABBR[t] || String(t).toLowerCase()}.png`;
  // Each chart is one entry; "x"/"y" = [data key, axis title, decimals, optional scale (e.g. 100 for %)]; "quad" labels the four corners
  // (top-right / top-left / bottom-right / bottom-left) like the community charts do. After flipping (defense) up/right is still "better".
  const Q = (tr, tl, br, bl) => ({ tr, tl, br, bl });
  const CHARTS = {
    qb: { group: "Quarterbacks", pill: "Efficiency vs accuracy", title: "QB efficiency: EPA per dropback vs completion % over expected", src: "qb", unit: "dropbacks",
      x: ["cpoe", "Accuracy vs expected (CPOE, %)", 1], y: ["epa", "Points added per dropback (EPA)", 2],
      quad: Q("Elite", "Efficient, less accurate", "Accurate, less efficient", "Struggling"),
      note: "Up and right is better: efficient AND accurate. A dropback is any pass attempt, sack or scramble." },
    rb: { group: "Running backs", pill: "Efficiency vs consistency", title: "RB efficiency: EPA per carry vs success rate", src: "rb", unit: "carries",
      x: ["success", "Success rate (%)", 0, 100], y: ["epa", "Points added per carry (EPA)", 2],
      quad: Q("Elite", "Boom / bust", "Chain movers", "Struggling"),
      note: "Designed runs only (QB scrambles excluded). Success rate = share of runs that kept the offense on schedule." },
    off: { group: "Teams", pill: "Offense", title: "Team offense: passing vs rushing EPA per play", src: "team",
      x: ["off_rush", "Rushing: points added per play (EPA)", 2], y: ["off_pass", "Passing: points added per play (EPA)", 2],
      quad: Q("Complete offense", "Pass-led", "Run-led", "Struggling"), note: "Up and right is better." },
    def: { group: "Teams", pill: "Defense", title: "Team defense: passing vs rushing EPA allowed", src: "team", flip: true,
      x: ["def_rush", "Run defense: points prevented per play (EPA, flipped)", 2], y: ["def_pass", "Pass defense: points prevented per play (EPA, flipped)", 2],
      quad: Q("Lockdown", "Strong vs the pass", "Strong vs the run", "Vulnerable"),
      note: "Axes are flipped (minus the EPA the defense allows) so up and right is better, like the other charts." },
  };
  [["WR", "Wide receivers"], ["TE", "Tight ends"]].forEach(([pos, group]) => {
    const k = pos.toLowerCase();
    CHARTS[k + "_epa"] = { group, pill: "Efficiency vs depth", title: `${pos} efficiency: EPA per target vs average depth of target`, src: "rec", pos, unit: "targets",
      x: ["adot", "Average depth of target (air yards)", 1], y: ["epa", "Points added per target (EPA)", 2],
      quad: Q("Deep threats", "Efficient underneath", "Deep, low payoff", "Low impact"),
      note: "Right = deeper targets, up = more efficient. Incompletions count against the player." };
    CHARTS[k + "_eff"] = { group, pill: "Usage vs efficiency", title: `${pos} usage & efficiency: target share vs yards per target`, src: "rec", pos, unit: "targets",
      x: ["ypt", "Yards per target", 1], y: ["tgt_share", "Share of team pass attempts (%)", 0, 100],
      quad: Q("Elite", "High target share, low efficiency", "High efficiency, low target share", "Low usage"),
      note: "Routes run are not published in-season, so this uses target share (targets / team pass attempts) and yards per target instead of TPRR and YPRR." };
    CHARTS[k + "_xfp"] = { group, pill: "Opportunity vs production", title: `${pos} opportunity & production: expected vs actual fantasy points (PPR)`, src: "xfp", pos, unit: "targets",
      x: ["xfp", "Expected fantasy points (xFP, from usage)", 1], y: ["fp", "Actual fantasy points", 1],
      quad: Q("High opportunity, high production", "Making it count", "Missed opportunity", "Low opportunity, low production"),
      note: "xFP = the fantasy points an average player would have scored on the same targets, from nflverse. Above the trend line = scoring more than his usage predicts." };
    CHARTS[k + "_tgt"] = { group, pill: "Target share vs red zone", title: `${pos} overall target share vs red-zone target share`, src: "rec", pos, unit: "targets",
      x: ["tgt_share", "Overall target share (% of team pass attempts)", 0, 100], y: ["rz_share", "Red-zone target share (% of team red-zone attempts)", 0, 100],
      quad: Q("High overall, high red-zone share", "Red-zone specialist", "High overall, low red-zone share", "Low share, low red-zone share"),
      note: "Red zone = inside the opponent's 20. Shares are of the team's pass attempts while he played for his current team." };
    CHARTS[k + "_sep"] = { group, pill: "Separation vs YAC", title: `${pos} separation & after-the-catch value`, src: "sep", pos, unit: "targets",
      x: ["sep", "Average separation at the catch (yards)", 2], y: ["yacoe", "Yards after catch above expected", 2],
      quad: Q("Separates and creates", "Creates after the catch", "Open, no extra yards", "Struggles"),
      note: "From NFL Next Gen Stats (via nflverse). These are raw averages, not percentile grades." };
  });
  const QUAD_TONE = { tr: "good", tl: "blue", br: "gold", bl: "bad" };
  async function ensureChartData() {
    if (state.charts.data) return state.charts.data;
    if (!state.charts.promise) {
      state.charts.promise = fetch("data/stats_charts.json").then((r) => (r.ok ? r.json() : null))
        .then((d) => { state.charts.data = d || {}; return state.charts.data; }).catch(() => { state.charts.data = {}; return {}; });
    }
    return state.charts.promise;
  }
  function chartPoints(cfg, data) {
    const [xk, , , xs = 1] = cfg.x, [yk, , , ys = 1] = cfg.y, sign = cfg.flip ? -1 : 1;
    const num = (v, k) => (v === null || v === undefined ? null : v * k * sign);
    return (data[cfg.src] || []).filter((r) => !cfg.pos || r.pos === cfg.pos).map((r) => ({
      ...r, label: cfg.src === "team" ? r.team : lastName(r.name), px: num(r[xk], xs), py: num(r[yk], ys),
    }));
  }
  const svgEl = (tag, attrs, text) => {
    const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    Object.entries(attrs || {}).forEach(([k, v]) => n.setAttribute(k, v));
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const wrapWords = (text, max) => {
    const lines = []; let cur = "";
    String(text).split(" ").forEach((w) => { if (cur && (cur + " " + w).length > max) { lines.push(cur); cur = w; } else cur = cur ? cur + " " + w : w; });
    if (cur) lines.push(cur);
    return lines;
  };
  /* A corner label: a colored pill with the text wrapped to a couple of lines, anchored to a corner of the plot area. */
  function cornerLabel(svg, text, tone, x, y, right, bottom, maxChars) {
    const lines = wrapWords(text, maxChars), w = Math.max(...lines.map((l) => l.length)) * 6 + 18, h = lines.length * 13 + 9;
    const g = svgEl("g", { class: "qpill " + tone }), rx = right ? x - w : x, ry = bottom ? y - h : y;
    g.append(svgEl("rect", { x: rx, y: ry, width: w, height: h, rx: 9 }));
    lines.forEach((l, i) => g.append(svgEl("text", { x: rx + w / 2, y: ry + 15 + i * 13, "text-anchor": "middle" }, l)));
    svg.append(g);
  }
  async function renderCharts() {
    const data = await ensureChartData();
    const SHORT = { Quarterbacks: "QB", "Running backs": "RB", "Wide receivers": "WR", "Tight ends": "TE", Teams: "Teams" };
    const inGroup = (g) => Object.entries(CHARTS).filter(([, c]) => c.group === g), current = CHARTS[state.charts.kind].group;
    const pills = clear($("#chart-group")), pick = clear($("#chart-kind"));
    Object.entries(SHORT).forEach(([g, t]) => pills.append(el("button", { class: g === current ? "active" : "", "aria-pressed": String(g === current), "aria-label": g, text: t, onclick: () => {
      const same = inGroup(g).find(([, c]) => c.pill === CHARTS[state.charts.kind].pill); // WR to TE keeps the comparison
      state.charts.kind = (same || inGroup(g)[0])[0]; renderCharts();
    } })));
    inGroup(current).forEach(([k, c]) => pick.append(el("option", { value: k, text: c.pill })));
    pick.value = state.charts.kind;
    $("#chart-kind-wrap").classList.toggle("hidden", inGroup(current).length < 2);
    const cfg = CHARTS[state.charts.kind], box = clear($("#chart-box"));
    $("#chart-title").textContent = cfg.title;
    const all = chartPoints(cfg, data);
    if (!all.length) { $("#chart-note").textContent = "No chart data yet. It is added when the site updates."; $("#chart-min-wrap").classList.add("hidden"); return; }
    const hasMin = cfg.src !== "team";
    $("#chart-min-wrap").classList.toggle("hidden", !hasMin);
    let pts = all;
    if (hasMin) {
      const maxN = Math.max(...all.map((p) => p.n)), slider = $("#chart-min");
      if (state.charts.min[state.charts.kind] === undefined) state.charts.min[state.charts.kind] = Math.round(maxN * 0.35);
      slider.max = String(maxN); slider.value = String(state.charts.min[state.charts.kind]);
      $("#chart-min-unit").textContent = cfg.unit; $("#chart-min-val").textContent = slider.value;
      pts = all.filter((p) => p.n >= Number(slider.value));
    }
    const W = Math.max(320, Math.min(900, box.clientWidth || 900)), narrow = W < 620;
    const H = Math.round(narrow ? W * 1.05 : W * 0.62), pad = { l: narrow ? 46 : 56, r: 14, t: 14, b: 46 };
    const lay = FF.scatterLayout(pts, "px", "py", { width: W, height: H, pad });
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": cfg.title });
    const clip = svgEl("clipPath", { id: "plot-clip" });
    clip.append(svgEl("rect", { x: pad.l, y: pad.t, width: W - pad.l - pad.r, height: H - pad.t - pad.b }));
    svg.append(clip);
    const L = pad.l, R = W - pad.r, T = pad.t, B = H - pad.b;
    if (lay.meanX !== null && cfg.quad) { // tinted quadrants around the average, like the reference charts
      const mx = lay.meanX, my = lay.meanY;
      [["tl", L, T, mx, my], ["tr", mx, T, R, my], ["bl", L, my, mx, B], ["br", mx, my, R, B]].forEach(([q, x0, y0, x1, y1]) =>
        svg.append(svgEl("rect", { class: "quad " + QUAD_TONE[q], x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) })));
    }
    lay.xTicks.forEach((t) => { svg.append(svgEl("line", { class: "grid", x1: t.at, x2: t.at, y1: T, y2: B }), svgEl("text", { x: t.at, y: B + 16, "text-anchor": "middle" }, String(+t.v.toFixed(2)))); });
    lay.yTicks.forEach((t) => { svg.append(svgEl("line", { class: "grid", x1: L, x2: R, y1: t.at, y2: t.at }), svgEl("text", { x: L - 8, y: t.at + 4, "text-anchor": "end" }, String(+t.v.toFixed(2)))); });
    if (lay.zeroX !== null) svg.append(svgEl("line", { class: "zero", x1: lay.zeroX, x2: lay.zeroX, y1: T, y2: B }));
    if (lay.zeroY !== null) svg.append(svgEl("line", { class: "zero", x1: L, x2: R, y1: lay.zeroY, y2: lay.zeroY }));
    if (lay.meanX !== null) svg.append(svgEl("line", { class: "mean", x1: lay.meanX, x2: lay.meanX, y1: T, y2: B }), svgEl("line", { class: "mean", x1: L, x2: R, y1: lay.meanY, y2: lay.meanY }));
    if (lay.fit) svg.append(svgEl("line", { class: "fit", x1: lay.fit.x1, y1: lay.fit.y1, x2: lay.fit.x2, y2: lay.fit.y2, "clip-path": "url(#plot-clip)" }));
    svg.append(svgEl("text", { class: "axis-title", x: (L + R) / 2, y: H - 8, "text-anchor": "middle" }, cfg.x[1]),
      svgEl("text", { class: "axis-title", x: 14, y: (T + B) / 2, "text-anchor": "middle", transform: `rotate(-90 14 ${(T + B) / 2})` }, cfg.y[1]));
    const tip = el("div", { class: "chart-tip hidden" });
    const fmtVal = (v, d) => (v === null || v === undefined ? "–" : Number(v).toFixed(d));
    const sign = cfg.flip ? -1 : 1, mc = narrow ? 14 : 22, placed = [];
    lay.points.slice().sort((a, b) => (b.p.n || 0) - (a.p.n || 0)).forEach(({ p, x, y }) => {
      const c = svgEl("circle", { cx: x, cy: y, r: cfg.src === "team" ? 7 : 5.5, fill: teamColor(p.team) });
      const show = () => {
        const lines = [`<b>${p.name || p.team}</b>${p.team && p.name ? ", " + p.team : ""}`];
        if (p.n !== undefined) lines.push(`${p.n} ${cfg.unit}`);
        lines.push(`${cfg.x[1].split(" (")[0]}: ${fmtVal(p.px * sign, cfg.x[2])}`, `${cfg.y[1].split(" (")[0]}: ${fmtVal(p.py * sign, cfg.y[2] + 1)}`);
        tip.innerHTML = lines.join("<br>"); tip.classList.remove("hidden");
        tip.style.left = Math.min(x / W * box.clientWidth + 12, box.clientWidth - 170) + "px"; tip.style.top = (y / H * (svg.getBoundingClientRect().height || H)) + "px";
      };
      // every point is the team's logo (our own copy first, ESPN as a second try, a colored dot as the last resort)
      const isTeam = cfg.src === "team", size = isTeam ? 28 : 26, lblY = y + size / 2 + 10;
      c.setAttribute("display", "none");
      const img = svgEl("image", { x: x - size / 2, y: y - size / 2, width: size, height: size, href: logoUrl(p.team), class: "logo" });
      let retried = false;
      const needsLabel = !placed.some((q) => Math.abs(q.x - x) < (isTeam ? 30 : 40) && Math.abs(q.y - y) < (isTeam ? 30 : 26));
      img.addEventListener("error", () => {
        if (!retried) { retried = true; img.setAttribute("href", logoFallback(p.team)); return; }
        img.remove(); c.removeAttribute("display");
        if (isTeam) svg.append(svgEl("text", { class: "lbl", x: x + 9, y: y + 3 }, p.team));
      });
      [c, img].forEach((n) => { ["mouseenter", "click"].forEach((ev) => n.addEventListener(ev, show)); n.addEventListener("mouseleave", () => tip.classList.add("hidden")); });
      svg.append(c, img);
      if (needsLabel) { placed.push({ x, y }); if (!isTeam) svg.append(svgEl("text", { class: "lbl", x, y: lblY, "text-anchor": "middle" }, p.label)); }
    });
    if (cfg.quad) { // drawn last so the corner labels sit above the dots
      cornerLabel(svg, cfg.quad.tl, "blue", L + 8, T + 8, false, false, mc); cornerLabel(svg, cfg.quad.tr, "good", R - 8, T + 8, true, false, mc);
      cornerLabel(svg, cfg.quad.bl, "bad", L + 8, B - 8, false, true, mc); cornerLabel(svg, cfg.quad.br, "gold", R - 8, B - 8, true, true, mc);
    }
    box.append(svg, tip);
    $("#chart-note").textContent = `${cfg.note}${data.as_of ? ` Through week ${data.as_of.through_week} of ${data.as_of.season}.` : ""} Tap a dot for the numbers.`;
  }

  // ------------------------------------------------------------------ ROS (rest-of-season schedule) tab
  const ROS_VIEWS = {
    overall: { pill: "All teams", title: "Who has the hardest schedule left", center: 50, pct: false,
      sub: "How often the opponents left would beat an average team. Purple is harder than average, green is easier.",
      note: "Opponent strength comes from betting-market point spreads (including next week's posted lines) blended with real score margins, solved jointly so each rating accounts for who the team played." },
    QB: { pill: "QB", title: "Hardest schedule left for QBs", center: 0, pct: true, pos: "QB" },
    RB: { pill: "RB", title: "Hardest schedule left for RBs", center: 0, pct: true, pos: "RB" },
    RB: { pill: "RB", title: "Hardest schedule left for RBs", center: 0, pct: true, pos: "RB" },
    WR: { pill: "WR", title: "Hardest schedule left for WRs", center: 0, pct: true, pos: "WR" },
    TE: { pill: "TE", title: "Hardest schedule left for TEs", center: 0, pct: true, pos: "TE" },
  };
  ["QB", "RB", "WR", "TE"].forEach((p) => {
    ROS_VIEWS[p].sub = `Fantasy points the opponents left allow to ${p}s, compared with average. Purple is a tougher road, green is easier.`;
    ROS_VIEWS[p].note = "Based on fantasy points allowed to the position (PPR, last two seasons, recent games weigh more). Home/away is not adjusted. Historically this signal is weak, so treat it as context, not a forecast.";
  });
  async function ensureRosData() {
    if (state.ros.data) return state.ros.data;
    if (!state.ros.promise) {
      state.ros.promise = fetch("data/ros.json").then((r) => (r.ok ? r.json() : null))
        .then((d) => { state.ros.data = d || {}; return state.ros.data; }).catch(() => { state.ros.data = {}; return {}; });
    }
    return state.ros.promise;
  }
  async function renderRos() {
    const data = await ensureRosData(), view = ROS_VIEWS[state.ros.kind];
    const kinds = clear($("#ros-kind")), pills = el("div", { class: "pills" });
    Object.entries(ROS_VIEWS).forEach(([k, v]) => pills.append(el("button", { class: state.ros.kind === k ? "active" : "", "aria-pressed": String(state.ros.kind === k), text: v.pill, onclick: () => { state.ros.kind = k; renderRos(); } })));
    kinds.append(pills);
    $("#ros-title").textContent = view.title; $("#ros-sub").textContent = view.sub;
    const box = clear($("#ros-box")), rows = Object.entries(data[state.ros.kind] || {}).map(([team, r]) => ({ team, v: r.v, n: r.n }));
    if (!rows.length) { box.append(el("p", { text: "No schedule data yet. It is added when the site updates." })); $("#ros-note").textContent = "No schedule data yet. It is added when the site updates."; return; }
    const W = Math.max(300, Math.min(960, box.clientWidth || 960)), rowH = 20, pad = { l: 58, r: 64, t: 30, b: 28 }, H = pad.t + pad.b + rowH * rows.length;
    const lay = FF.barLayout(rows, { width: W, height: H, pad, center: view.center });
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": view.title });
    const fmtV = (v) => (view.pct ? `${v > 0 ? "+" : ""}${v.toFixed(1)}%` : `${v.toFixed(1)}%`);
    lay.ticks.forEach((t) => {
      svg.append(svgEl("line", { class: "grid", x1: t.at, x2: t.at, y1: pad.t, y2: H - pad.b }));
      svg.append(svgEl("text", { x: t.at, y: H - pad.b + 16, "text-anchor": "middle" }, view.pct ? `${t.v > 0 ? "+" : ""}${t.v}%` : `${t.v}%`));
    });
    svg.append(svgEl("line", { class: "ros-mid", x1: lay.cx, x2: lay.cx, y1: pad.t, y2: H - pad.b }));
    lay.rows.forEach(({ item, x, y }) => {
      const hard = item.v > view.center, size = 18;
      svg.append(svgEl("line", { class: "ros-bar " + (hard ? "hard" : "easy"), x1: lay.cx, x2: x, y1: y, y2: y }));
      const g = svgEl("g", { class: "ros-row" });
      g.append(svgEl("title", {}, `${item.team}: ${fmtV(item.v)} (${item.n} games left)`));
      const img = svgEl("image", { x: x - size / 2, y: y - size / 2, width: size, height: size, href: logoUrl(item.team), class: "logo" });
      let retried = false;
      img.addEventListener("error", () => {
        if (!retried) { retried = true; img.setAttribute("href", logoFallback(item.team)); return; }
        img.remove(); g.append(svgEl("text", { class: "lbl", x, y: y + 3, "text-anchor": "middle" }, item.team));
      });
      g.append(img);
      g.append(svgEl("text", { x: x + (hard ? size / 2 + 4 : -size / 2 - 4), y: y + 4, "text-anchor": hard ? "start" : "end" }, fmtV(item.v)));
      svg.append(g);
    });
    svg.append(svgEl("text", { class: "ros-tag hard", x: W - pad.r, y: 20, "text-anchor": "end" }, "Harder"));
    svg.append(svgEl("text", { class: "ros-tag easy", x: pad.l, y: 20 }, "Easier"));
    box.append(svg);
    const asOf = data.as_of ? ` As of week ${data.as_of[1]} of ${data.as_of[0]}.` : "";
    $("#ros-note").textContent = view.note + asOf;
  }

  function renderAll() {
    renderHeader();
    renderHome();
    renderPlayerOptions();
    renderPower();
    renderTradeTeams();
    renderTradeSides();
    renderTradeResult();
    renderFinderSetup();
    if (state.route && state.route.tab === "finder") runFinder();
    renderAdjustments();
    renderPosFilter();
    renderHorizon();
    renderValues();
  }

  function init() {
    loadAdj();
    recompute();
    wirePlayerCard();
    $("#season").value = DATA.as_of.season;
    $("#username").value = store.get("ff_username") || "";
    state.route = null;
    state.restoring = !!store.get("ff_league");

    $("#connect-btn").addEventListener("click", findLeagues);
    $("#username").addEventListener("keydown", (e) => { if (e.key === "Enter") findLeagues(); });
    $("#disconnect-btn").addEventListener("click", disconnect);
    $("#league-btn").addEventListener("click", () => { state.connectOpen = $("#connect").classList.contains("hidden"); renderHeader(); if (state.connectOpen) { window.scrollTo(0, 0); $("#username").focus(); } });
    $("#load-id-btn").addEventListener("click", () => loadLeague($("#league-id").value.trim()));

    document.addEventListener("click", (e) => { // in-page links change section without a reload; the browser keeps Ctrl/Cmd+click
      const a = e.target.closest && e.target.closest('a[href^="#/"]');
      if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
      e.preventDefault(); navigate(parseRoute(a.getAttribute("href")));
    });
    window.addEventListener("popstate", () => { panelPushed = false; applyRoute(parseRoute(window.location.hash)); });
    wirePlayerSearch();
    $("#theme").value = store.get("ff_theme") || "";
    $("#theme").addEventListener("change", (e) => { const v = e.target.value; store.set("ff_theme", v || null); if (v) document.documentElement.dataset.theme = v; else delete document.documentElement.dataset.theme; });
    let rz = null;
    window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { if (state.route.tab === "charts") renderCharts(); if (state.route.tab === "ros") renderRos(); }, 200); });

    $("#me-select").addEventListener("change", (e) => {
      state.trade.meId = e.target.value;
      if (state.trade.partnerId === state.trade.meId) state.trade.partnerId = String(state.teams.find((t) => String(t.rosterId) !== state.trade.meId).rosterId);
      state.trade.give = [];
      fillPartners(); renderTradeSides(); renderTradeResult();
    });
    $("#partner-select").addEventListener("change", (e) => {
      state.trade.partnerId = e.target.value;
      state.trade.get = [];
      renderTradeSides(); renderTradeResult();
    });
    if (window.IntersectionObserver) { // the phone bar repeats the answer, so it goes away once the answer is on screen
      new window.IntersectionObserver((es) => $("#trade-bar").classList.toggle("seen", es[es.length - 1].isIntersecting), { rootMargin: "0px 0px -35% 0px" }).observe($("#trade-result"));
    }
    wireSearch("give");
    wireSearch("get");
    $("#values-search").addEventListener("input", (e) => { state.q = e.target.value; state.limit = 60; renderValues(); });
    $("#values-more").addEventListener("click", () => { state.limit += 60; renderValues(); });
    $("#finder-team").addEventListener("change", () => { renderFinderSetup(); runFinder(); });
    $("#usage-team").addEventListener("change", (e) => { state.usage.team = e.target.value; renderUsageTable(); });
    $("#adj-add").addEventListener("click", () => {
      const t = $("#adj-team").value, v = parseFloat($("#adj-pct").value);
      if (!t || Number.isNaN(v)) return;
      if (v === 0) delete state.adj.teams[t]; else state.adj.teams[t] = v;
      $("#adj-pct").value = ""; saveAdj(); recompute(); renderAll();
    });
    $("#adj-reset").addEventListener("click", () => { state.adj = { players: {}, teams: {} }; saveAdj(); recompute(); renderAll(); });

    $("#chart-kind").addEventListener("change", (e) => { state.charts.kind = e.target.value; renderCharts(); });
    $("#chart-min").addEventListener("input", (e) => { state.charts.min[state.charts.kind] = Number(e.target.value); renderCharts(); });
    renderAll();
    renderUsageSetup();
    applyRoute(parseRoute(window.location.hash));
    if (state.restoring) loadLeague(store.get("ff_league"));
  }

  init();
})();

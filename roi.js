(() => {
  const SPREAD_PRICE = -110;
  const STRATS = [
    { id: 'pre', label: '1hr freeze', color: '#a78bfa' },
    { id: 'tip', label: 'Game time', color: '#34d399' },
    { id: 'agree', label: 'Both agree', color: '#fbbf24' },
  ];
  const RANGES = { 7: '7D', 30: '30D', 0: 'All' };
  const GAPS = { 1: 'Any gap', 2: '2+', 4: '4+', 10: '10+' };
  const GAP_BUCKETS = [[1, 1, 'Gap of 1'], [2, 3, 'Gap 2–3'], [4, 9, 'Gap 4–9'], [10, Infinity, 'Gap 10+']];

  const roi = {
    games: [],
    range: 0,
    minGap: 1,
    sport: 'all',
    hidden: new Set(),
    loaded: false,
    error: '',
  };

  const $ = (id) => document.getElementById(id);
  const fitQuery = window.matchMedia('(min-width: 801px) and (min-height: 520px)');
  const phoneQuery = window.matchMedia('(max-width: 800px) and (min-height: 520px)');
  const els = {
    view: $('roiView'),
    range: $('roiRange'),
    gap: $('roiGap'),
    sports: $('roiSports'),
    note: $('roiNote'),
    legend: $('roiLegend'),
    chart: $('roiChart'),
    side: $('roiSide'),
  };

  const esc = (v) => String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const title = (s) => String(s || '').toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());
  const signed = (n, digits = 2) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(digits)}`;
  const pct = (n) => (n == null ? '—' : `${signed(n * 100, 1)}%`);
  const tone = (n) => (n > 0.0001 ? 'up' : n < -0.0001 ? 'down' : 'flat');
  // Negative prices bet to win 1u; plus-money prices risk 1u.
  const stakeFor = (odds) => (odds < 0 ? { risk: -odds / 100, win: 1 } : { risk: 1, win: odds / 100 });
  const pnlOf = (outcome, odds) => {
    const { risk, win } = stakeFor(odds);
    return { pnl: outcome > 0 ? outcome * win : outcome * risk, risk };
  };
  const dateFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
  const shortDate = (ms) => dateFmt.format(new Date(ms));
  const resultLetter = (b) => (b.outcome > 0 ? 'W' : b.outcome < 0 ? 'L' : 'P');

  function lean(counts) {
    if (!counts || counts.away === counts.home) return null;
    return counts.away > counts.home ? 'away' : 'home';
  }

  const gapOf = (counts) => Math.abs((counts?.away || 0) - (counts?.home || 0));

  // Both agree uses the smaller of the two gaps: the lead had to hold at both checkpoints.
  function pickFor(game, strat) {
    if (strat === 'pre') return { side: lean(game.pre), gap: gapOf(game.pre) };
    if (strat === 'tip') return { side: lean(game.atStart), gap: gapOf(game.atStart) };
    const a = lean(game.pre);
    return { side: a && a === lean(game.atStart) ? a : null, gap: Math.min(gapOf(game.pre), gapOf(game.atStart)) };
  }

  function gradeMargin(margin, line) {
    const one = (m) => (m > 1e-9 ? 1 : m < -1e-9 ? -1 : 0);
    if (Math.abs(Math.abs(line % 0.5) - 0.25) > 1e-6) return one(margin);
    return (one(margin - 0.25) + one(margin + 0.25)) / 2;
  }

  function settle(game, side) {
    const other = side === 'away' ? 'home' : 'away';
    const diff = game.score[side] - game.score[other];
    if (game.market === 'spread') {
      const line = side === 'away' ? game.awayLine : -game.awayLine;
      const outcome = gradeMargin(diff + line, line);
      return {
        outcome, ...pnlOf(outcome, SPREAD_PRICE), line: `${line > 0 ? '+' : ''}${line}`,
        kind: line < 0 ? 'fav' : line > 0 ? 'dog' : null,
      };
    }
    const odds = game.odds && game.odds[side];
    const otherOdds = game.odds && game.odds[other];
    if (!odds) return null;
    const outcome = diff > 0 ? 1 : diff < 0 ? -1 : 0;
    let kind = odds < 0 ? 'fav' : 'dog';
    if (otherOdds && otherOdds !== odds) kind = odds < otherOdds ? 'fav' : 'dog';
    return { outcome, ...pnlOf(outcome, odds), line: `ML ${odds > 0 ? '+' : ''}${odds}`, kind };
  }

  // One row per settled game, with each strategy's bet (or null when it had no pick).
  function rowsFor(minGap = roi.minGap, unfiltered = false) {
    const since = roi.range && !unfiltered ? Date.now() - roi.range * 86400000 : 0;
    const rows = [];
    for (const game of roi.games) {
      if (game.status !== 'final' || !game.score) continue;
      if (!unfiltered && roi.sport !== 'all' && game.sport !== roi.sport) continue;
      const startMs = Date.parse(game.start);
      if (startMs < since) continue;
      const bets = {};
      let any = false;
      for (const s of STRATS) {
        const { side, gap } = pickFor(game, s.id);
        bets[s.id] = null;
        if (!side || gap < minGap) continue;
        const bet = settle(game, side);
        if (!bet) continue;
        bets[s.id] = { ...bet, side, gap, sport: game.sport, team: title(game[side]) };
        any = true;
      }
      if (any) rows.push({ game, startMs, bets });
    }
    return rows.sort((a, b) => a.startMs - b.startMs);
  }

  function summarize(bets) {
    const s = { n: bets.length, w: 0, l: 0, p: 0, units: 0, risked: 0 };
    for (const b of bets) {
      if (b.outcome > 0) s.w += 1;
      else if (b.outcome < 0) s.l += 1;
      else s.p += 1;
      s.units += b.pnl;
      s.risked += b.outcome === 0 ? 0 : b.risk;
    }
    s.roi = s.risked ? s.units / s.risked : null;
    s.record = `${s.w}-${s.l}${s.p ? `-${s.p}` : ''}`;
    return s;
  }

  const betsOf = (rows, id, keep = () => true) => rows.map((r) => r.bets[id]).filter((b) => b && keep(b));

  // Board tiles get one expected-units number per 1u bet. Each factor (gap, sport, fav/dog)
  // nudges the overall average by its own lift, scaled by sample size so thin buckets barely move it.
  const EDGE_K = 20;
  let model = null;
  const gapLabel = (gap) => (GAP_BUCKETS.find(([lo, hi]) => gap >= lo && gap <= hi) || [])[2];
  const perBet = (bets) => {
    const units = bets.reduce((n, b) => n + b.pnl, 0);
    return { n: bets.length, avg: bets.length ? units / bets.length : 0 };
  };

  function buildModel() {
    const rows = rowsFor(1, true);
    model = {};
    for (const s of STRATS) {
      const bets = betsOf(rows, s.id);
      const group = (keyOf) => {
        const out = {};
        for (const b of bets) (out[keyOf(b)] ||= []).push(b);
        return Object.fromEntries(Object.entries(out).map(([k, list]) => [k, perBet(list)]));
      };
      model[s.id] = {
        overall: perBet(bets),
        sport: group((b) => b.sport),
        gap: group((b) => gapLabel(b.gap)),
        kind: group((b) => b.kind || 'none'),
      };
    }
    window.dispatchEvent(new Event('roi:ready'));
  }

  function estimate({ strategy = 'pre', sport, gap, kind }) {
    const m = model && model[strategy];
    if (!m || !m.overall.n || !gap) return null;
    const base = m.overall.avg;
    const parts = [
      ['Overall', m.overall],
      [gapLabel(gap), m.gap[gapLabel(gap)]],
      [sport, m.sport[sport]],
      [kind === 'fav' ? 'Favorites' : kind === 'dog' ? 'Underdogs' : null, kind ? m.kind[kind] : null],
    ].filter(([label, stat]) => label && stat && stat.n);
    let value = base;
    for (const [, stat] of parts.slice(1)) value += (stat.n / (stat.n + EDGE_K)) * (stat.avg - base);
    return {
      value,
      label: STRATS.find((s) => s.id === strategy).label,
      parts: parts.map(([label, stat]) => ({ label, avg: stat.avg, n: stat.n })),
    };
  }

  window.RoiEdge = { estimate, ready: () => !!model };

  function segHtml(map, current, attr) {
    return Object.entries(map).map(([value, label]) => {
      const on = String(value) === String(current);
      return `<button type="button" data-${attr}="${value}" class="${on ? 'on' : ''}" aria-pressed="${on}">${label}</button>`;
    }).join('');
  }

  function renderControls() {
    els.range.innerHTML = segHtml(RANGES, roi.range, 'range');
    els.gap.innerHTML = segHtml(GAPS, roi.minGap, 'gap');
    const sports = [...new Set(roi.games.filter((g) => g.status === 'final').map((g) => g.sport))].sort();
    if (roi.sport !== 'all' && !sports.includes(roi.sport)) roi.sport = 'all';
    els.sports.innerHTML = ['all', ...sports].map((sport) => {
      const on = roi.sport === sport ? ' on' : '';
      return `<button type="button" class="chip${on}" data-sport="${esc(sport)}">${sport === 'all' ? 'All sports' : esc(sport)}</button>`;
    }).join('');
    const live = inProgress().length;
    const gapNote = roi.minGap > 1 ? ` Only leads of ${roi.minGap}+ alerts.` : '';
    els.note.textContent = `Tail the side with more alerts: 1hr freeze counts until 60 min before start, Game time until start, Both agree bets only when they match.${gapNote} Favs and −110 spreads bet to win 1u, plus-money dogs risk 1u.${live ? ` ${live} in progress, graded at the final.` : ''}`;
  }

  function seriesFrom(rows) {
    const totals = { pre: 0, tip: 0, agree: 0 };
    return rows.map((row) => {
      for (const s of STRATS) if (row.bets[s.id]) totals[s.id] += row.bets[s.id].pnl;
      return { row, ...totals };
    });
  }

  function renderLegend(sums) {
    els.legend.innerHTML = STRATS.map((s) => {
      const sum = sums[s.id];
      const off = roi.hidden.has(s.id);
      return `<button type="button" class="legend-item${off ? ' off' : ''}" data-series="${s.id}" aria-pressed="${!off}" style="--c:${s.color}">
        <span class="dot"></span>
        <span class="legend-text"><b>${s.label}</b><span>${sum.record} · ${pct(sum.roi)}</span></span>
        <strong class="${tone(sum.units)}">${signed(sum.units)}u</strong>
      </button>`;
    }).join('');
  }

  let chartPoints = [];
  let chartGeom = null;

  function niceStep(raw) {
    const pow = 10 ** Math.floor(Math.log10(raw || 1));
    const f = raw / pow;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow;
  }

  function renderChart(points) {
    chartPoints = points;
    if (!points.length) {
      chartGeom = null;
      els.chart.innerHTML = `<div class="roi-empty">${roi.loaded ? 'No settled picks for this filter yet.' : 'Loading results…'}</div>`;
      return;
    }
    const width = Math.max(280, els.chart.clientWidth || 600);
    const height = Math.max(140, els.chart.clientHeight || 300);
    const pad = { l: 40, r: 12, t: 14, b: 26 };
    const visible = STRATS.filter((s) => !roi.hidden.has(s.id));
    const values = [0];
    for (const p of points) for (const s of visible) values.push(p[s.id]);
    let lo = Math.min(...values);
    let hi = Math.max(...values);
    if (hi - lo < 2) { hi += 1; lo -= 1; }
    const span = hi - lo;
    hi += span * 0.08;
    lo -= span * 0.08;
    const n = points.length;
    const x = (i) => pad.l + (n === 1 ? (width - pad.l - pad.r) / 2 : (i / (n - 1)) * (width - pad.l - pad.r));
    const y = (v) => pad.t + ((hi - v) / (hi - lo)) * (height - pad.t - pad.b);

    const step = niceStep((hi - lo) / 4);
    const ticks = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
    const grid = ticks.map((v) => `<line x1="${pad.l}" x2="${width - pad.r}" y1="${y(v)}" y2="${y(v)}" class="${Math.abs(v) < 1e-9 ? 'zero' : 'grid'}"/>
      <text x="${pad.l - 6}" y="${y(v) + 3.5}" class="ylabel">${v > 0 ? '+' : ''}${Number(v.toFixed(1))}</text>`).join('');

    const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((width - pad.l) / 70))));
    let lastDay = '';
    const xlabels = points.map((p, i) => {
      const day = shortDate(p.row.startMs);
      if (day === lastDay || i % labelEvery) return '';
      lastDay = day;
      return `<text x="${x(i)}" y="${height - 8}" class="xlabel">${day}</text>`;
    }).join('');

    const lines = visible.map((s) => {
      const d = n === 1
        ? `M${x(0).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(points[0][s.id]).toFixed(1)}`
        : points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[s.id]).toFixed(1)}`).join('');
      return `<path d="${d}" stroke="${s.color}" class="series main"/>`;
    }).join('');

    // A dot wherever a strategy actually bet, so every change on every line can be inspected.
    const marks = [];
    for (const s of visible) {
      points.forEach((p, i) => {
        const bet = p.row.bets[s.id];
        if (bet) marks.push({ s, i, bet, total: p[s.id], cx: x(i), cy: y(p[s.id]) });
      });
    }
    const dots = marks.map((m) => `<circle class="pt" cx="${m.cx.toFixed(1)}" cy="${m.cy.toFixed(1)}" r="2.6" fill="${m.s.color}"/>`).join('');

    chartGeom = { pad, width, height, marks };
    els.chart.innerHTML = `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Running units won by strategy">
      ${grid}${xlabels}${lines}${dots}
      <g class="cursor" hidden><line class="cursor-line" y1="${pad.t}" y2="${height - pad.b}"/><circle class="cursor-dot" r="6"/></g>
    </svg><div class="roi-tip" hidden></div>`;
  }

  function showTip(clientX, clientY) {
    if (!chartGeom || !chartGeom.marks.length) return;
    const svg = els.chart.querySelector('svg');
    const rect = svg.getBoundingClientRect();
    const sx = chartGeom.width / rect.width;
    const sy = chartGeom.height / rect.height;
    const px = (clientX - rect.left) * sx;
    const py = (clientY - rect.top) * sy;
    let best = null;
    let bestD = Infinity;
    for (const m of chartGeom.marks) {
      const d = (m.cx - px) ** 2 + ((m.cy - py) * 0.6) ** 2;
      if (d < bestD) { bestD = d; best = m; }
    }
    if (!best) return;
    const cursor = svg.querySelector('.cursor');
    cursor.hidden = false;
    const line = cursor.querySelector('line');
    line.setAttribute('x1', best.cx);
    line.setAttribute('x2', best.cx);
    const dot = cursor.querySelector('circle');
    dot.setAttribute('cx', best.cx);
    dot.setAttribute('cy', best.cy);
    dot.setAttribute('fill', best.s.color);

    const { bet, s } = best;
    const { game, startMs } = chartPoints[best.i].row;
    const r = resultLetter(bet);
    const tip = els.chart.querySelector('.roi-tip');
    tip.hidden = false;
    tip.style.setProperty('--c', s.color);
    tip.innerHTML = `<div class="tip-head"><span class="dot"></span><span>${s.label}</span><b class="tip-change ${tone(bet.pnl)}">${signed(bet.pnl)}u</b></div>
      <div class="tip-pick"><span class="pill ${r}">${r}</span><b>${esc(bet.team)} ${esc(bet.line)}</b></div>
      <div class="tip-sub">${esc(title(game.away))} @ ${esc(title(game.home))} · final ${game.score.away}-${game.score.home}</div>
      <div class="tip-sub">${esc(game.sport)} · ${shortDate(startMs)} · ${bet.kind || ''}${bet.kind ? ' · ' : ''}gap ${bet.gap}</div>
      <div class="tip-total">Running total <b class="${tone(best.total)}">${signed(best.total)}u</b></div>`;
    const box = els.chart.getBoundingClientRect();
    const dotX = rect.left - box.left + best.cx / sx;
    const dotY = rect.top - box.top + best.cy / sy;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const gap = 12;
    const left = Math.min(Math.max(dotX - w / 2, 4), box.width - w - 4);
    const above = dotY - h - gap;
    tip.style.left = `${left}px`;
    tip.style.top = `${above >= 0 ? above : dotY + gap}px`;
  }

  function hideTip() {
    const tip = els.chart.querySelector('.roi-tip');
    const cursor = els.chart.querySelector('.cursor');
    if (tip) tip.hidden = true;
    if (cursor) cursor.hidden = true;
  }

  function cell(s, best) {
    if (!s.n) return '<td class="empty">—</td>';
    return `<td class="${best ? 'best' : ''}"><b class="${tone(s.units)}">${signed(s.units)}u</b><small>${s.record} · ${pct(s.roi)}</small></td>`;
  }

  function cmpTable(rowsSpec) {
    const head = `<tr><th></th>${STRATS.map((s) => `<th style="--c:${s.color}"><span class="dot"></span>${s.label}</th>`).join('')}</tr>`;
    const body = rowsSpec.map(([label, sums]) => {
      const played = sums.filter((s) => s.n);
      const top = Math.max(...played.map((s) => s.units));
      const leaders = played.filter((s) => Math.abs(s.units - top) < 0.005);
      const marked = top > 0.005 && played.length > 1 && leaders.length < played.length;
      return `<tr><th>${label}</th>${sums.map((s) => cell(s, marked && leaders.includes(s))).join('')}</tr>`;
    }).join('');
    return `<table class="cmp"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  function renderSide(rows) {
    const per = (keep) => STRATS.map((s) => summarize(betsOf(rows, s.id, keep)));
    const overall = cmpTable([
      ['All picks', per()],
      ['Favorites', per((b) => b.kind === 'fav')],
      ['Underdogs', per((b) => b.kind === 'dog')],
    ]);
    const everyGap = rowsFor(1);
    const gap = cmpTable(GAP_BUCKETS.map(([lo, hi, label]) => [
      label,
      STRATS.map((s) => summarize(betsOf(everyGap, s.id, (b) => b.gap >= lo && b.gap <= hi))),
    ]));
    const sports = [...new Set(rows.map((r) => r.game.sport))].sort();
    const bySport = sports.length ? cmpTable(sports.map((sport) => [
      `<span class="chip sport-tag" data-sport="${esc(sport)}">${esc(sport)}</span>`,
      STRATS.map((s) => summarize(betsOf(rows.filter((r) => r.game.sport === sport), s.id))),
    ])) : '';
    const recent = rows.slice(-15).reverse().map((row) => {
      const g = row.game;
      const cells = STRATS.map((s) => {
        const b = row.bets[s.id];
        if (!b) return '<span class="rc none">—</span>';
        const r = resultLetter(b);
        return `<span class="rc" title="${esc(`${s.label}: ${b.team} ${b.line} · ${signed(b.pnl)}u`)}"><span class="pill ${r}">${r}</span><small class="${tone(b.pnl)}">${signed(b.pnl, 1)}</small></span>`;
      }).join('');
      return `<div class="recent-game">
        <span class="recent-pick"><b>${esc(title(g.away))} @ ${esc(title(g.home))}</b><small>${g.justIn ? '<span class="just-in">Just in</span> · ' : ''}${esc(g.sport)} · ${shortDate(row.startMs)} · ${g.score.away}-${g.score.home}</small></span>
        ${cells}
      </div>`;
    }).join('');
    const recentHead = `<div class="recent-game recent-head"><span></span>${STRATS.map((s) => `<span class="rc" style="--c:${s.color}"><span class="dot"></span>${s.label.split(' ')[0]}</span>`).join('')}</div>`;

    els.side.innerHTML = `<div class="side-col">
      <section class="panel desk-only"><h3>Overall</h3>${overall}</section>
      ${recent ? `<section class="panel recent-panel"><h3>Latest results</h3>${recentHead}<div class="recent-rows">${recent}</div></section>` : ''}
    </div><div class="side-col">
      <section class="panel gap-panel"><h3>By alert gap <span class="panel-sub">4–0 and 60–56 both = 4 · Both agree uses the smaller gap</span></h3>${gap}</section>
      ${bySport ? `<section class="panel desk-only"><h3>By sport</h3>${bySport}</section>` : ''}
    </div>`;
    fitRecent();
  }

  function fitRecent() {
    const list = els.side.querySelector('.recent-rows');
    const cls = document.body.classList;
    if (!list || !(cls.contains('roi-fit') || cls.contains('roi-phone'))) return;
    while (list.children.length > 1 && list.scrollHeight > list.clientHeight + 1) list.lastElementChild.remove();
  }

  function render() {
    if (!els.view || els.view.hidden) return;
    document.body.classList.toggle('roi-fit', fitQuery.matches);
    document.body.classList.toggle('roi-phone', phoneQuery.matches);
    renderControls();
    if (roi.error && !roi.games.length) {
      els.chart.innerHTML = `<div class="roi-empty">${esc(roi.error)}</div>`;
      els.legend.innerHTML = '';
      els.side.innerHTML = '';
      return;
    }
    const rows = rowsFor();
    const sums = Object.fromEntries(STRATS.map((s) => [s.id, summarize(betsOf(rows, s.id))]));
    renderLegend(sums);
    renderChart(seriesFrom(rows));
    renderSide(rows);
  }

  function inProgress() {
    const now = Date.now();
    return roi.games.filter((g) => g.status === 'pending' && Date.parse(g.start) <= now);
  }

  // Grade finished games straight from ESPN so results land the moment a game ends,
  // without waiting for the scheduled job to commit them.
  async function gradeLive() {
    const core = window.RoiCore;
    const due = inProgress().filter((g) => core && core.BOARDS[g.sport]);
    if (!due.length) return false;
    const boards = new Map();
    const board = (sport, date) => {
      const key = `${sport}|${date}`;
      if (!boards.has(key)) {
        boards.set(key, fetch(core.scoreboardUrl(sport, date), { cache: 'no-store' })
          .then((res) => (res.ok ? res.json() : Promise.reject(new Error(res.status))))
          .then(core.parseEvents)
          .catch(() => null));
      }
      return boards.get(key);
    };
    let changed = false;
    await Promise.all(due.map(async (game) => {
      const lists = await Promise.all(core.datesFor(Date.parse(game.start)).map((d) => board(game.sport, d)));
      if (lists.some((l) => l == null)) return;
      const result = core.resultFrom(game, lists.flat());
      if (!result) return;
      game.status = result.status;
      game.espn = result.espn;
      if (result.score) game.score = result.score;
      game.justIn = true;
      changed = true;
    }));
    return changed;
  }

  async function load() {
    try {
      const res = await fetch(`roi/games.json?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`Results ${res.status}`);
      const data = await res.json();
      roi.games = Array.isArray(data.games) ? data.games : [];
      roi.error = '';
    } catch (err) {
      roi.error = `Could not load results (${err.message}).`;
    }
    roi.loaded = true;
    buildModel();
    render();
    if (location.hash === '#roi' && await gradeLive()) {
      buildModel();
      render();
    }
  }

  els.range.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-range]');
    if (!btn) return;
    roi.range = Number(btn.dataset.range);
    render();
  });
  els.gap.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gap]');
    if (!btn) return;
    roi.minGap = Number(btn.dataset.gap);
    render();
  });
  els.sports.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sport]');
    if (!btn) return;
    roi.sport = btn.dataset.sport;
    render();
  });
  els.legend.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-series]');
    if (!btn) return;
    const id = btn.dataset.series;
    if (roi.hidden.has(id)) roi.hidden.delete(id);
    else if (roi.hidden.size < STRATS.length - 1) roi.hidden.add(id);
    render();
  });
  els.chart.addEventListener('pointermove', (e) => showTip(e.clientX, e.clientY));
  els.chart.addEventListener('pointerdown', (e) => showTip(e.clientX, e.clientY));
  els.chart.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hideTip(); });

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(render, 120);
  });

  window.roiTab = {
    show() {
      render();
      gradeLive().then((changed) => {
        if (!changed) return;
        buildModel();
        render();
      }).catch(() => {});
    },
    refresh: load,
  };

  let lastLoad = Date.now();
  setInterval(async () => {
    if (document.hidden || !roi.loaded) return;
    if (Date.now() - lastLoad >= 5 * 60000) {
      lastLoad = Date.now();
      load();
    } else if (location.hash === '#roi' && await gradeLive()) {
      buildModel();
      render();
    }
  }, 60000);

  function route() {
    const tab = location.hash === '#roi' ? 'roi' : location.hash === '#heat' ? 'heat' : 'board';
    $('boardView').hidden = tab !== 'board';
    els.view.hidden = tab !== 'roi';
    const heatView = $('heatView');
    if (heatView) heatView.hidden = tab !== 'heat';
    document.body.classList.toggle('roi-mode', tab === 'roi');
    document.body.classList.toggle('heat-mode', tab === 'heat');
    for (const link of document.querySelectorAll('.tab')) {
      const on = link.dataset.tab === tab;
      link.classList.toggle('on', on);
      if (on) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (tab === 'roi') window.roiTab.show();
    if (tab === 'heat' && window.heatTab) window.heatTab.show();
  }
  window.addEventListener('hashchange', route);
  route();
  load();
})();

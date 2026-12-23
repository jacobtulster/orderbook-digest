(() => {
  const SPREAD_PRICE = -110;
  const STRATEGIES = {
    pre: { label: '1hr freeze', blurb: 'Tail the side with more alerts at the 1hr-before freeze.' },
    tip: { label: 'Game time', blurb: 'Tail the side with more alerts up to game start.' },
    agree: { label: 'Both agree', blurb: 'Only bet when the 1hr freeze and game time leans match.' },
  };
  const SERIES = [
    { id: 'all', label: 'All picks', color: '#34d399' },
    { id: 'fav', label: 'Favs', color: '#1fd1ff' },
    { id: 'dog', label: 'Dogs', color: '#ff9f1c' },
  ];
  const RANGES = { 7: '7D', 30: '30D', 0: 'All' };
  const GAPS = { 1: 'Any gap', 2: '2+', 4: '4+', 10: '10+' };
  const GAP_BUCKETS = [[1, 1, 'Gap of 1'], [2, 3, 'Gap 2–3'], [4, 9, 'Gap 4–9'], [10, Infinity, 'Gap 10+']];

  const roi = {
    games: [],
    updatedAt: null,
    strategy: 'pre',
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
    strategy: $('roiStrategy'),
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

  function lean(counts) {
    if (!counts || counts.away === counts.home) return null;
    return counts.away > counts.home ? 'away' : 'home';
  }

  function pickFor(game, strategy) {
    if (strategy === 'pre') return lean(game.pre);
    if (strategy === 'tip') return lean(game.atStart);
    const a = lean(game.pre);
    return a && a === lean(game.atStart) ? a : null;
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

  function gapOf(game, strategy) {
    const counts = strategy === 'pre' ? game.pre : game.atStart;
    return Math.abs((counts?.away || 0) - (counts?.home || 0));
  }

  function betsFor(strategy, sport = roi.sport, range = roi.range, minGap = roi.minGap) {
    const since = range ? Date.now() - range * 86400000 : 0;
    const out = [];
    for (const game of roi.games) {
      if (game.status !== 'final' || !game.score) continue;
      if (sport !== 'all' && game.sport !== sport) continue;
      const startMs = Date.parse(game.start);
      if (startMs < since) continue;
      const side = pickFor(game, strategy);
      if (!side) continue;
      const gap = gapOf(game, strategy === 'tip' ? 'tip' : 'pre');
      if (gap < minGap) continue;
      const bet = settle(game, side);
      if (!bet) continue;
      out.push({ ...bet, game, side, startMs, gap, team: title(game[side]), opp: title(game[side === 'away' ? 'home' : 'away']) });
    }
    return out.sort((a, b) => a.startMs - b.startMs);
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

  function segHtml(map, current, attr) {
    return Object.entries(map).map(([value, label]) => {
      const text = typeof label === 'string' ? label : label.label;
      const on = String(value) === String(current);
      return `<button type="button" data-${attr}="${value}" class="${on ? 'on' : ''}" aria-pressed="${on}">${text}</button>`;
    }).join('');
  }

  function renderControls() {
    els.strategy.innerHTML = segHtml(STRATEGIES, roi.strategy, 'strategy');
    els.range.innerHTML = segHtml(RANGES, roi.range, 'range');
    els.gap.innerHTML = segHtml(GAPS, roi.minGap, 'gap');
    const sports = [...new Set(roi.games.filter((g) => g.status === 'final').map((g) => g.sport))].sort();
    if (roi.sport !== 'all' && !sports.includes(roi.sport)) roi.sport = 'all';
    els.sports.innerHTML = ['all', ...sports].map((sport) => {
      const on = roi.sport === sport ? ' on' : '';
      return `<button type="button" class="chip${on}" data-sport="${esc(sport)}">${sport === 'all' ? 'All sports' : esc(sport)}</button>`;
    }).join('');
    const live = inProgress().length;
    const updated = live ? ` · ${live} in progress, graded automatically at the final` : '';
    const gapNote = roi.minGap > 1 ? ` Only games where the leader is ahead by ${roi.minGap}+ alerts.` : '';
    els.note.textContent = `${STRATEGIES[roi.strategy].blurb}${gapNote} Favs and −110 spreads bet to win 1u, plus-money dogs risk 1u · moneylines at the alert price${updated}`;
  }

  function seriesFrom(bets) {
    const totals = { all: 0, fav: 0, dog: 0 };
    return bets.map((bet) => {
      totals.all += bet.pnl;
      if (bet.kind) totals[bet.kind] += bet.pnl;
      return { bet, all: totals.all, fav: totals.fav, dog: totals.dog };
    });
  }

  function renderLegend(points, summaries) {
    els.legend.innerHTML = SERIES.map((s) => {
      const last = points.length ? points[points.length - 1][s.id] : 0;
      const off = roi.hidden.has(s.id);
      const sum = summaries[s.id];
      return `<button type="button" class="legend-item${off ? ' off' : ''}" data-series="${s.id}" aria-pressed="${!off}" style="--c:${s.color}">
        <span class="dot"></span>
        <span class="legend-text"><b>${s.label}</b><span>${sum.record} · ${pct(sum.roi)}</span></span>
        <strong class="${tone(last)}">${signed(last)}u</strong>
      </button>`;
    }).join('');
  }

  let chartPoints = [];
  let chartGeom = null;

  function renderChart(points) {
    chartPoints = points;
    if (!points.length) {
      chartGeom = null;
      els.chart.innerHTML = `<div class="roi-empty">${roi.loaded ? 'No settled picks for this filter yet.' : 'Loading results…'}</div>`;
      return;
    }
    const width = Math.max(280, els.chart.clientWidth || 600);
    const height = Math.max(220, els.chart.clientHeight || 300);
    const pad = { l: 40, r: 12, t: 14, b: 26 };
    const visible = SERIES.filter((s) => !roi.hidden.has(s.id));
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
      const day = shortDate(p.bet.startMs);
      if (day === lastDay || i % labelEvery) return '';
      lastDay = day;
      return `<text x="${x(i)}" y="${height - 8}" class="xlabel">${day}</text>`;
    }).join('');

    const lines = visible.map((s) => {
      const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[s.id]).toFixed(1)}`).join('');
      const start = `M${x(0).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(points[0][s.id]).toFixed(1)}`;
      return `<path d="${n === 1 ? start : d}" stroke="${s.color}" class="series${s.id === 'all' ? ' main' : ''}"/>`;
    }).join('');

    chartGeom = { x, y, pad, width, height, n, visible };
    els.chart.innerHTML = `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Running units won">
      ${grid}${xlabels}${lines}
      <g class="cursor" hidden><line class="cursor-line" y1="${pad.t}" y2="${height - pad.b}"/>${visible.map((s) => `<circle r="4" fill="${s.color}" data-s="${s.id}"/>`).join('')}</g>
    </svg><div class="roi-tip" hidden></div>`;
  }

  function niceStep(raw) {
    const pow = 10 ** Math.floor(Math.log10(raw || 1));
    const f = raw / pow;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow;
  }

  function showTip(clientX) {
    if (!chartGeom || !chartPoints.length) return;
    const svg = els.chart.querySelector('svg');
    const rect = svg.getBoundingClientRect();
    const px = ((clientX - rect.left) / rect.width) * chartGeom.width;
    const { x, y, n, pad, width } = chartGeom;
    const frac = n === 1 ? 0 : (px - pad.l) / (width - pad.l - pad.r);
    const i = Math.max(0, Math.min(n - 1, Math.round(frac * (n - 1))));
    const p = chartPoints[i];
    const cursor = svg.querySelector('.cursor');
    cursor.hidden = false;
    cursor.querySelector('line').setAttribute('x1', x(i));
    cursor.querySelector('line').setAttribute('x2', x(i));
    for (const c of cursor.querySelectorAll('circle')) {
      c.setAttribute('cx', x(i));
      c.setAttribute('cy', y(p[c.dataset.s]));
    }
    const b = p.bet;
    const res = b.outcome > 0 ? 'W' : b.outcome < 0 ? 'L' : 'P';
    const tip = els.chart.querySelector('.roi-tip');
    tip.hidden = false;
    tip.innerHTML = `<div class="tip-head"><span class="pill ${res}">${res}</span><b>${esc(b.team)} ${esc(b.line)}</b></div>
      <div class="tip-sub">${esc(b.game.sport)} · vs ${esc(b.opp)} · ${shortDate(b.startMs)} · ${b.game.score[b.side]}-${b.game.score[b.side === 'away' ? 'home' : 'away']}</div>
      <div class="tip-vals">${chartGeom.visible.map((s) => `<span style="--c:${s.color}">${s.label} <b>${signed(p[s.id])}u</b></span>`).join('')}</div>`;
    const left = (x(i) / width) * rect.width;
    const half = tip.offsetWidth / 2 + 4;
    tip.style.left = `${Math.min(Math.max(left, half), rect.width - half)}px`;
  }

  function hideTip() {
    const tip = els.chart.querySelector('.roi-tip');
    const cursor = els.chart.querySelector('.cursor');
    if (tip) tip.hidden = true;
    if (cursor) cursor.hidden = true;
  }

  function statBlock(label, s, extra = '') {
    return `<div class="mini ${extra}">
      <span class="mini-label">${label}</span>
      <strong class="${tone(s.units)}">${signed(s.units)}u</strong>
      <span class="mini-sub">${s.record} · ${pct(s.roi)} ROI</span>
    </div>`;
  }

  function verdict(a, b, aLabel, bLabel) {
    if (!a.n && !b.n) return 'No picks yet';
    const diff = a.units - b.units;
    if (Math.abs(diff) < 0.005) return 'Dead even so far';
    return `${diff > 0 ? aLabel : bLabel} ahead by ${Math.abs(diff).toFixed(2)}u`;
  }

  function renderSide(bets, summaries) {
    const all = summaries.all;
    const fav = summaries.fav;
    const dog = summaries.dog;
    const pre = summarize(betsFor('pre'));
    const tip = summarize(betsFor('tip'));
    const sports = {};
    for (const b of bets) (sports[b.game.sport] ||= []).push(b);
    const sportRows = Object.entries(sports)
      .map(([sport, list]) => [sport, summarize(list)])
      .sort((a, b) => b[1].units - a[1].units)
      .map(([sport, s]) => `<div class="row"><span class="chip sport-tag" data-sport="${esc(sport)}">${esc(sport)}</span><span>${s.record}</span><span class="roi-pct">${pct(s.roi)}</span><b class="${tone(s.units)}">${signed(s.units)}u</b></div>`)
      .join('');
    const everyGap = betsFor(roi.strategy, roi.sport, roi.range, 1);
    const gapRows = GAP_BUCKETS.map(([lo, hi, label]) => {
      const s = summarize(everyGap.filter((b) => b.gap >= lo && b.gap <= hi));
      return `<div class="row gap-row"><span>${label}</span><span>${s.record}</span><span class="roi-pct">${pct(s.roi)}</span><b class="${tone(s.units)}">${signed(s.units)}u</b></div>`;
    }).join('');
    const recent = bets.slice(-15).reverse().map((b) => {
      const res = b.outcome > 0 ? 'W' : b.outcome < 0 ? 'L' : 'P';
      return `<div class="row recent-row"><span class="pill ${res}">${res}</span>
        <span class="recent-pick"><b>${esc(b.team)} ${esc(b.line)}</b><small>${b.game.justIn ? '<span class="just-in">Just in</span> · ' : ''}${esc(b.game.sport)} · ${shortDate(b.startMs)}${b.kind ? ` · ${b.kind}` : ''}</small></span>
        <b class="${tone(b.pnl)}">${signed(b.pnl)}u</b></div>`;
    }).join('');

    els.side.innerHTML = `<div class="side-col">
      <section class="panel headline desk-only">
        <span class="mini-label">${esc(STRATEGIES[roi.strategy].label)} units</span>
        <strong class="big ${tone(all.units)}">${signed(all.units)}u</strong>
        <div class="headline-sub"><span>${all.record}</span><span>${pct(all.roi)} ROI</span><span>${all.n} picks</span></div>
      </section>
      <section class="panel desk-only">
        <h3>Fav vs Dog</h3>
        <div class="duo">${statBlock('Favorites', fav, fav.units > dog.units && fav.n ? 'lead fav' : 'fav')}${statBlock('Underdogs', dog, dog.units > fav.units && dog.n ? 'lead dog' : 'dog')}</div>
        <p class="verdict">${verdict(fav, dog, 'Favs', 'Dogs')}</p>
      </section>
      <section class="panel desk-only">
        <h3>1hr freeze vs Game time</h3>
        <div class="duo">${statBlock('1hr freeze', pre, pre.units > tip.units && pre.n ? 'lead' : '')}${statBlock('Game time', tip, tip.units > pre.units && tip.n ? 'lead' : '')}</div>
        <p class="verdict">${verdict(pre, tip, '1hr freeze', 'Game time')}</p>
      </section>
      ${recent ? `<section class="panel recent-panel"><h3>Latest results</h3><div class="rows recent-rows">${recent}</div></section>` : ''}
    </div><div class="side-col">
      <section class="panel gap-panel">
        <h3>By alert gap <span class="panel-sub">leader's lead · 4–0 and 60–56 both = 4</span></h3>
        <div class="rows">${gapRows}</div>
      </section>
      ${sportRows ? `<section class="panel desk-only"><h3>By sport</h3><div class="rows">${sportRows}</div></section>` : ''}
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
    const bets = betsFor(roi.strategy);
    const summaries = {
      all: summarize(bets),
      fav: summarize(bets.filter((b) => b.kind === 'fav')),
      dog: summarize(bets.filter((b) => b.kind === 'dog')),
    };
    const points = seriesFrom(bets);
    renderLegend(points, summaries);
    renderChart(points);
    renderSide(bets, summaries);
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
      roi.updatedAt = data.updatedAt || null;
      roi.error = '';
    } catch (err) {
      roi.error = `Could not load results (${err.message}).`;
    }
    roi.loaded = true;
    render();
    if (await gradeLive()) render();
  }

  els.strategy.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-strategy]');
    if (!btn) return;
    roi.strategy = btn.dataset.strategy;
    render();
  });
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
    else if (roi.hidden.size < SERIES.length - 1) roi.hidden.add(id);
    render();
  });
  els.chart.addEventListener('pointermove', (e) => showTip(e.clientX));
  els.chart.addEventListener('pointerdown', (e) => showTip(e.clientX));
  els.chart.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hideTip(); });

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(render, 120);
  });

  window.roiTab = {
    show() {
      render();
      if (!roi.loaded) load();
    },
    refresh: load,
  };

  let lastLoad = Date.now();
  setInterval(async () => {
    if (document.hidden || !els.view || els.view.hidden || !roi.loaded) return;
    if (Date.now() - lastLoad >= 5 * 60000) {
      lastLoad = Date.now();
      load();
    } else if (await gradeLive()) {
      render();
    }
  }, 60000);

  function route() {
    const tab = location.hash === '#roi' ? 'roi' : 'board';
    $('boardView').hidden = tab !== 'board';
    els.view.hidden = tab !== 'roi';
    document.body.classList.toggle('roi-mode', tab === 'roi');
    for (const link of document.querySelectorAll('.tab')) {
      const on = link.dataset.tab === tab;
      link.classList.toggle('on', on);
      if (on) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (tab === 'roi') window.roiTab.show();
  }
  window.addEventListener('hashchange', route);
  route();
})();

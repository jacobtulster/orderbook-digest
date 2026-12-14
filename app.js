const FEED = 'https://orderbook-pings.fly.dev';

const state = {
  alerts: [],
  window: '24h',
  sport: 'all',
  sort: 'recent',
  query: '',
  backfill: null,
  updatedAt: null,
};

const els = {
  games: document.getElementById('games'),
  sports: document.getElementById('sports'),
  search: document.getElementById('search'),
  sort: document.getElementById('sort'),
  liveBadge: document.getElementById('liveBadge'),
  updatedAt: document.getElementById('updatedAt'),
  statusLine: document.getElementById('statusLine'),
  statGames: document.getElementById('statGames'),
  statAlerts: document.getElementById('statAlerts'),
  statLeans: document.getElementById('statLeans'),
  statLast: document.getElementById('statLast'),
  windowSeg: document.getElementById('windowSeg'),
};

function pretty(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\bVs\b/g, 'vs');
}

function ago(ts) {
  const ms = Date.now() - Date.parse(ts);
  if (!Number.isFinite(ms)) return '';
  const min = Math.round(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 36) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

function inWindow(alert) {
  const t = Date.parse(alert.ts);
  if (!Number.isFinite(t)) return false;
  if (state.window === 'all') return true;
  if (state.window === '6h') return Date.now() - t <= 6 * 3600000;
  if (state.window === '24h') return Date.now() - t <= 24 * 3600000;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return t >= start.getTime();
}

function gameKey(alert) {
  return alert.gameId || `${alert.sport}|${alert.matchup}`;
}

function canonicalName(name, names) {
  const raw = String(name || '').trim();
  const lower = raw.toLowerCase();
  if (!lower) return raw;
  let best = raw;
  for (const other of names) {
    const candidate = String(other || '').trim();
    const otherLower = candidate.toLowerCase();
    if (!otherLower || otherLower === lower || candidate.length <= best.length) continue;
    const first = otherLower.split(/\s+/)[0];
    if (otherLower.startsWith(`${lower} `) || first === lower) best = candidate;
  }
  return best;
}

function groupGames(alerts) {
  const map = new Map();
  for (const alert of alerts) {
    const key = gameKey(alert);
    if (!map.has(key)) {
      map.set(key, {
        key,
        sport: alert.sport || alert.league || 'Sport',
        matchup: alert.matchup || 'Unknown game',
        url: alert.url || '',
        lastTs: alert.ts,
        alerts: [],
        sides: new Map(),
        rawSides: [],
      });
    }
    const game = map.get(key);
    game.alerts.push(alert);
    if (alert.ts > game.lastTs) game.lastTs = alert.ts;
    if (alert.url) game.url = alert.url;
    if (alert.matchup) game.matchup = alert.matchup;
    if (alert.sport) game.sport = alert.sport;

    const addSide = (name, takeAlert) => {
      const label = String(name || '').trim();
      if (!label) return;
      game.rawSides.push({ label, takeAlert });
    };

    addSide(alert.team, alert);
    addSide(alert.opponent, null);
  }

  return [...map.values()].map((game) => {
    const labels = game.rawSides.map((row) => row.label);
    for (const row of game.rawSides) {
      const label = canonicalName(row.label, labels);
      const id = label.toLowerCase();
      if (!game.sides.has(id)) {
        game.sides.set(id, {
          name: label,
          count: 0,
          moneyline: 0,
          spread: 0,
          other: 0,
          lastTake: '',
        });
      }
      if (!row.takeAlert) continue;
      const side = game.sides.get(id);
      side.count += 1;
      side.name = label;
      side.lastTake = row.takeAlert.take;
      if (row.takeAlert.kind === 'moneyline') side.moneyline += 1;
      else if (row.takeAlert.kind === 'spread') side.spread += 1;
      else side.other += 1;
    }
    const sides = [...game.sides.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const total = sides.reduce((n, s) => n + s.count, 0);
    const top = sides[0] || { count: 0, name: '' };
    const second = sides[1] || { count: 0, name: '' };
    const share = total ? top.count / total : 0;
    return { ...game, sides, total, top, second, share };
  });
}

function visibleAlerts() {
  const q = state.query.trim().toLowerCase();
  return state.alerts.filter((alert) => {
    if (!inWindow(alert)) return false;
    if (state.sport !== 'all' && alert.sport !== state.sport) return false;
    if (!q) return true;
    return [alert.matchup, alert.team, alert.opponent, alert.take, alert.sport]
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
}

function sortGames(games) {
  const copy = games.slice();
  if (state.sort === 'alerts') copy.sort((a, b) => b.total - a.total || b.lastTs.localeCompare(a.lastTs));
  else if (state.sort === 'lean') copy.sort((a, b) => b.share - a.share || b.total - a.total);
  else if (state.sort === 'split') copy.sort((a, b) => Math.abs(0.5 - a.share) - Math.abs(0.5 - b.share) || b.total - a.total);
  else copy.sort((a, b) => b.lastTs.localeCompare(a.lastTs));
  return copy;
}

function renderSports() {
  const sports = [...new Set(state.alerts.filter(inWindow).map((a) => a.sport).filter(Boolean))].sort();
  const chips = ['all', ...sports];
  els.sports.innerHTML = chips.map((sport) => {
    const label = sport === 'all' ? 'All sports' : sport;
    const on = state.sport === sport ? ' on' : '';
    return `<button type="button" class="chip${on}" data-sport="${sport}">${label}</button>`;
  }).join('');
}

function sideHtml(side, lead) {
  if (!side) {
    return `<div class="side"><div class="label">Other side</div><div class="name">No takes yet</div><div class="count">0</div></div>`;
  }
  const bits = [];
  if (side.moneyline) bits.push(`${side.moneyline} ML`);
  if (side.spread) bits.push(`${side.spread} spread`);
  if (side.other) bits.push(`${side.other} other`);
  return `<div class="side${lead ? ' lead' : ''}">
    <div class="label">Take ${escapeHtml(side.name)}</div>
    <div class="name">${escapeHtml(side.name)}</div>
    <div class="count">${side.count}</div>
    <div class="meta">${bits.join(' · ') || 'No market split'}${side.lastTake ? ` · last ${escapeHtml(side.lastTake)}` : ''}</div>
  </div>`;
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function render() {
  renderSports();
  const games = sortGames(groupGames(visibleAlerts()));
  const leans = games.filter((g) => g.total >= 3 && g.share >= 0.65).length;
  els.statGames.textContent = String(games.length);
  els.statAlerts.textContent = String(games.reduce((n, g) => n + g.total, 0));
  els.statLeans.textContent = String(leans);
  const last = state.alerts.reduce((best, a) => (!best || a.ts > best ? a.ts : best), '');
  els.statLast.textContent = last ? ago(last) : '—';

  const backfill = state.backfill || {};
  if (backfill.state === 'running') {
    els.statusLine.textContent = `Live feed is loading history · ${backfill.fetched || 0} messages read · ${state.alerts.length} takes so far`;
  } else {
    els.statusLine.textContent = `${games.length} game${games.length === 1 ? '' : 's'} in this view`;
  }

  if (!games.length) {
    els.games.innerHTML = `<div class="empty">No take alerts match these filters.</div>`;
    return;
  }

  els.games.innerHTML = games.map((game) => {
    const left = game.sides[0];
    const right = game.sides[1];
    const leftPct = game.total ? Math.round((left.count / game.total) * 100) : 0;
    const rightPct = game.total && right ? Math.round((right.count / game.total) * 100) : 0;
    const tied = left && right && left.count === right.count;
    const leanText = tied
      ? `Split evenly at <strong>${left.count}</strong> each`
      : `Leaning <strong>take ${escapeHtml(left.name)}</strong> · ${left.count} of ${game.total}`;
    const recent = game.alerts.slice().sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 8).map((a) => (
      `<div><span><b>Take ${escapeHtml(a.take)}</b> · ${escapeHtml(a.market || a.kind)}</span><span>${ago(a.ts)}</span></div>`
    )).join('');
    return `<article class="card" data-key="${escapeHtml(game.key)}">
      <div class="card-top">
        <div>
          <span class="sport">${escapeHtml(game.sport)}</span>
          <h2 class="matchup">${escapeHtml(pretty(game.matchup))}</h2>
        </div>
        <div class="when">${ago(game.lastTs)}</div>
      </div>
      <div class="sides">
        ${sideHtml(left, !tied)}
        ${sideHtml(right, false)}
      </div>
      <div class="bar" aria-hidden="true">
        <span class="a" style="width:${leftPct}%"></span>
        <span class="b" style="width:${rightPct}%"></span>
      </div>
      <p class="lean">${leanText}</p>
      <div class="card-foot">
        ${game.url ? `<a href="${escapeHtml(game.url)}" target="_blank" rel="noopener">Open on 4casters</a>` : '<span></span>'}
        <button type="button" class="more">Recent alerts</button>
      </div>
      <div class="recent">${recent}</div>
    </article>`;
  }).join('');
}

function setLive(stateName, label) {
  els.liveBadge.dataset.state = stateName;
  els.liveBadge.textContent = label;
}

async function loadDigest() {
  const res = await fetch(`${FEED}/digest`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Feed ${res.status}`);
  const data = await res.json();
  state.alerts = Array.isArray(data.alerts) ? data.alerts : [];
  state.backfill = data.backfill || null;
  state.updatedAt = data.updatedAt;
  els.updatedAt.textContent = state.updatedAt ? `Updated ${ago(state.updatedAt)}` : 'Updated';
  if (state.backfill && state.backfill.state === 'running') setLive('loading', 'Loading history');
  else setLive('live', 'Live');
  render();
}

function connectLive() {
  try {
    const es = new EventSource(`${FEED}/events`);
    es.addEventListener('alert', () => loadDigest().catch(() => {}));
    es.addEventListener('backfill', () => loadDigest().catch(() => {}));
    es.addEventListener('ready', () => loadDigest().catch(() => {}));
    es.onerror = () => setLive('loading', 'Reconnecting');
  } catch {
    /* polling still runs */
  }
}

els.search.addEventListener('input', () => {
  state.query = els.search.value;
  render();
});

els.sort.addEventListener('change', () => {
  state.sort = els.sort.value;
  render();
});

els.windowSeg.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-window]');
  if (!btn) return;
  state.window = btn.dataset.window;
  [...els.windowSeg.querySelectorAll('button')].forEach((b) => b.classList.toggle('on', b === btn));
  render();
});

els.sports.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-sport]');
  if (!btn) return;
  state.sport = btn.dataset.sport;
  render();
});

els.games.addEventListener('click', (event) => {
  const btn = event.target.closest('.more');
  if (!btn) return;
  btn.closest('.card').classList.toggle('open');
});

loadDigest().catch((err) => {
  setLive('error', 'Feed offline');
  els.statusLine.textContent = `Could not reach the live feed (${err.message}).`;
});
connectLive();
setInterval(() => {
  loadDigest().catch(() => {});
}, 12000);

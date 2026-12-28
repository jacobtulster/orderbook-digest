const FEED = 'https://orderbook-pings.fly.dev';
const PRE_START_MS = 60 * 60000;

const state = {
  alerts: [],
  sport: 'all',
  sort: 'start',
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
};

function pretty(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const keep = new Set(['fc', 'cf', 'afc', 'sc', 'lsu', 'ucf', 'usc', 'ucla', 'unlv', 'byu', 'smu', 'tcu', 'unc', 'qpr']);
  if (/[a-z]/.test(raw) && /[A-Z]/.test(raw)) return raw.replace(/\bFc\b/g, 'FC').replace(/\bVs\b/g, 'vs');
  return raw.toLowerCase().split(/(\s+|[-/])/).map((part, index) => {
    if (!part || /^\s+$/.test(part) || part === '-' || part === '/') return part;
    if (keep.has(part)) return part.toUpperCase();
    if (index > 0 && (part === 'of' || part === 'at' || part === 'the')) return part;
    if (part === 'st' || part === 'st.') return 'St.';
    return part.charAt(0).toUpperCase() + part.slice(1);
  }).join('').replace(/\bVs\b/g, 'vs');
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

function slateDate(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function parseTiming(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  if (/^live now$/i.test(value)) return { kind: 'live' };
  if (/^final$/i.test(value)) return { kind: 'ended' };
  if (/started|about to tip/i.test(value)) return { kind: 'live', minutes: 0 };
  const days = value.match(/(\d+)\s*d/);
  const hours = value.match(/(\d+)\s*h/);
  const mins = value.match(/(\d+)\s*m/);
  if (!days && !hours && !mins) return null;
  const minutes = (days ? Number(days[1]) * 1440 : 0)
    + (hours ? Number(hours[1]) * 60 : 0)
    + (mins ? Number(mins[1]) : 0);
  return { kind: 'upcoming', minutes };
}

function gameTiming(alerts) {
  const ordered = alerts.slice().sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  let status = 'upcoming';
  let startMs = null;
  for (const alert of ordered) {
    const parsed = parseTiming(alert.timeText);
    if (!parsed) continue;
    if (parsed.kind === 'live' || parsed.kind === 'ended') {
      status = parsed.kind;
      if (parsed.minutes === 0 && startMs == null) startMs = Date.parse(alert.ts);
      continue;
    }
    const estimate = Date.parse(alert.ts) + parsed.minutes * 60000;
    if (Number.isFinite(estimate)) {
      startMs = estimate;
      break;
    }
  }
  if (status === 'upcoming' && Number.isFinite(startMs) && startMs <= Date.now()) status = 'started';
  return { status, startMs, latestTs: ordered[0] ? ordered[0].ts : '' };
}

function inBoard(game) {
  const now = Date.now();
  const startMs = game.startMs;
  if (!Number.isFinite(startMs)) return false;
  const startsInNextDay = startMs > now && startMs <= now + 24 * 3600000;
  const onTodaysSlate = slateDate(startMs) === slateDate(now);
  return startsInNextDay || onTodaysSlate;
}

function whenLabel(game) {
  if (game.phase === 'finished' || game.status === 'ended') return 'Finished';
  if (game.phase === 'live' || game.status === 'live') return 'Live now';
  if (!Number.isFinite(game.startMs)) return ago(game.lastTs);
  const diff = game.startMs - Date.now();
  if (diff <= 0) return 'Started today';
  const totalMin = Math.max(1, Math.round(diff / 60000));
  if (totalMin < 60) return `Starts in ${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins ? `Starts in ${hours}h ${mins}m` : `Starts in ${hours}h`;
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
    const timing = gameTiming(game.alerts);
    const preCutoff = Number.isFinite(timing.startMs) ? timing.startMs - PRE_START_MS : null;
    const labels = game.rawSides.map((row) => row.label);
    let first = null;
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
          preCount: 0,
          lastTake: '',
        });
      }
      if (!row.takeAlert) continue;
      const side = game.sides.get(id);
      side.count += 1;
      if (preCutoff != null && Date.parse(row.takeAlert.ts) <= preCutoff) side.preCount += 1;
      side.name = label;
      side.lastTake = row.takeAlert.take;
      if (!first || String(row.takeAlert.ts) < String(first.ts)) first = { name: label, take: row.takeAlert.take, ts: row.takeAlert.ts };
      if (row.takeAlert.kind === 'moneyline') side.moneyline += 1;
      else if (row.takeAlert.kind === 'spread') side.spread += 1;
      else side.other += 1;
    }
    const sides = [...game.sides.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const total = sides.reduce((n, s) => n + s.count, 0);
    const top = sides[0] || { count: 0, name: '' };
    const second = sides[1] || { count: 0, name: '' };
    const share = total ? top.count / total : 0;
    return { ...game, sides, total, top, second, share, preCutoff, first, ...timing };
  });
}

function boardGames() {
  return groupGames(state.alerts).filter(inBoard);
}

function visibleGames() {
  const q = state.query.trim().toLowerCase();
  return boardGames().filter((game) => {
    if (state.sport !== 'all' && game.sport !== state.sport) return false;
    if (!q) return true;
    const tv = window.TvTags && window.TvTags.has(game) ? 'primetime national tv' : '';
    const hay = [game.matchup, game.sport, tv, ...game.sides.map((s) => s.name), ...game.alerts.map((a) => a.take)]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

function sortGames(games) {
  const copy = games.slice();
  const startOf = (game) => (Number.isFinite(game.startMs) ? game.startMs : Number.POSITIVE_INFINITY);
  if (state.sort === 'alerts') copy.sort((a, b) => b.total - a.total || startOf(a) - startOf(b));
  else if (state.sort === 'lean') copy.sort((a, b) => b.share - a.share || b.total - a.total);
  else if (state.sort === 'edge') {
    const edges = new Map(copy.map((g) => [g, edgeOf(g)?.est.value ?? Number.NEGATIVE_INFINITY]));
    copy.sort((a, b) => edges.get(b) - edges.get(a) || startOf(a) - startOf(b));
  }
  else if (state.sort === 'moves') {
    const keys = new Map(copy.map((g) => [g, window.LineMoves ? window.LineMoves.alignment(g) : null]));
    const rank = (g) => keys.get(g) || { score: -1, size: Number.NEGATIVE_INFINITY };
    copy.sort((a, b) => rank(b).score - rank(a).score || rank(b).size - rank(a).size || startOf(a) - startOf(b));
  }
  else if (state.sort === 'split') copy.sort((a, b) => Math.abs(0.5 - a.share) - Math.abs(0.5 - b.share) || b.total - a.total);
  else copy.sort((a, b) => startOf(a) - startOf(b) || b.lastTs.localeCompare(a.lastTs));
  return copy;
}

let lastSportsHtml = '';
let lastBoardHtml = '';

function renderSports() {
  const sports = [...new Set(boardGames().map((g) => g.sport).filter(Boolean))].sort();
  const chips = ['all', ...sports];
  const html = chips.map((sport) => {
    const label = sport === 'all' ? 'All sports' : sport;
    const on = state.sport === sport ? ' on' : '';
    return `<button type="button" class="chip${on}" data-sport="${sport}">${label}</button>`;
  }).join('');
  if (html === lastSportsHtml) return;
  lastSportsHtml = html;
  els.sports.innerHTML = html;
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

function money(n) {
  return `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
}

function impliedProb(american) {
  const n = Number(american);
  if (!Number.isFinite(n) || n === 0) return null;
  return n < 0 ? -n / (-n + 100) : 100 / (n + 100);
}

function favoriteOf(game) {
  const ordered = game.alerts.slice().sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  for (const a of ordered) {
    if (!a.team || !a.opponent) continue;
    const line = String(a.take || '').match(/([+-])(\d+(?:\.\d+)?)$/);
    if (a.kind === 'spread' && line) {
      const fav = `-${line[2]} fav`;
      const dog = `+${line[2]} dog`;
      return line[1] === '-'
        ? { fav: a.team, dog: a.opponent, favLabel: fav, dogLabel: dog }
        : { fav: a.opponent, dog: a.team, favLabel: fav, dogLabel: dog };
    }
    const takeP = impliedProb(a.thinOdds);
    const oppP = impliedProb(a.heavyOdds);
    if (a.kind === 'moneyline' && takeP != null && oppP != null && takeP !== oppP) {
      const price = (n) => (n > 0 ? `+${n}` : String(n));
      return takeP > oppP
        ? { fav: a.team, dog: a.opponent, favLabel: `${price(a.thinOdds)} fav`, dogLabel: `${price(a.heavyOdds)} dog` }
        : { fav: a.opponent, dog: a.team, favLabel: `${price(a.heavyOdds)} fav`, dogLabel: `${price(a.thinOdds)} dog` };
    }
  }
  return null;
}

function nameOverlap(a, b) {
  const words = new Set(String(a).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
  return String(b).toLowerCase().split(/[^a-z0-9]+/).filter((w) => words.has(w)).length;
}

function matchupHtml(game) {
  const title = pretty(game.matchup);
  const halves = title.split(/\s+vs\s+/);
  if (halves.length !== 2) return escapeHtml(title);
  const [a, b] = halves;
  const odds = favoriteOf(game);
  const aFav = odds ? nameOverlap(odds.fav, a) + nameOverlap(odds.dog, b) : 0;
  const bFav = odds ? nameOverlap(odds.fav, b) + nameOverlap(odds.dog, a) : 0;
  if (aFav === bFav) return `${escapeHtml(a)}<br>vs ${escapeHtml(b)}`;
  const tag = (fav) => `<span class="odds-tag ${fav ? 'fav' : 'dog'}">(${escapeHtml(fav ? odds.favLabel : odds.dogLabel)})</span>`;
  return `${escapeHtml(a)} ${tag(aFav > bFav)}<br>vs ${escapeHtml(b)} ${tag(bFav > aFav)}`;
}

function leanHtml(game) {
  const [top, next] = game.sides;
  if (!top || !top.count || (next && next.count === top.count)) return '';
  const odds = favoriteOf(game);
  if (!odds) return '';
  const fav = nameOverlap(odds.fav, top.name);
  const dog = nameOverlap(odds.dog, top.name);
  if (fav === dog) return '';
  const kind = fav > dog ? 'fav' : 'dog';
  return `<div class="lean-tag ${kind}">${escapeHtml(top.name)} <span class="lean-kind">${kind.toUpperCase()} Lean</span></div>`;
}

function edgeOf(game) {
  if (!window.RoiEdge || !window.RoiEdge.ready()) return null;
  const [left, right] = game.sides;
  if (!left) return null;
  const locked = game.preCutoff != null && Date.now() >= game.preCutoff;
  const a = locked ? left.preCount : left.count;
  const b = right ? (locked ? right.preCount : right.count) : 0;
  if (a === b) return null;
  const leader = a > b ? left : right;
  const odds = favoriteOf(game);
  let kind = null;
  if (odds) {
    const fav = nameOverlap(odds.fav, leader.name);
    const dog = nameOverlap(odds.dog, leader.name);
    if (fav !== dog) kind = fav > dog ? 'fav' : 'dog';
  }
  const est = window.RoiEdge.estimate({ strategy: 'pre', sport: game.sport, gap: Math.abs(a - b), kind });
  return est ? { est, leader, locked } : null;
}

function edgeHtml(game) {
  const edge = edgeOf(game);
  if (!edge) return '';
  const { est, leader, locked } = edge;
  const fmt = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)}u`;
  const tone = est.value > 0.005 ? 'up' : est.value < -0.005 ? 'down' : 'flat';
  const breakdown = est.parts.map((p) => `${p.label}: ${fmt(p.avg)}/bet (${p.n})`).join('\n');
  const tip = `Backtest edge for tailing ${leader.name} (${est.label}${locked ? '' : ', projected from current count'})\n${breakdown}\nCombined: ${fmt(est.value)} per 1u bet`;
  return `<div class="edge ${tone}" title="${escapeHtml(tip)}">Edge <b>${fmt(est.value)}</b><span>/bet${locked ? '' : ' · proj'}</span></div>`;
}

function clockTime(ms) {
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
}

function preHtml(game, side, lead) {
  const locked = game.preCutoff != null && Date.now() >= game.preCutoff;
  const title = game.preCutoff != null ? ` title="${locked ? 'Counted' : 'Locks'} at ${clockTime(game.preCutoff)}"` : '';
  return `<div class="side pre${lead && locked ? ' lead' : ''}"${title}>
    <div class="name">${side ? escapeHtml(side.name) : 'Other side'}</div>
    <div class="count">${locked ? (side ? side.preCount : 0) : '—'}</div>
    ${game.preCutoff != null && !locked
      ? '<div class="meta pending">Not 1hr before yet</div>'
      : '<div class="meta">1hr before</div>'}
  </div>`;
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function statusPill(game) {
  if (game.phase === 'finished') return '<span class="status-pill ended">Final</span>';
  if (game.phase === 'live') return '<span class="status-pill live">Live</span>';
  if (game.status === 'live') return '<span class="status-pill live">Live</span>';
  if (game.status === 'ended') return '<span class="status-pill ended">Final</span>';
  if (game.status === 'started') return '<span class="status-pill">Started</span>';
  return '';
}

function gamePhase(game) {
  const now = Date.now();
  if (game.status === 'ended') return 'finished';
  if (!Number.isFinite(game.startMs) || game.startMs > now) return 'incoming';
  const hours = {
    NBA: 3,
    NCAAB: 2.75,
    WNBA: 2.75,
    NFL: 3.75,
    NCAAF: 3.75,
    NHL: 3,
    MLB: 3.75,
    SOCCER: 2.25,
    MLS: 2.25,
    UFC: 5,
    BOXING: 4,
    ATP: 3.5,
    WTA: 3.5,
    TENNIS: 3.5,
  };
  const span = (hours[game.sport] || 3) * 3600000;
  if (now - game.startMs > span) return 'finished';
  return 'live';
}

function cardHtml(game) {
  const left = game.sides[0];
  const right = game.sides[1];
  const leftPct = game.total ? Math.round((left.count / game.total) * 100) : 0;
  const rightPct = game.total && right ? Math.round((right.count / game.total) * 100) : 0;
  const tied = left && right && left.count === right.count;
  const leanText = tied
    ? `Split evenly at <strong>${left.count}</strong> each`
    : `Leaning <strong>take ${escapeHtml(left.name)}</strong> · ${left.count} of ${game.total}`;
  const recent = game.alerts.slice().sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 8).map((a) => {
    const sizes = a.heavySize != null
      ? `<span class="sizes">${escapeHtml(a.opponent || 'Heavy')} <b>${money(a.heavySize)}</b> vs ${escapeHtml(a.team || 'Thin')} <b>${a.thinSize ? money(a.thinSize) : 'EMPTY'}</b></span>`
      : '';
    return `<div class="alert-row"><div><span><b>Take ${escapeHtml(a.take)}</b> · ${escapeHtml(a.market || a.kind)}</span><span>${ago(a.ts)}</span></div>${sizes}</div>`;
  }).join('');
  const sport = String(game.sport || 'SPORT').replace(/[^A-Z0-9]/gi, '');
  const primetime = window.TvTags && window.TvTags.has(game);
  return `<article class="card${game.phase === 'finished' ? ' finished' : ''}${primetime ? ' primetime' : ''}" data-key="${escapeHtml(game.key)}" data-sport="${escapeHtml(sport)}">
    <div class="card-top">
      <div>
        <span class="sport">${escapeHtml(game.sport)}</span>${statusPill(game)}${window.TvTags ? window.TvTags.html(game) : ''}
        <h2 class="matchup">${matchupHtml(game)}</h2>
      </div>
      <div class="when">${escapeHtml(whenLabel(game))}${leanHtml(game)}${edgeHtml(game)}</div>
    </div>
    <div class="sides">
      ${sideHtml(left, !tied)}
      ${sideHtml(right, false)}
    </div>
    <div class="sides pre-sides">
      ${preHtml(game, left, left && left.preCount > (right ? right.preCount : 0))}
      ${preHtml(game, right, right && left && right.preCount > left.preCount)}
    </div>
    <div class="bar" aria-hidden="true">
      <span class="a" style="width:${leftPct}%"></span>
      <span class="b" style="width:${rightPct}%"></span>
    </div>
    <p class="lean">${leanText}</p>
    ${game.first ? `<p class="first-take" title="${escapeHtml(new Date(game.first.ts).toLocaleString())}">First take order: <strong>take ${escapeHtml(game.first.take)}</strong> · ${clockTime(Date.parse(game.first.ts))}</p>` : ''}
    ${window.LineMoves ? window.LineMoves.html(game) : ''}
    <div class="card-foot">
      <button type="button" class="more">Recent alerts</button>
      ${game.url ? `<a href="${escapeHtml(game.url)}" target="_blank" rel="noopener">Open on 4casters</a>` : '<span></span>'}
    </div>
    <div class="recent">${recent}</div>
  </article>`;
}

function sectionHtml(title, note, games, finished) {
  if (!games.length) return '';
  return `<div class="section-head${finished ? ' finished' : ''}"><h2>${title}</h2><span>${note}</span></div>${games.map(cardHtml).join('')}`;
}

function render() {
  renderSports();
  const games = visibleGames().map((game) => ({ ...game, phase: gamePhase(game) }));
  const incoming = sortGames(games.filter((game) => game.phase === 'incoming'));
  const live = sortGames(games.filter((game) => game.phase === 'live'));
  const finished = sortGames(games.filter((game) => game.phase === 'finished'));
  const ordered = incoming.concat(live, finished);
  if (window.LineMoves) window.LineMoves.refresh(ordered);
  if (window.TvTags) window.TvTags.refresh(ordered);
  const leans = ordered.filter((g) => g.phase !== 'finished' && g.total >= 3 && g.share >= 0.65).length;
  els.statGames.textContent = String(ordered.length);
  els.statAlerts.textContent = String(ordered.reduce((n, g) => n + g.total, 0));
  els.statLeans.textContent = String(leans);
  const last = state.alerts.reduce((best, a) => (!best || a.ts > best ? a.ts : best), '');
  els.statLast.textContent = last ? ago(last) : '—';

  const backfill = state.backfill || {};
  if (backfill.state === 'running') {
    els.statusLine.textContent = `Live feed is loading history · ${backfill.fetched || 0} messages read · ${state.alerts.length} takes so far`;
  } else {
    els.statusLine.textContent = `${incoming.length} incoming · ${live.length} live · ${finished.length} finished`;
  }

  if (!ordered.length) {
    const empty = `<div class="empty">No games in the next 24 hours match these filters.</div>`;
    if (empty !== lastBoardHtml) {
      lastBoardHtml = empty;
      els.games.innerHTML = empty;
    }
    return;
  }

  const html = [
    sectionHtml('Incoming picks', `${incoming.length} still to start`, incoming, false),
    sectionHtml('Live now', `${live.length} in progress`, live, false),
    sectionHtml('Finished games', `${finished.length} already played`, finished, true),
  ].join('');
  if (html === lastBoardHtml) return;
  lastBoardHtml = html;
  els.games.innerHTML = html;
}

function setLive(stateName, label) {
  els.liveBadge.dataset.state = stateName;
  els.liveBadge.textContent = label;
}

function applyDigest(data) {
  state.alerts = Array.isArray(data.alerts) ? data.alerts : [];
  state.backfill = data.backfill || null;
  state.updatedAt = data.updatedAt;
  lastDigestOk = Date.now();
  window.OrderbookFeed = window.OrderbookFeed || {};
  window.OrderbookFeed.data = data;
  window.OrderbookFeed.at = lastDigestOk;
  els.updatedAt.textContent = state.updatedAt ? `Updated ${ago(state.updatedAt)}` : 'Updated';
  if (state.backfill && state.backfill.state === 'running') setLive('loading', 'Loading history');
  else setLive('live', 'Live');
  render();
}

function rememberDigest(data) {
  try {
    sessionStorage.setItem('orderbook-digest', JSON.stringify({
      savedAt: Date.now(),
      updatedAt: data.updatedAt,
      backfill: data.backfill || null,
      alerts: data.alerts || [],
    }));
  } catch {
    /* storage can be full or blocked */
  }
}

function restoreDigest() {
  try {
    const cached = JSON.parse(sessionStorage.getItem('orderbook-digest') || 'null');
    if (!cached || !Array.isArray(cached.alerts) || Date.now() - cached.savedAt > 30 * 60000) return;
    applyDigest(cached);
    setLive('loading', 'Refreshing');
  } catch {
    /* ignore a bad cache */
  }
}

let digestLoad = null;
let digestAgain = false;

async function loadDigest() {
  if (digestLoad) {
    digestAgain = true;
    return digestLoad;
  }
  digestLoad = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch(`${FEED}/digest`, { cache: 'no-store', signal: controller.signal });
      if (!res.ok) throw new Error(`Feed ${res.status}`);
      const data = await res.json();
      applyDigest(data);
      rememberDigest(data);
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => {
    digestLoad = null;
    if (digestAgain) {
      digestAgain = false;
      loadDigest().catch(() => {});
    }
  });
  return digestLoad;
}

let liveSource = null;
let liveRetry = 0;
let liveRefreshTimer = 0;
let lastDigestOk = 0;

function connectLive() {
  try {
    if (liveSource) liveSource.close();
    const es = new EventSource(`${FEED}/events`);
    liveSource = es;
    const refresh = () => {
      clearTimeout(liveRefreshTimer);
      liveRefreshTimer = setTimeout(() => loadDigest().catch(() => {}), 400);
    };
    es.addEventListener('alert', refresh);
    es.addEventListener('backfill', refresh);
    es.addEventListener('ready', () => {
      liveRetry = 0;
      refresh();
    });
    es.onerror = () => {
      if (!state.alerts.length) setLive('loading', 'Reconnecting');
      if (es.readyState === EventSource.CLOSED) {
        const wait = Math.min(30000, 1000 * (2 ** liveRetry));
        liveRetry += 1;
        setTimeout(() => {
          if (liveSource === es) connectLive();
        }, wait);
      }
    };
  } catch {
    /* polling still runs */
  }
}

function wakeLive() {
  if (document.hidden) return;
  if (state.updatedAt) els.updatedAt.textContent = `Updated ${ago(state.updatedAt)}`;
  loadDigest().catch(() => {
    if (state.alerts.length) setLive('loading', 'Retrying');
  });
  if (!liveSource || liveSource.readyState !== EventSource.OPEN) connectLive();
  if (window.heatTab && window.heatTab.wake) window.heatTab.wake();
}

let searchTimer = 0;
els.search.addEventListener('input', () => {
  state.query = els.search.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(render, 80);
});

els.sort.addEventListener('change', () => {
  state.sort = els.sort.value;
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

restoreDigest();
els.statusLine.textContent = state.alerts.length ? els.statusLine.textContent : 'Loading takes…';

async function loadWithRetry(attempt) {
  try {
    await loadDigest();
  } catch (err) {
    if (state.alerts.length) {
      setLive('loading', 'Retrying');
      return;
    }
    if (attempt < 4) {
      setLive('loading', 'Connecting');
      els.statusLine.textContent = 'Still loading the live feed…';
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
      return loadWithRetry(attempt + 1);
    }
    setLive('error', 'Feed offline');
    els.statusLine.textContent = `Could not reach the live feed (${err.message}).`;
  }
}

window.OrderbookFeed = window.OrderbookFeed || { data: null, at: 0 };
window.OrderbookFeed.load = loadDigest;

loadWithRetry(0);
connectLive();
window.addEventListener('roi:ready', () => {
  if (state.alerts.length) render();
});
window.addEventListener('lines:ready', () => {
  if (state.alerts.length) render();
});
window.addEventListener('tv:ready', () => {
  if (state.alerts.length) render();
});
setInterval(() => {
  if (state.updatedAt) els.updatedAt.textContent = `Updated ${ago(state.updatedAt)}`;
  if (document.hidden) return;
  if (Date.now() - lastDigestOk > 20000) {
    loadDigest().catch(() => {
      if (state.alerts.length) setLive('loading', 'Retrying');
    });
  }
  if (!liveSource || liveSource.readyState === EventSource.CLOSED) connectLive();
}, 10000);
setInterval(() => {
  if (document.hidden) return;
  loadDigest().catch(() => {
    if (state.alerts.length) setLive('loading', 'Retrying');
  });
}, 15000);
document.addEventListener('visibilitychange', wakeLive);
window.addEventListener('pageshow', wakeLive);
window.addEventListener('online', wakeLive);
window.addEventListener('focus', wakeLive);

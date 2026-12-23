'use strict';

const fs = require('fs');
const path = require('path');
const { BOARDS, overlap, codeMatch, scoreboardUrl, parseEvents, datesFor, resultFrom } = require('../roi-core');

const FEED = process.env.FEED_URL || 'https://orderbook-pings.fly.dev';
const OUT = path.join(__dirname, '..', 'roi', 'games.json');
const PRE_START_MS = 60 * 60000;
const STALE_WARN_MS = 8 * 3600000;
const GIVE_UP_MS = 4 * 24 * 3600000;
const SPREAD_ONLY = new Set(['SOCCER']);

function sidesOf(matchup) {
  const raw = String(matchup || '');
  for (const sep of [' VS ', ' vs ', '-VS-', ' @ ']) {
    if (raw.includes(sep)) {
      const [away, home] = raw.split(sep);
      return { away: away.trim(), home: home.trim() };
    }
  }
  return null;
}

function sideOfName(name, sides) {
  const label = String(name || '').replace(/\s+[+-]?\d+(?:\.\d+)?$/, '').trim();
  if (!label) return null;
  const a = overlap(label, sides.away);
  const h = overlap(label, sides.home);
  if (a !== h && Math.max(a, h) >= 0.3) return a > h ? 'away' : 'home';
  const first = label.split(/\s+/)[0];
  const ca = codeMatch(first, sides.away);
  const ch = codeMatch(first, sides.home);
  if (ca !== ch) return ca ? 'away' : 'home';
  return null;
}

function sideOfAlert(alert, sides) {
  const own = sideOfName(alert.team || alert.take, sides);
  if (own) return own;
  const other = sideOfName(alert.opponent, sides);
  if (other) return other === 'away' ? 'home' : 'away';
  return null;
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

function startOf(rows) {
  const ordered = rows.slice().sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  let startMs = null;
  for (const alert of ordered) {
    const parsed = parseTiming(alert.timeText);
    if (!parsed) continue;
    if (parsed.kind !== 'upcoming') {
      if (parsed.minutes === 0 && startMs == null) startMs = Date.parse(alert.ts);
      continue;
    }
    const estimate = Date.parse(alert.ts) + parsed.minutes * 60000;
    if (Number.isFinite(estimate)) return estimate;
  }
  return startMs;
}

function lineOf(take) {
  const m = String(take || '').match(/\s([+-]?\d+(?:\.\d+)?)\s*$/);
  return m ? Number(m[1]) : null;
}

function finiteOrNull(n) {
  const v = Number(n);
  return n != null && Number.isFinite(v) && v !== 0 ? v : null;
}

function buildRecord(key, rows) {
  const sport = rows[0].sport || rows[0].league || '';
  const sides = sidesOf(rows[0].matchup);
  const startMs = startOf(rows);
  if (!BOARDS[sport] || !sides || !Number.isFinite(startMs)) return null;
  const spreadOnly = SPREAD_ONLY.has(sport);
  const cutoff = startMs - PRE_START_MS;
  const counts = { away: 0, home: 0 };
  const pre = { away: 0, home: 0 };
  const atStart = { away: 0, home: 0 };
  const kinds = { spread: 0, moneyline: 0 };
  const tagged = [];
  for (const alert of rows) {
    if (alert.kind !== 'spread' && (spreadOnly || alert.kind !== 'moneyline')) continue;
    const side = sideOfAlert(alert, sides);
    if (!side) continue;
    counts[side] += 1;
    const ts = Date.parse(alert.ts);
    if (ts <= cutoff) pre[side] += 1;
    if (ts <= startMs) atStart[side] += 1;
    kinds[alert.kind] += 1;
    tagged.push({ alert, side });
  }
  if (!tagged.length) return null;
  const market = kinds.spread >= kinds.moneyline ? 'spread' : 'moneyline';
  const ofKind = tagged
    .filter((row) => row.alert.kind === market)
    .filter((row) => (market === 'spread' ? lineOf(row.alert.take) != null : true))
    .sort((a, b) => String(a.alert.ts).localeCompare(String(b.alert.ts)));
  const pregame = ofKind.filter((row) => Date.parse(row.alert.ts) <= startMs);
  const closing = (pregame.length ? pregame : ofKind).slice(-1)[0];
  if (!closing) return null;
  const record = {
    key,
    sport,
    matchup: rows[0].matchup,
    url: rows.find((r) => r.url)?.url || '',
    start: new Date(startMs).toISOString(),
    away: sides.away,
    home: sides.home,
    counts,
    pre,
    atStart,
    market,
    status: 'pending',
  };
  if (market === 'spread') {
    const line = lineOf(closing.alert.take);
    record.awayLine = closing.side === 'away' ? line : -line;
  } else {
    const own = finiteOrNull(closing.alert.thinOdds);
    const other = finiteOrNull(closing.alert.heavyOdds);
    record.odds = closing.side === 'away' ? { away: own, home: other } : { away: other, home: own };
    if (record.odds.away == null && record.odds.home == null) return null;
  }
  return record;
}

const boardCache = new Map();

function espnBoard(sport, date) {
  const cacheKey = `${sport}|${date}`;
  if (!boardCache.has(cacheKey)) {
    boardCache.set(cacheKey, fetch(scoreboardUrl(sport, date))
      .then((res) => {
        if (!res.ok) throw new Error(`ESPN ${res.status}`);
        return res.json();
      })
      .then(parseEvents)
      .catch((err) => {
        console.warn(`ESPN ${sport} ${date} failed: ${err.message}`);
        return null;
      }));
  }
  return boardCache.get(cacheKey);
}

async function findResult(game) {
  const boards = await Promise.all(datesFor(Date.parse(game.start)).map((d) => espnBoard(game.sport, d)));
  if (boards.some((b) => b == null)) return null;
  return resultFrom(game, boards.flat());
}

function totalOf(counts) {
  return counts ? counts.away + counts.home : 0;
}

function mergeAlerts(games, alerts) {
  const groups = new Map();
  for (const alert of alerts) {
    const key = alert.gameId || `${alert.sport}|${alert.matchup}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(alert);
  }
  for (const [key, rows] of groups) {
    const record = buildRecord(key, rows);
    if (!record) continue;
    const old = games.get(key);
    if (old && old.status !== 'pending') continue;
    // The feed prunes at midnight ET; never let a thinner snapshot replace what we already have.
    if (old && totalOf(record.counts) < totalOf(old.counts)) continue;
    games.set(key, record);
  }
}

function loadStore() {
  const store = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { games: [] };
  return { games: new Map(store.games.map((g) => [g.key, g])), before: JSON.stringify(store.games) };
}

async function gradePending(games, now) {
  const due = [...games.values()].filter((g) => g.status === 'pending' && Date.parse(g.start) <= now);
  await Promise.all(due.map(async (game) => {
    const result = await findResult(game);
    const age = now - Date.parse(game.start);
    if (result) {
      game.status = result.status;
      game.espn = result.espn;
      if (result.score) game.score = result.score;
      console.log(`${result.status}: ${game.sport} ${game.matchup} -> ${result.espn}`);
    } else if (age > GIVE_UP_MS) {
      game.status = 'void';
      game.espn = 'no ESPN result found';
      console.warn(`void (not found): ${game.sport} ${game.matchup}`);
    } else if (age > STALE_WARN_MS) {
      console.warn(`still pending ${Math.round(age / 3600000)}h after start: ${game.sport} ${game.matchup}`);
    }
  }));
}

function saveStore(games, before, now) {
  const list = [...games.values()].sort((a, b) => a.start.localeCompare(b.start) || a.key.localeCompare(b.key));
  if (JSON.stringify(list) === before) {
    console.log('no changes');
    return false;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const body = list.map((g) => JSON.stringify(g)).join(',\n');
  fs.writeFileSync(OUT, `{"updatedAt":"${new Date(now).toISOString()}","games":[\n${body}\n]}\n`);
  const counts = list.reduce((acc, g) => ({ ...acc, [g.status]: (acc[g.status] || 0) + 1 }), {});
  console.log('saved', list.length, counts);
  return true;
}

async function main() {
  const now = Date.now();
  const { games, before } = loadStore();
  const res = await fetch(`${FEED}/digest`, { headers: { 'Accept-Encoding': 'gzip' } });
  if (!res.ok) throw new Error(`Feed ${res.status}`);
  const digest = await res.json();
  if (digest.backfill && digest.backfill.state === 'ready') {
    mergeAlerts(games, digest.alerts || []);
  } else {
    console.log('feed is still backfilling; skipping snapshot');
  }
  await gradePending(games, now);
  saveStore(games, before, now);
}

module.exports = { loadStore, mergeAlerts, gradePending, saveStore };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

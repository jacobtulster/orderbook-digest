'use strict';

const fs = require('fs');
const path = require('path');

const FEED = process.env.FEED_URL || 'https://orderbook-pings.fly.dev';
const OUT = path.join(__dirname, '..', 'roi', 'games.json');
const PRE_START_MS = 60 * 60000;
const GRADE_AFTER_MS = 2 * 3600000;
const GIVE_UP_MS = 4 * 24 * 3600000;

const BOARDS = {
  NBA: ['basketball/nba', ''],
  WNBA: ['basketball/wnba', ''],
  NCAAB: ['basketball/mens-college-basketball', '&groups=50&limit=400'],
  NFL: ['football/nfl', ''],
  NCAAF: ['football/college-football', '&groups=80&limit=400'],
  NHL: ['hockey/nhl', ''],
  MLB: ['baseball/mlb', ''],
  SOCCER: ['soccer/all', '&limit=400'],
};

const ALIASES = [
  [/\bnc greensboro\b/g, 'unc greensboro'],
  [/\bcal irvine\b/g, 'uc irvine'],
  [/\bul monroe\b/g, 'louisiana monroe'],
  [/\bul lafayette\b/g, 'louisiana'],
  [/\bmiami florida\b/g, 'miami'],
  [/\bwisc milwaukee\b/g, 'milwaukee'],
  [/\bwisc\b/g, 'wisconsin'],
  [/\bst marys ca\b/g, 'saint marys'],
  [/\bcs fullerton\b/g, 'cal state fullerton'],
  [/\bcs northridge\b/g, 'cal state northridge'],
  [/\bipfw\b/g, 'purdue fort wayne'],
  [/\bnc wilmington\b/g, 'unc wilmington'],
  [/\bcentral florida\b/g, 'ucf'],
  [/\billinois chicago\b/g, 'uic'],
  [/\bcal riverside\b/g, 'uc riverside'],
  [/\bconnecticut\b/g, 'uconn'],
  [/\bumkc\b/g, 'kansas city'],
  [/\bse missouri state\b/g, 'southeast missouri state'],
  [/^st\b/g, 'saint'],
];

const STOP = new Set([
  'fc', 'cf', 'sc', 'afc', 'ac', 'as', 'ss', 'ud', 'cd', 'bk', 'fk', 'sk', 'club', 'the', 'de', 'la', 'vs', 'and',
  'united', 'city', 'town', 'athletic', 'atletico', 'real', 'deportivo',
]);

function norm(s) {
  let t = String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  t = t.replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  for (const [re, to] of ALIASES) t = t.replace(re, to);
  return t;
}

function tokens(s, keepCommon) {
  return norm(s).split(/\s+/).filter((w) => w && (keepCommon || !STOP.has(w)) && w.length > 1);
}

function overlap(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.length || !B.length) return 0;
  const shorter = A.length <= B.length ? A : B;
  const longer = A.length <= B.length ? B : A;
  let hit = 0;
  for (const t of shorter) if (longer.some((u) => u === t || u.startsWith(t) || t.startsWith(u))) hit += 1;
  return hit / shorter.length;
}

function sideMatch(name, other, shortName) {
  const base = Math.max(overlap(name, other), overlap(name, shortName || ''), overlap(shortName || '', name));
  if (base >= 0.66) return base;
  const A = tokens(name);
  const B = tokens(other).concat(tokens(shortName || ''));
  const distinctive = A.filter((t) => t.length >= 5 && B.includes(t));
  if (distinctive.length && A.some((t) => B.includes(t))) return 0.8;
  return base;
}

function codeMatch(code, name) {
  const c = String(code || '').toLowerCase().replace(/[^a-z]/g, '');
  const words = tokens(name, true);
  if (c.length < 2 || !words.length) return false;
  if (words.some((w) => w.startsWith(c))) return true;
  const initials = words.map((w) => w[0]).join('');
  return initials === c || (c.length >= 3 && initials.startsWith(c));
}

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

function buildRecord(key, rows, now) {
  const sides = sidesOf(rows[0].matchup);
  const startMs = startOf(rows);
  if (!BOARDS[rows[0].sport] || !sides || !Number.isFinite(startMs) || startMs > now) return null;
  const cutoff = startMs - PRE_START_MS;
  const counts = { away: 0, home: 0 };
  const pre = { away: 0, home: 0 };
  const atStart = { away: 0, home: 0 };
  const kinds = { spread: 0, moneyline: 0 };
  const tagged = [];
  for (const alert of rows) {
    if (alert.kind !== 'spread' && alert.kind !== 'moneyline') continue;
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
    sport: rows[0].sport || rows[0].league || '',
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

function etDate(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms)).replace(/-/g, '');
}

const boardCache = new Map();

async function espnBoard(sport, date) {
  const cacheKey = `${sport}|${date}`;
  if (boardCache.has(cacheKey)) return boardCache.get(cacheKey);
  const [route, extra] = BOARDS[sport];
  const load = fetch(`https://site.api.espn.com/apis/site/v2/sports/${route}/scoreboard?dates=${date}${extra}`)
    .then((res) => (res.ok ? res.json() : { events: [] }))
    .then((json) => (json.events || []).map((ev) => {
      const comp = (ev.competitions || [])[0] || {};
      const rows = comp.competitors || [];
      const home = rows.find((c) => c.homeAway === 'home') || rows[0];
      const away = rows.find((c) => c.homeAway === 'away') || rows[1];
      const status = (comp.status && comp.status.type) || {};
      const team = (c) => (c && c.team) || {};
      return {
        date: ev.date || comp.date,
        completed: !!status.completed && status.state === 'post',
        away: team(away).displayName || '',
        home: team(home).displayName || '',
        awayShort: team(away).shortDisplayName || team(away).abbreviation || '',
        homeShort: team(home).shortDisplayName || team(home).abbreviation || '',
        awayScore: away && away.score != null ? Number(away.score) : null,
        homeScore: home && home.score != null ? Number(home.score) : null,
      };
    }))
    .catch(() => []);
  boardCache.set(cacheKey, load);
  return load;
}

async function findFinal(game) {
  if (!BOARDS[game.sport]) return null;
  const startMs = Date.parse(game.start);
  const dates = [...new Set([etDate(startMs - 6 * 3600000), etDate(startMs), etDate(startMs + 6 * 3600000)])];
  const pool = (await Promise.all(dates.map((d) => espnBoard(game.sport, d)))).flat();
  let best = null;
  for (const g of pool) {
    const a1 = sideMatch(game.away, g.away, g.awayShort);
    const h1 = sideMatch(game.home, g.home, g.homeShort);
    const a2 = sideMatch(game.away, g.home, g.homeShort);
    const h2 = sideMatch(game.home, g.away, g.awayShort);
    const flipped = a2 + h2 > a1 + h1;
    const pair = flipped ? [a2, h2] : [a1, h1];
    if (Math.min(...pair) < 0.66) continue;
    const hours = Math.abs(Date.parse(g.date) - startMs) / 3600000;
    if (!(hours <= 18)) continue;
    const rank = pair[0] + pair[1] - hours / 100;
    if (!best || rank > best.rank) best = { g, flipped, rank };
  }
  if (!best || !best.g.completed) return null;
  const { g, flipped } = best;
  if (!Number.isFinite(g.awayScore) || !Number.isFinite(g.homeScore)) return null;
  return {
    score: flipped ? { away: g.homeScore, home: g.awayScore } : { away: g.awayScore, home: g.homeScore },
    espn: `${g.away} ${g.awayScore} @ ${g.home} ${g.homeScore}`,
  };
}

function totalOf(counts) {
  return counts ? counts.away + counts.home : 0;
}

async function main() {
  const now = Date.now();
  const { games, before } = loadStore();

  const res = await fetch(`${FEED}/digest`, { headers: { 'Accept-Encoding': 'gzip' } });
  if (!res.ok) throw new Error(`Feed ${res.status}`);
  const digest = await res.json();
  if (digest.backfill && digest.backfill.state === 'ready') {
    mergeAlerts(games, digest.alerts || [], now);
  } else {
    console.log('feed is still backfilling; skipping snapshot');
  }

  await gradePending(games, now);
  saveStore(games, before, now);
}

function mergeAlerts(games, alerts, now) {
  const groups = new Map();
  for (const alert of alerts) {
    const key = alert.gameId || `${alert.sport}|${alert.matchup}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(alert);
  }
  for (const [key, rows] of groups) {
    const record = buildRecord(key, rows, now);
    if (!record) continue;
    const old = games.get(key);
    if (old && old.status !== 'pending') continue;
    if (old && totalOf(record.counts) < totalOf(old.counts)) continue;
    games.set(key, record);
  }
}

function loadStore() {
  const store = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { games: [] };
  return { games: new Map(store.games.map((g) => [g.key, g])), before: JSON.stringify(store.games) };
}

async function gradePending(games, now) {
  for (const game of games.values()) {
    if (game.status !== 'pending') continue;
    const startMs = Date.parse(game.start);
    if (now - startMs < GRADE_AFTER_MS) continue;
    const final = await findFinal(game);
    if (final) {
      game.score = final.score;
      game.espn = final.espn;
      game.status = 'final';
    } else if (now - startMs > GIVE_UP_MS) {
      game.status = 'void';
    }
  }
}

function saveStore(games, before, now) {
  const list = [...games.values()].sort((a, b) => a.start.localeCompare(b.start) || a.key.localeCompare(b.key));
  if (JSON.stringify(list) === before) {
    console.log('no changes');
    return;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const body = list.map((g) => JSON.stringify(g)).join(',\n');
  fs.writeFileSync(OUT, `{"updatedAt":"${new Date(now).toISOString()}","games":[\n${body}\n]}\n`);
  const counts = list.reduce((acc, g) => ({ ...acc, [g.status]: (acc[g.status] || 0) + 1 }), {});
  console.log('saved', list.length, counts);
}

module.exports = { loadStore, mergeAlerts, gradePending, saveStore };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

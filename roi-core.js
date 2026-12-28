// Shared by scripts/track-roi.js (GitHub Actions) and roi.js (browser) so both grade games identically.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RoiCore = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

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
    [/\bathletic (club|bilbao)\b/g, 'bilbao'],
    [/\bmadeira\b/g, 'maritimo'],
    [/^st\b/g, 'saint'],
  ];

  const STOP = new Set([
    'fc', 'cf', 'sc', 'afc', 'ac', 'as', 'ss', 'ud', 'cd', 'bk', 'fk', 'sk', 'club', 'the', 'de', 'la', 'vs', 'and',
    'united', 'city', 'town', 'athletic', 'atletico', 'real', 'deportivo',
  ]);

  // ESPN marks these "post" without a real result.
  const VOID_STATUS = /POSTPONED|CANCELED|CANCELLED|SUSPENDED|FORFEIT|ABANDONED/;

  function norm(s) {
    let t = String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    t = t.replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
    for (const [re, to] of ALIASES) t = t.replace(re, to);
    return t;
  }

  function tokens(s, keepCommon) {
    const all = norm(s).split(/\s+/).filter((w) => w.length > 1);
    if (keepCommon) return all;
    const kept = all.filter((w) => !STOP.has(w));
    return kept.length ? kept : all;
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
    if (distinctive.length && A.some((t) => B.includes(t))) return Math.max(base, 0.66);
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

  function etDate(ms) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(ms)).replace(/-/g, '');
  }

  function scoreboardUrl(sport, date) {
    const [route, extra] = BOARDS[sport];
    return `https://site.api.espn.com/apis/site/v2/sports/${route}/scoreboard?dates=${date}${extra}`;
  }

  function num(v) {
    if (v == null || v === '') return null;
    const s = String(v).trim().toLowerCase();
    if (s === 'even' || s === 'ev') return 100;
    if (s === 'pk' || s === 'pick') return 0;
    const n = Number(s.replace(/^\+/, ''));
    return Number.isFinite(n) ? n : null;
  }

  // DraftKings open/current lines from a scoreboard odds entry or a summary pickcenter entry.
  function parseOdds(o) {
    if (!o) return null;
    const pair = (market, field) => {
      const side = (k) => {
        const s = (market && market[k]) || {};
        return { open: num(s.open && s.open[field]), now: num(s.close && s.close[field]) };
      };
      return { home: side('home'), away: side('away') };
    };
    const spread = pair(o.pointSpread, 'line');
    const ml = pair(o.moneyline, 'odds');
    const has = (p) => p.home.open != null && p.home.now != null;
    const homeSpread = spread.home.now != null ? spread.home.now : num(o.spread);
    const total = num(o.overUnder);
    if (!has(spread) && !has(ml) && homeSpread == null && total == null) return null;
    return {
      provider: (o.provider && (o.provider.displayName || o.provider.name)) || 'ESPN',
      spread: has(spread) ? spread : null,
      ml: has(ml) ? ml : null,
      homeSpread: Number.isFinite(homeSpread) ? homeSpread : null,
      total: Number.isFinite(total) && total > 0 ? total : null,
    };
  }

  function parseBroadcasts(comp) {
    const out = [];
    const seen = new Set();
    const add = (market, name, kind) => {
      const label = String(name || '').trim();
      if (!label) return;
      const key = `${String(market || '').toLowerCase()}|${label.toLowerCase()}|${String(kind || '').toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        market: String(market || '').toLowerCase(),
        name: label,
        kind: String(kind || '').toLowerCase(),
      });
    };
    for (const row of (comp && comp.geoBroadcasts) || []) {
      add(row.market && row.market.type, row.media && row.media.shortName, row.type && row.type.shortName);
    }
    for (const row of (comp && comp.broadcasts) || []) {
      for (const name of row.names || []) add(row.market, name, '');
    }
    return out;
  }

  function parseEvents(json) {
    return ((json && json.events) || []).map((ev) => {
      const comp = (ev.competitions || [])[0] || {};
      const rows = comp.competitors || [];
      const home = rows.find((c) => c.homeAway === 'home') || rows[0];
      const away = rows.find((c) => c.homeAway === 'away') || rows[1];
      const status = (comp.status && comp.status.type) || (ev.status && ev.status.type) || {};
      const team = (c) => (c && c.team) || {};
      const num = (c) => (c && c.score != null && c.score !== '' ? Number(c.score) : null);
      return {
        id: ev.id,
        odds: parseOdds((comp.odds || [])[0]),
        date: ev.date || comp.date,
        state: status.state || '',
        statusName: status.name || '',
        completed: !!status.completed,
        away: team(away).displayName || '',
        home: team(home).displayName || '',
        awayShort: team(away).shortDisplayName || team(away).abbreviation || '',
        homeShort: team(home).shortDisplayName || team(home).abbreviation || '',
        awayAbbr: team(away).abbreviation || '',
        homeAbbr: team(home).abbreviation || '',
        awayLogo: team(away).logo || '',
        homeLogo: team(home).logo || '',
        awayActive: team(away).isActive,
        homeActive: team(home).isActive,
        awayScore: num(away),
        homeScore: num(home),
        broadcasts: parseBroadcasts(comp),
        detail: status.detail || status.shortDetail || '',
        period: Number((comp.status && comp.status.period) || (ev.status && ev.status.period) || 0),
        clock: (comp.status && comp.status.displayClock) || (ev.status && ev.status.displayClock) || '',
      };
    });
  }

  // ET slate dates worth checking for a game that starts at startMs.
  function datesFor(startMs) {
    return [...new Set([etDate(startMs - 6 * 3600000), etDate(startMs), etDate(startMs + 6 * 3600000)])];
  }

  // Best ESPN event for { away, home, start }, as { g, flipped } (flipped: ESPN home is our away) or null.
  function matchEvent(game, events) {
    const startMs = typeof game.start === 'number' ? game.start : Date.parse(game.start);
    let best = null;
    for (const g of events) {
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
    return best;
  }

  // Returns { status: 'final', score, espn } | { status: 'void', espn } | null (not finished or not found).
  function resultFrom(game, events) {
    const best = matchEvent(game, events);
    if (!best) return null;
    const { g, flipped } = best;
    const espn = `${g.away} ${g.awayScore ?? ''} @ ${g.home} ${g.homeScore ?? ''}`.replace(/\s+/g, ' ').trim();
    if (VOID_STATUS.test(g.statusName)) return g.state === 'post' || g.completed ? { status: 'void', espn: `${espn} (${g.statusName})` } : null;
    if (!g.completed || g.state !== 'post') return null;
    if (!Number.isFinite(g.awayScore) || !Number.isFinite(g.homeScore)) return null;
    return {
      status: 'final',
      score: flipped ? { away: g.homeScore, home: g.awayScore } : { away: g.awayScore, home: g.homeScore },
      espn,
    };
  }

  function summaryUrl(sport, id) {
    return `https://site.api.espn.com/apis/site/v2/sports/${BOARDS[sport][0]}/summary?event=${id}`;
  }

  function scoreboardFetchUrls(sport, date) {
    const url = scoreboardUrl(sport, date);
    if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
      return [`${location.origin}/proxy/espn?u=${encodeURIComponent(url)}`];
    }
    const web = url.replace('https://site.api.espn.com/', 'https://site.web.api.espn.com/');
    return web === url ? [url] : [web, url];
  }

  const boards = new Map();
  async function fetchBoard(sport, date) {
    const key = `${sport}|${date}`;
    if (boards.has(key)) return boards.get(key);
    const pending = (async () => {
      for (const url of scoreboardFetchUrls(sport, date)) {
        try {
          const res = await fetch(url);
          if (!res.ok) continue;
          return await res.json();
        } catch { /* try the next ESPN host */ }
      }
      return null;
    })();
    boards.set(key, pending);
    return pending;
  }

  return {
    BOARDS, norm, tokens, overlap, sideMatch, codeMatch, etDate, scoreboardUrl, summaryUrl,
    parseEvents, parseOdds, parseBroadcasts, datesFor, matchEvent, resultFrom, fetchBoard,
  };
}));

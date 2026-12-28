// Tag board games that are on national TV (not a local/RSN feed).
(() => {
  const C = window.RoiCore;
  if (!C) return;

  const BOARD_TTL = 5 * 60000;
  const boards = new Map();
  const found = new Map();
  let running = null;
  let lastRun = 0;

  // Out-of-market packages sit on top of the local TV feed, so they are not national TV.
  const PACKAGE = /^(espn\+|espn plus|secn\+|sec network\+|accnx|acc network extra|btn\+|b1g\+|mw\+|flosports|flo sports|nba league pass|league pass|nhl\.tv|mlb\.tv|mls season pass)$/i;
  const LOCAL_CALL = /^[kw][a-z]{2,3}(?:-tv)?(?:\s*\d+)?$/i;
  const NFL_REGIONAL = /^(cbs|fox)$/i;

  async function getJson(url) {
    const hit = boards.get(url);
    if (hit && Date.now() - hit.at < BOARD_TTL) return hit.data;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      boards.set(url, { at: Date.now(), data });
      return data;
    } catch {
      return hit ? hit.data : null;
    }
  }

  async function boardJson(sport, date) {
    if (C.fetchBoard) return C.fetchBoard(sport, date);
    return getJson(C.scoreboardUrl(sport, date));
  }

  function halves(game) {
    const parts = String(game.matchup || '').split(/\s+vs\.?\s+/i);
    return parts.length === 2 ? { away: parts[0].trim(), home: parts[1].trim() } : null;
  }

  function isNationalOutlet(row) {
    if (!row || row.market !== 'national') return false;
    if (row.kind === 'radio') return false;
    const name = String(row.name || '').trim();
    if (!name || PACKAGE.test(name) || LOCAL_CALL.test(name) || /\blocal\b/i.test(name)) return false;
    return true;
  }

  function nationalNames(event) {
    const names = [];
    const seen = new Set();
    for (const row of event.broadcasts || []) {
      if (!isNationalOutlet(row)) continue;
      const key = row.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(row.name);
    }
    return names;
  }

  // ESPN marks every Sunday CBS/FOX game as national. Simultaneous games on those nets are regional.
  function nflRegionalIds(events) {
    const groups = new Map();
    for (const event of events) {
      const start = Date.parse(event.date);
      if (!Number.isFinite(start)) continue;
      for (const name of nationalNames(event)) {
        if (!NFL_REGIONAL.test(name)) continue;
        const key = `${name.toLowerCase()}|${start}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(event.id);
      }
    }
    const regional = new Set();
    for (const ids of groups.values()) {
      if (ids.length > 1) ids.forEach((id) => regional.add(id));
    }
    return regional;
  }

  function tvOf(event, sport, regionalIds) {
    const names = nationalNames(event);
    if (!names.length) return null;
    if (sport === 'NFL' && names.every((name) => NFL_REGIONAL.test(name)) && regionalIds.has(event.id)) return null;
    return { networks: names };
  }

  async function eventsFor(sport, startMs) {
    if (!C.BOARDS[sport] || !Number.isFinite(startMs)) return [];
    const events = [];
    const dates = C.datesFor(startMs);
    const jsons = await Promise.all(dates.map((date) => boardJson(sport, date)));
    for (const json of jsons) {
      if (json) events.push(...C.parseEvents(json));
    }
    return events;
  }

  function refresh(games) {
    if (running || Date.now() - lastRun < BOARD_TTL) return;
    lastRun = Date.now();
    running = (async () => {
      const bySport = new Map();
      for (const game of games) {
        if (!C.BOARDS[game.sport] || !Number.isFinite(game.startMs)) continue;
        if (!bySport.has(game.sport)) bySport.set(game.sport, []);
        bySport.get(game.sport).push(game);
      }
      for (const [sport, list] of bySport) {
        const events = [];
        const seen = new Set();
        for (const game of list) {
          for (const event of await eventsFor(sport, game.startMs)) {
            if (seen.has(event.id)) continue;
            seen.add(event.id);
            events.push(event);
          }
        }
        const regionalIds = sport === 'NFL' ? nflRegionalIds(events) : new Set();
        for (const game of list) {
          const names = halves(game);
          if (!names) continue;
          const hit = C.matchEvent({ ...names, start: game.startMs }, events);
          if (!hit) continue;
          const tv = tvOf(hit.g, sport, regionalIds);
          if (tv) found.set(game.key, tv);
          else found.delete(game.key);
        }
      }
    })().finally(() => {
      running = null;
      window.dispatchEvent(new Event('tv:ready'));
    });
  }

  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function html(game) {
    const tv = found.get(game.key);
    if (!tv) return '';
    const nets = tv.networks.join(' / ');
    return `<span class="tv-tag" title="National TV: ${esc(nets)}">Primetime</span>`;
  }

  function has(game) {
    return found.has(game.key);
  }

  window.TvTags = { refresh, html, has };
})();

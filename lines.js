// Open → current line movement per board game. ESPN (DraftKings) first, 4casters alert history as fallback.
(() => {
  const C = window.RoiCore;
  if (!C) return;

  const BOARD_TTL = 5 * 60000;
  const SUMMARY_TTL = 10 * 60000;
  const boards = new Map();
  const summaries = new Map();
  const found = new Map();
  let running = null;
  let lastRun = 0;

  async function getJson(url, cache, ttl) {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < ttl) return hit.data;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      cache.set(url, { at: Date.now(), data });
      return data;
    } catch {
      return hit ? hit.data : null;
    }
  }

  async function boardJson(sport, date) {
    if (C.fetchBoard) return C.fetchBoard(sport, date);
    return getJson(C.scoreboardUrl(sport, date), boards, BOARD_TTL);
  }

  function halves(game) {
    const parts = String(game.matchup || '').split(/\s+vs\.?\s+/i);
    return parts.length === 2 ? { away: parts[0].trim(), home: parts[1].trim() } : null;
  }

  async function espnMove(game) {
    const names = halves(game);
    if (!names || !C.BOARDS[game.sport] || !Number.isFinite(game.startMs)) return null;
    const events = [];
    const dates = C.datesFor(game.startMs);
    const boardsForGame = await Promise.all(dates.map((date) => boardJson(game.sport, date)));
    for (const json of boardsForGame) {
      if (json) events.push(...C.parseEvents(json));
    }
    const hit = C.matchEvent({ ...names, start: game.startMs }, events);
    if (!hit) return null;
    const { g, flipped } = hit;
    let odds = g.odds;
    if (!odds && g.id && game.sport !== 'SOCCER') {
      const json = await getJson(C.summaryUrl(game.sport, g.id), summaries, SUMMARY_TTL);
      odds = C.parseOdds(json && (json.pickcenter || [])[0]);
    }
    if (!odds) return null;
    const ours = flipped ? { a: 'home', b: 'away' } : { a: 'away', b: 'home' };
    const short = { away: g.awayShort || g.away, home: g.homeShort || g.home };
    return {
      source: odds.provider,
      a: short[ours.a],
      b: short[ours.b],
      spread: odds.spread ? { open: odds.spread[ours.a].open, now: odds.spread[ours.a].now } : null,
      ml: odds.ml && game.sport !== 'SOCCER'
        ? { a: odds.ml[ours.a], b: odds.ml[ours.b] }
        : null,
    };
  }

  function alertMove(game) {
    const ordered = (game.alerts || []).filter((x) => x.team && x.opponent).sort((x, y) => String(x.ts).localeCompare(String(y.ts)));
    if (!ordered.length) return null;
    const a = ordered[0].team;
    const b = ordered[0].opponent;
    const spreads = [];
    const mls = [];
    for (const x of ordered) {
      const mine = x.team === a;
      const line = String(x.take || '').match(/([+-]\d+(?:\.\d+)?)$/);
      if (x.kind === 'spread' && line) spreads.push(mine ? Number(line[1]) : -Number(line[1]));
      if (x.kind === 'moneyline' && Number.isFinite(Number(x.thinOdds)) && Number.isFinite(Number(x.heavyOdds))) {
        const take = Number(x.thinOdds);
        const opp = Number(x.heavyOdds);
        mls.push(mine ? { a: take, b: opp } : { a: opp, b: take });
      }
    }
    if (!spreads.length && !mls.length) return null;
    const first = (list) => list[0];
    const last = (list) => list[list.length - 1];
    return {
      source: '4casters alerts',
      a,
      b,
      spread: spreads.length ? { open: first(spreads), now: last(spreads) } : null,
      ml: mls.length && game.sport !== 'SOCCER'
        ? { a: { open: first(mls).a, now: last(mls).a }, b: { open: first(mls).b, now: last(mls).b } }
        : null,
    };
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
      await Promise.all([...bySport.entries()].map(async ([sport, list]) => {
        const dates = new Set();
        for (const game of list) for (const date of C.datesFor(game.startMs)) dates.add(date);
        await Promise.all([...dates].map((date) => boardJson(sport, date)));
      }));
      await Promise.all(games.map(async (game) => {
        try {
          const move = await espnMove(game);
          if (move) found.set(game.key, move);
        } catch {
          /* fall back to alerts */
        }
      }));
    })().finally(() => {
      running = null;
      window.dispatchEvent(new Event('lines:ready'));
    });
  }

  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const line = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : 'PK');
  const price = (n) => (n > 0 ? `+${n}` : `−${Math.abs(n)}`);
  const cents = (n) => (n < 0 ? n + 100 : n - 100);

  const hot = (side, lean) => (lean && side === lean.side ? ` lean ${lean.kind}` : '');

  function favSide(m) {
    const s = m.spread;
    if (s && s.now != null && s.now !== 0) return s.now < 0 ? 'a' : 'b';
    const x = m.ml;
    if (x && x.a.now != null && x.b && x.b.now != null && x.a.now !== x.b.now) return cents(x.a.now) < cents(x.b.now) ? 'a' : 'b';
    return null;
  }

  function spreadText(m, lean) {
    const s = m.spread;
    if (!s || s.open == null || s.now == null) return '';
    const aFav = s.now < 0 || (s.now === 0 && s.open < 0);
    const fav = aFav ? m.a : m.b;
    const open = aFav ? s.open : -s.open;
    const now = aFav ? s.now : -s.now;
    const d = Math.round((now - open) * 10) / 10;
    const toward = d < 0 ? (aFav ? 'a' : 'b') : (aFav ? 'b' : 'a');
    const move = d === 0
      ? 'no move'
      : d < 0
        ? `<b class="mv${hot(toward, lean)}">−${Math.abs(d)} fav</b>`
        : `<b class="mv${hot(toward, lean)}">+${d} dog</b>`;
    return `<div><span class="lm-k">Spread</span> ${esc(fav)} ${line(open)} → ${line(now)} · ${move}</div>`;
  }

  function mlText(m, lean) {
    const x = m.ml;
    if (!x || x.a.open == null || x.a.now == null) return '';
    const toA = cents(x.a.open) - cents(x.a.now);
    const toB = x.b && x.b.open != null && x.b.now != null ? cents(x.b.open) - cents(x.b.now) : -toA;
    if (toA === 0 && toB === 0) return `<div><span class="lm-k">ML</span> ${esc(m.a)} ${price(x.a.now)} · no move</div>`;
    const towardA = toA > 0 || (toA === 0 && toB < 0);
    const team = towardA ? m.a : m.b;
    const side = towardA ? x.a : x.b;
    const c = Math.abs(towardA ? toA : toB);
    return `<div><span class="lm-k">ML</span> ${esc(team)} ${price(side.open)} → ${price(side.now)} · <b class="mv${hot(towardA ? 'a' : 'b', lean)}">+${c}c toward ${esc(team)}</b></div>`;
  }

  function leanSide(game, m) {
    const [top, next] = game.sides || [];
    if (!top || !top.count || (next && next.count === top.count)) return null;
    const mine = C.tokens(top.name);
    const score = (name) => C.tokens(name).filter((t) => mine.includes(t)).length + C.sideMatch(top.name, name) / 2;
    const sa = score(m.a);
    const sb = score(m.b);
    if (Math.max(sa, sb) < 0.33 || sa === sb) return null;
    const side = sa > sb ? 'a' : 'b';
    const fav = favSide(m);
    return fav ? { side, kind: side === fav ? 'fav' : 'dog' } : null;
  }

  function html(game) {
    const m = found.get(game.key) || alertMove(game);
    if (!m) return '';
    const lean = leanSide(game, m);
    const body = spreadText(m, lean) + mlText(m, lean);
    if (!body) return '';
    const started = Number.isFinite(game.startMs) && game.startMs <= Date.now();
    return `<div class="line-move" title="Source: ${esc(m.source)}"><span class="lm-h">Open → ${started ? 'close' : 'now'} · ${esc(m.source)}</span>${body}</div>`;
  }

  // Direction of each market's move: { toward: 'a' | 'b' | null (no move), size } with spread points scaled to ~cents.
  function directions(m) {
    const out = [];
    const s = m.spread;
    if (s && s.open != null && s.now != null) {
      const d = Math.round((s.now - s.open) * 10) / 10;
      out.push({ toward: d === 0 ? null : d < 0 ? 'a' : 'b', size: Math.abs(d) * 20 });
    }
    const x = m.ml;
    if (x && x.a.open != null && x.a.now != null) {
      const toA = cents(x.a.open) - cents(x.a.now);
      const toB = x.b && x.b.open != null && x.b.now != null ? cents(x.b.open) - cents(x.b.now) : -toA;
      const towardA = toA > 0 || (toA === 0 && toB < 0);
      out.push(toA === 0 && toB === 0
        ? { toward: null, size: 0 }
        : { toward: towardA ? 'a' : 'b', size: Math.abs(towardA ? toA : toB) });
    }
    return out;
  }

  // Sort key for "line moving with lean": toward lean 2, no move 1, against 0 per market; ties by size toward lean.
  function alignment(game) {
    const m = found.get(game.key) || alertMove(game);
    if (!m) return null;
    const lean = leanSide(game, m);
    if (!lean) return null;
    const dirs = directions(m);
    if (!dirs.length) return null;
    let points = 0;
    let size = 0;
    for (const d of dirs) {
      if (d.toward === lean.side) {
        points += 2;
        size += d.size;
      } else if (d.toward == null) {
        points += 1;
      } else {
        size -= d.size;
      }
    }
    return { score: points / dirs.length, size };
  }

  window.LineMoves = { refresh, html, alignment };
})();

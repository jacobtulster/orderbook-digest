// House heat map: book P/L for every score, from Kalshi + Polymarket counted trades.
(() => {
  const C = window.RoiCore;
  if (!C) return;

  const FEED = 'https://orderbook-pings.fly.dev';
  const HEAT_API = 'https://orderbook-heat-api.payet1357.workers.dev';
  const GAMMA = 'https://gamma-api.polymarket.com';
  const POLY = 'https://data-api.polymarket.com/v2';
  const TRADE_MS = 30000;
  const SCORE_MS = 20000;
  const DIGEST_MS = 30000;
  const POOL = 4;

  const SERIES = {
    NFL: { game: ['KXNFLGAME'], spread: ['KXNFLSPREAD'], total: ['KXNFLTOTAL'] },
    NCAAF: { game: ['KXNCAAFGAME'], spread: ['KXNCAAFSPREAD'], total: ['KXNCAAFTOTAL'] },
    NBA: { game: ['KXNBAGAME'], spread: ['KXNBASPREAD'], total: ['KXNBATOTAL'] },
    NCAAB: { game: ['KXNCAAMBGAME'], spread: ['KXNCAAMBSPREAD'], total: ['KXNCAAMBTOTAL'] },
    WNBA: { game: ['KXWNBAGAME'], spread: ['KXWNBASPREAD'], total: ['KXWNBATOTAL'] },
    NHL: { game: ['KXNHLGAME'], spread: ['KXNHLSPREAD'], total: ['KXNHLTOTAL'] },
    MLB: { game: ['KXMLBGAME'], spread: ['KXMLBSPREAD'], total: ['KXMLBTOTAL'] },
    SOCCER: {
      game: ['KXEPLGAME', 'KXEFLCHAMPIONSHIPGAME', 'KXLALIGAGAME', 'KXSERIEAGAME', 'KXBUNDESLIGAGAME', 'KXLIGUE1GAME', 'KXEREDIVISIEGAME', 'KXLIGAPORTUGALGAME', 'KXBELGIANPLGAME', 'KXSCOTTISHPREMGAME', 'KXSUPERLIGGAME', 'KXSWISSLEAGUEGAME', 'KXAUTBUNDESGAME', 'KXDENSUPERLIGAGAME', 'KXALLSVENSKANGAME', 'KXELITESERIENGAME', 'KXMLSGAME', 'KXLIGAMXGAME', 'KXBRASILEIROGAME', 'KXARGPREMDIVGAME', 'KXSAUDIPLGAME', 'KXJLEAGUEGAME', 'KXKLEAGUEGAME', 'KXUCLGAME', 'KXUELGAME'],
      spread: ['KXEPLSPREAD', 'KXEFLCHAMPIONSHIPSPREAD', 'KXLALIGASPREAD', 'KXSERIEASPREAD', 'KXBUNDESLIGASPREAD', 'KXLIGUE1SPREAD', 'KXEREDIVISIESPREAD', 'KXLIGAPORTUGALSPREAD', 'KXBELGIANPLSPREAD', 'KXSCOTTISHPREMSPREAD', 'KXSUPERLIGSPREAD', 'KXSWISSLEAGUESPREAD', 'KXAUTBUNDESSPREAD', 'KXDENSUPERLIGASPREAD', 'KXALLSVENSKANSPREAD', 'KXELITESERIENSPREAD', 'KXMLSSPREAD', 'KXLIGAMXSPREAD', 'KXBRASILEIROSPREAD', 'KXARGPREMDIVSPREAD', 'KXSAUDIPLSPREAD', 'KXJLEAGUESPREAD', 'KXKLEAGUESPREAD', 'KXUCLSPREAD', 'KXUELSPREAD'],
      total: ['KXEPLTOTAL', 'KXEFLCHAMPIONSHIPTOTAL', 'KXLALIGATOTAL', 'KXSERIEATOTAL', 'KXBUNDESLIGATOTAL', 'KXLIGUE1TOTAL', 'KXEREDIVISIETOTAL', 'KXLIGAPORTUGALTOTAL', 'KXBELGIANPLTOTAL', 'KXSCOTTISHPREMTOTAL', 'KXSUPERLIGTOTAL', 'KXSWISSLEAGUETOTAL', 'KXAUTBUNDESTOTAL', 'KXDENSUPERLIGATOTAL', 'KXALLSVENSKANTOTAL', 'KXELITESERIENTOTAL', 'KXMLSTOTAL', 'KXLIGAMXTOTAL', 'KXBRASILEIROTOTAL', 'KXARGPREMDIVTOTAL', 'KXSAUDIPLTOTAL', 'KXJLEAGUETOTAL', 'KXKLEAGUETOTAL', 'KXUCLTOTAL', 'KXUELTOTAL'],
    },
  };
  SERIES.MLS = SERIES.SOCCER;

  const heat = {
    games: [],
    maps: new Map(),
    books: new Map(),
    gameBooks: new Map(),
    events: new Map(),
    scores: new Map(),
    tape: new Map(),
    status: 'Waiting for today’s board',
    updatedAt: 0,
    expanded: new Set(),
    loading: false,
    primed: new Set(),
    kalshiRoot: '',
    slateAt: 0,
    fourcaster: new Map(),
    bookCache: null,
    liveCache: null,
    sort: 'close',
    aiClose: false,
    heatSport: 'all',
    onlyRecs: false,
    query: '',
    diamondSport: 'all',
    diamondPick: '',
    ratings: new Map(),
    pregameMaps: new Map(),
    pregameAt: '',
    clientPregameBooks: new Map(),
    patternsCache: null,
    patternsEtag: '',
    aiCache: null,
    aiEtag: '',
    intelOpen: new Set(),
    learningCache: null,
    learningEtag: '',
    brainOpen: false,
  };

  const US_LEAGUES = [
    { sport: 'NFL', league: 'NFL', kind: 'football' },
    { sport: 'NCAAF', league: 'NCAAF', kind: 'football' },
    { sport: 'NBA', league: 'NBA', kind: 'basketball' },
    { sport: 'NCAAB', league: 'NCAAB', kind: 'basketball' },
    { sport: 'MLB', league: 'MLB', kind: 'baseball' },
    { sport: 'NHL', league: 'NHL', kind: 'hockey' },
  ];
  const SOCCER_SQUARE = 60000;

  const view = document.getElementById('heatView');
  const grid = document.getElementById('heatGrid');
  const note = document.getElementById('heatNote');
  const sortBar = document.getElementById('heatSort');
  let searchInput = document.getElementById('heatSearch');
  let searchClear = document.getElementById('heatSearchClear');
  let searchBound = false;
  const diamond = document.getElementById('heatDiamond');
  let scrollHoldUntil = 0;
  let renderTimer = 0;
  let lastGridHtml = '';
  let lastDiamondHtml = '';
  let lastSportsHtml = '';

  function holdScroll() {
    scrollHoldUntil = Date.now() + 180;
  }

  function scrollHeld() {
    return Date.now() < scrollHoldUntil;
  }

  function queueRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = 0;
      render();
    }, 180);
  }

  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const KEEP_CASE = new Set(['fc', 'cf', 'afc', 'sc', 'bk', 'fk', 'sk', 'lsu', 'ucf', 'usc', 'ucla', 'unlv', 'byu', 'smu', 'tcu', 'unc', 'usf', 'fiu', 'fau', 'uab', 'utep', 'utsa', 'fdu', 'liu', 'njit', 'uic', 'uconn', 'qpr']);
  const SMALL_WORD = new Set(['of', 'at', 'the', 'and']);
  function pretty(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    if (/[a-z]/.test(raw) && /[A-Z]/.test(raw)) {
      return raw.replace(/\bFc\b/g, 'FC').replace(/\bCf\b/g, 'CF').replace(/\bAfc\b/g, 'AFC').replace(/\bVs\b/g, 'vs');
    }
    return raw.toLowerCase().split(/(\s+|[-/])/).map((part, index) => {
      if (!part || /^\s+$/.test(part) || part === '-' || part === '/') return part;
      if (KEEP_CASE.has(part)) return part.toUpperCase();
      if (index > 0 && SMALL_WORD.has(part)) return part;
      if (part === 'st' || part === 'st.') return 'St.';
      return part.charAt(0).toUpperCase() + part.slice(1);
    }).join('').replace(/\bVs\b/g, 'vs');
  }
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const money = (n) => {
    const v = Math.round(Number(n) || 0);
    const sign = v > 0 ? '+' : v < 0 ? '−' : '';
    const abs = Math.abs(v);
    if (abs >= 10000) return `${sign}$${Math.round(abs / 1000)}K`;
    if (abs >= 1000) return `${sign}$${(abs / 1000).toFixed(1)}K`;
    return `${sign}$${abs}`;
  };
  const cash = (n) => money(n).replace(/^\+/, '');
  const pct = (n) => `${Math.round((Number(n) || 0) * 1000) / 10}%`.replace('.0%', '%');

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const idle = () => new Promise((resolve) => setTimeout(resolve, 0));

  function heatVisible() {
    return !!(view && !view.hidden);
  }

  async function snapshotTag(url) {
    try {
      const res = await fetch(url, { method: 'HEAD', cache: 'no-cache' });
      if (!res.ok) return '';
      return res.headers.get('ETag') || res.headers.get('Last-Modified') || '';
    } catch {
      return '';
    }
  }

  async function getJson(url, tries = 5, cacheMode = 'no-store') {
    let last = null;
    for (let i = 0; i < tries; i += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 50000);
      try {
        const res = await fetch(url, { cache: cacheMode, signal: controller.signal });
        if (res.status === 429) {
          await sleep(1400 * (i + 1));
          continue;
        }
        if (!res.ok) throw new Error(`${res.status}`);
        return res.json();
      } catch (err) {
        last = err;
        await sleep(250 * (i + 1));
      } finally {
        clearTimeout(timer);
      }
    }
    throw last || new Error(`fetch failed ${url}`);
  }

  function kalshiRoots() {
    const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    if (local) return [`${location.origin}/proxy/kalshi/trade-api/v2`];
    return [`${FEED}/kalshi/trade-api/v2`];
  }

  async function kalshiGet(path) {
    const root = heat.kalshiRoot || kalshiRoots()[0];
    const data = await getJson(`${root}${path}`, path.includes('/trades') ? 4 : 2);
    heat.kalshiRoot = root;
    heat.kalshiLive = true;
    return data;
  }

  async function ensureKalshi() {
    if (heat.kalshiChecked) return heat.kalshiLive;
    heat.kalshiChecked = true;
    try {
      const root = kalshiRoots()[0];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`${root}/exchange/status`, { cache: 'no-store', signal: controller.signal });
      clearTimeout(timer);
      heat.kalshiLive = res.ok;
      if (res.ok) heat.kalshiRoot = root;
    } catch {
      heat.kalshiLive = false;
    }
    return heat.kalshiLive;
  }

  async function loadKalshiSnapshot() {
    try {
      const snap = await getJson(`heat/live.json?t=${Date.now()}`, 2);
      heat.snapshot = snap;
      return snap;
    } catch {
      return heat.snapshot || null;
    }
  }

  function hydrateBooks(game, raws) {
    return (raws || []).filter((raw) => raw.source !== 'Polymarket' || polyBookFits(game, raw.label, raw.slug)).map((raw) => {
      const listed = raw.kind === 'spread' ? listedSpreadStrike(raw.label) : null;
      const book = emptyBook({
        ...raw,
        strike: listed != null ? listed : raw.strike,
        ticker: raw.ticker || `cache:${raw.label}`,
        source: raw.source || 'Kalshi',
        gameKey: game.key,
      });
      book.houseYes = Number(raw.houseYes) || 0;
      book.houseNo = Number(raw.houseNo) || 0;
      book.dollars = Number(raw.dollars) || 0;
      book.contracts = Number(raw.contracts) || 0;
      book.trades = Number(raw.trades) || 0;
      book.last = Number(raw.last) || 0;
      book.primed = true;
      return book;
    });
  }

  function indexBooks(snap) {
    const byKey = new Map();
    for (const row of (snap && snap.games) || []) {
      if (row && row.key) byKey.set(row.key, row);
    }
    if (snap) snap._byKey = byKey;
    return snap;
  }

  function cacheBooks(game) {
    const row = cacheRow(game);
    if (!row) return [];
    if (Number.isFinite(row.startMs) && !Number.isFinite(game.startMs)) game.startMs = row.startMs;
    return hydrateBooks(game, row.books);
  }

  async function loadHeatVersion(force = false) {
    const now = Date.now();
    if (!force && heat.version && now - (heat.versionAt || 0) < 2000) return heat.version;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${HEAT_API}/version`, { cache: 'no-store', signal: controller.signal });
      if (!res.ok) return null;
      const ver = await res.json();
      heat.version = ver;
      heat.versionAt = Date.now();
      return ver;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchJsonWithEtag(url, lastEtag) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const headers = {};
      if (lastEtag) headers['If-None-Match'] = lastEtag;
      const res = await fetch(url, { cache: 'no-store', headers, signal: controller.signal });
      if (res.status === 304) return { notModified: true, etag: lastEtag || '' };
      if (!res.ok) throw new Error(`${res.status}`);
      return {
        notModified: false,
        etag: res.headers.get('ETag') || '',
        data: await res.json(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadLiveCache() {
    try {
      const ver = await loadHeatVersion();
      if (ver && ver.liveEtag && heat.liveCache && heat.liveEtag === ver.liveEtag) {
        return heat.liveCache;
      }
      if (!ver || ver.liveEtag || ver.liveAt) {
        const res = await fetchJsonWithEtag(`${HEAT_API}/live.json`, heat.liveEtag);
        if (res.notModified && heat.liveCache) return heat.liveCache;
        const snap = res.data;
        if (snap && snap.games) {
          const nextAt = Date.parse(snap.updatedAt || '') || 0;
          const bestAt = Date.parse((heat.liveCache && heat.liveCache.updatedAt) || '') || 0;
          if (!heat.liveCache || nextAt >= bestAt) heat.liveCache = snap;
          heat.liveEtag = res.etag || (ver && ver.liveEtag) || heat.liveEtag || '';
          heat.liveSource = 'worker';
          return heat.liveCache;
        }
      }
    } catch { /* fall back to static heat/live.json */ }

    if (heat.liveCache && heat.liveSource !== 'worker' && await snapshotTag('heat/live.json') === heat.liveTag && heat.liveTag) {
      return heat.liveCache;
    }
    try {
      const snap = await getJson('heat/live.json', 2, 'no-cache');
      if (snap && snap.games) {
        const nextAt = Date.parse(snap.updatedAt || '') || 0;
        const bestAt = Date.parse((heat.liveCache && heat.liveCache.updatedAt) || '') || 0;
        if (!heat.liveCache || nextAt >= bestAt) heat.liveCache = snap;
        heat.liveTag = await snapshotTag('heat/live.json') || heat.liveTag || snap.updatedAt || '1';
        heat.liveSource = 'static';
      }
    } catch { /* live scores are optional until the publisher writes them */ }
    return heat.liveCache || null;
  }

  async function loadBookCache() {
    try {
      const ver = await loadHeatVersion();
      if (ver && ver.booksEtag && heat.bookCache && heat.bookEtag === ver.booksEtag) {
        return heat.bookCache;
      }
      if (!ver || ver.booksEtag || ver.booksAt) {
        const res = await fetchJsonWithEtag(`${HEAT_API}/books.json`, heat.bookEtag);
        if (res.notModified && heat.bookCache) return heat.bookCache;
        const snap = res.data;
        if (snap && Array.isArray(snap.games)) {
          heat.bookCache = indexBooks(snap);
          heat.bookEtag = res.etag || (ver && ver.booksEtag) || heat.bookEtag || '';
          heat.bookSource = 'worker';
          return snap;
        }
      }
    } catch { /* fall back to static heat/books.json */ }

    if (heat.bookCache && heat.bookSource !== 'worker' && heat.bookTag && await snapshotTag('heat/books.json') === heat.bookTag) {
      return heat.bookCache;
    }
    try {
      const snap = await getJson('heat/books.json', 2, 'no-cache');
      if (snap && Array.isArray(snap.games)) {
        const nextAt = Date.parse(snap.updatedAt || '') || 0;
        const bestAt = Date.parse((heat.bookCache && heat.bookCache.updatedAt) || '') || 0;
        if (!heat.bookCache || nextAt >= bestAt) {
          heat.bookCache = indexBooks(snap);
          heat.bookSource = 'static';
        }
        heat.bookTag = await snapshotTag('heat/books.json') || snap.updatedAt || '1';
        return heat.bookCache;
      }
    } catch { /* cache is optional away from the local server */ }
    return heat.bookCache || null;
  }

  async function loadPatternsCache() {
    try {
      const ver = await loadHeatVersion();
      if (ver && !ver.patternsEtag && !ver.patternsAt) return heat.patternsCache || null;
      if (ver && ver.patternsEtag && heat.patternsCache && heat.patternsEtag === ver.patternsEtag) {
        return heat.patternsCache;
      }
      const res = await fetchJsonWithEtag(`${HEAT_API}/patterns.json`, heat.patternsEtag);
      if (res.notModified && heat.patternsCache) return heat.patternsCache;
      if (res.data && res.data.games) {
        const changed = heat.patternsEtag !== (res.etag || '') || !heat.patternsCache;
        heat.patternsCache = res.data;
        heat.patternsEtag = res.etag || (ver && ver.patternsEtag) || '';
        if (changed && heatVisible()) queueRender();
      }
    } catch { /* patterns optional until generated */ }
    return heat.patternsCache || null;
  }

  async function loadAiCache() {
    try {
      const ver = await loadHeatVersion();
      if (ver && !ver.aiEtag && !ver.aiAt) return heat.aiCache || null;
      if (ver && ver.aiEtag && heat.aiCache && heat.aiEtag === ver.aiEtag) {
        return heat.aiCache;
      }
      const res = await fetchJsonWithEtag(`${HEAT_API}/ai.json`, heat.aiEtag);
      if (res.notModified && heat.aiCache) return heat.aiCache;
      if (res.data && res.data.games) {
        const changed = heat.aiEtag !== (res.etag || '') || !heat.aiCache;
        heat.aiCache = res.data;
        heat.aiEtag = res.etag || (ver && ver.aiEtag) || '';
        if (changed && heatVisible()) queueRender();
      }
    } catch { /* AI opinions optional until GEMINI_API_KEY is configured */ }
    return heat.aiCache || null;
  }

  async function loadLearningCache() {
    try {
      const ver = await loadHeatVersion();
      if (ver && !ver.learningEtag && !ver.learningAt) return heat.learningCache || null;
      if (ver && ver.learningEtag && heat.learningCache && heat.learningEtag === ver.learningEtag) {
        return heat.learningCache;
      }
      const res = await fetchJsonWithEtag(`${HEAT_API}/learning.json`, heat.learningEtag);
      if (res.notModified && heat.learningCache) return heat.learningCache;
      if (res.data && typeof res.data === 'object') {
        const changed = heat.learningEtag !== (res.etag || '') || !heat.learningCache;
        heat.learningCache = res.data;
        heat.learningEtag = res.etag || (ver && ver.learningEtag) || '';
        if (changed && heatVisible()) queueRender();
      }
    } catch { /* learning optional until generated */ }
    return heat.learningCache || null;
  }

  function renderBrain() {
    if (!grid || !grid.parentNode) return;
    let el = document.getElementById('heatBrain');
    const L = heat.learningCache;
    if (!L) {
      if (el) el.hidden = true;
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'heatBrain';
      el.className = 'heat-brain';
      el.addEventListener('click', (event) => {
        if (!event.target.closest('.brain-bar')) return;
        heat.brainOpen = !heat.brainOpen;
        renderBrain();
      });
      grid.parentNode.insertBefore(el, grid);
    }
    el.hidden = false;
    const ar = L.aiRecord || {};
    const hs = L.heatStats || {};
    const hn = hs.houseNeed || {};
    const rr = L.recRoi || {};
    const rAll = rr.overall || {};
    const rDog = rr.dog || {};
    const rFav = rr.fav || {};
    const byDay = Array.isArray(rr.byDay) ? rr.byDay : [];
    const rules = Array.isArray(L.rules) ? L.rules : [];
    const lessons = Array.isArray(L.recentLessons) ? L.recentLessons : [];
    const recents = Array.isArray(L.recentGraded) && L.recentGraded.length
      ? L.recentGraded
      : (Array.isArray(L.recentHeatGraded) ? L.recentHeatGraded : []);

    const fmtUnits = (u) => `${Number(u) >= 0 ? '+' : ''}${Number(u || 0).toFixed(2)}u`;
    const fmtRoi = (r) => `${Number(r) >= 0 ? '+' : ''}${Number(r || 0).toFixed(1)}%`;
    const recRoiCls = Number(rAll.units || 0) < 0 ? 'down' : 'up';

    const aiTxt = ar.decided > 0
      ? `<b>${ar.wins}-${ar.losses}</b> (${Math.round(ar.winPct || 0)}% · ${fmtRoi(ar.roiPct)})`
      : 'Pending finals';
    const hnTxt = hn.decided > 0
      ? `<b>${hn.wins}-${hn.losses}</b> (${Math.round(hn.winPct || 0)}%)`
      : '—';
    const recTxt = rAll.decided > 0
      ? `<b>${rAll.wins}-${rAll.losses}</b> (<span class="${recRoiCls}">${fmtRoi(rAll.roiPct)} · ${fmtUnits(rAll.units)}</span>)`
      : (L.pendingRecs > 0 ? `${L.pendingRecs} pending` : 'Pending finals');

    const recSectionHtml = (compact = false) => {
      if (!rAll.decided && !byDay.length && !L.pendingRecs) return '';
      const splitParts = [];
      if (rDog.decided > 0) splitParts.push(`DOG <b>${rDog.wins}-${rDog.losses}</b> (${fmtRoi(rDog.roiPct)})`);
      if (rFav.decided > 0) splitParts.push(`FAV <b>${rFav.wins}-${rFav.losses}</b> (${fmtRoi(rFav.roiPct)})`);
      if (L.pendingRecs > 0) splitParts.push(`${L.pendingRecs} pending`);
      const summaryLine = rAll.decided > 0
        ? `<div class="brain-rec-sum">Overall <b>${rAll.wins}-${rAll.losses}${rAll.pushes ? `-${rAll.pushes}` : ''}</b> (${Math.round(rAll.winPct || 0)}%) · <span class="${recRoiCls}">${fmtRoi(rAll.roiPct)} · ${fmtUnits(rAll.units)}</span>${splitParts.length ? ` · ${splitParts.join(' · ')}` : ''}</div>`
        : `<div class="brain-rec-sum">${splitParts.join(' · ') || 'Waiting for finished games'}</div>`;
      const dayRows = byDay.slice(0, compact ? 5 : 14).map((d) => {
        const cls = Number(d.units || 0) < 0 ? 'down' : 'up';
        const dDate = new Date(`${d.date}T12:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
        const pills = (Array.isArray(d.games) ? d.games : []).map((gm) => {
          const rc = gm.result === 'W' ? 'w' : (gm.result === 'L' ? 'l' : 'p');
          return `<span class="rec-day-chip ${rc}" title="${esc(pretty(gm.matchup || ''))} (${esc(gm.score || '')})">${esc(gm.result)} ${esc(sideNick(gm.pickTeam || '', gm.sport || ''))} ${esc(gm.market || '')}</span>`;
        }).join('');
        return `<div class="brain-day"><div class="brain-day-head"><b>${esc(dDate)}</b><span>${d.wins}-${d.losses}${d.pushes ? `-${d.pushes}` : ''} (${Math.round(d.winPct || 0)}%)</span><span class="${cls}">${fmtRoi(d.roiPct)} · ${fmtUnits(d.units)}</span><small>DOG ${d.dog ? `${d.dog.wins}-${d.dog.losses}` : '0-0'} · FAV ${d.fav ? `${d.fav.wins}-${d.fav.losses}` : '0-0'}</small></div>${(!compact && pills) ? `<div class="brain-day-games">${pills}</div>` : ''}</div>`;
      }).join('');
      return `<div class="brain-sec${compact ? ' rec-roi-strip' : ''}"><h4>Recommendations Daily ROI</h4>${summaryLine}${dayRows ? `<div class="brain-days">${dayRows}</div>` : ''}</div>`;
    };

    let drawer = '';
    if (heat.brainOpen) {
      const recSec = recSectionHtml(false);
      const noteHtml = L.calibrationNote ? `<div class="brain-note">${esc(L.calibrationNote)}</div>` : '';
      const rulesHtml = rules.length
        ? `<div class="brain-sec"><h4>Learned Playbook (${rules.length})</h4><div class="brain-rules">${rules.map((r, i) => `<div class="brain-rule"><span class="brain-scope ${r.weight === 'high' ? 'hi' : ''}">${esc(r.scope || 'ALL')}</span><div><b>${i + 1}. ${esc(r.rule || '')}</b><small>${esc(r.evidence || '')}</small></div></div>`).join('')}</div></div>`
        : '';
      const lessonsHtml = lessons.length
        ? `<div class="brain-sec"><h4>Latest Post-Game Lessons</h4><ul class="brain-lessons">${lessons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`
        : '';
      const recHtml = recents.length
        ? `<div class="brain-sec"><h4>Recent Graded (${L.recentGraded && L.recentGraded.length ? 'AI' : 'Heat Map'})</h4><div class="brain-recents">${recents.slice(0, 6).map((g) => {
          const res = g.aiResult || g.houseResult || 'P';
          const cls = res === 'W' ? 'w' : (res === 'L' ? 'l' : 'p');
          const lbl = g.ai ? `${g.ai.pick || 'Pass'} (${g.ai.confidence || '—'}/10)` : `House ${g.houseNeed || ''} · $${Math.round((Number(g.dollars) || 0) / 1000)}K`;
          return `<div class="brain-rec"><span class="intel-wl ${cls}">${esc(res === 'PASS' ? '—' : res)}</span><span class="intel-am">${esc(pretty(g.matchup || ''))}</span><span class="intel-meta">${esc(g.score || '')} · ${esc(lbl)}</span></div>`;
        }).join('')}</div></div>`
        : '';
      drawer = `<div class="brain-drawer">${recSec}${noteHtml}${rulesHtml}${lessonsHtml}${recHtml}</div>`;
    } else if (heat.onlyRecs) {
      const strip = recSectionHtml(true);
      if (strip) drawer = `<div class="brain-drawer">${strip}</div>`;
    }
    const bar = `<button type="button" class="brain-bar"><span class="brain-title">AI Brain</span><span class="brain-stat"><small>Recs ROI</small> ${recTxt}</span><span class="brain-stat"><small>AI</small> ${aiTxt}</span><span class="brain-stat"><small>House edge</small> ${hnTxt}</span><span class="brain-stat"><small>Rules</small> <b>${rules.length}</b> ${heat.brainOpen ? '▴' : '▾'}</span></button>`;
    const nextHtml = `${bar}${drawer}`;
    if (el.dataset.sig !== nextHtml) {
      el.dataset.sig = nextHtml;
      el.innerHTML = nextHtml;
    }
  }

  function aiPickRole(game) {
    const key = game && game.key;
    const ai = key && heat.aiCache && heat.aiCache.games && heat.aiCache.games[key];
    if (!ai) return null;
    const side = String(ai.side || '').toLowerCase();
    const pick = String(ai.pick || '').trim();
    if (side === 'pass' || /^pass\b/i.test(pick)) return null;

    // Priority 1: explicit spread/ML sign in pick text (e.g. "Fulham +1.0", "Michigan -24.5"); ignore +0/-0 PK picks.
    if (/(?:^|\s)\+(?!0(?:\.0+)?(?:\s|$))\d/.test(pick)) return 'DOG';
    if (/(?:^|\s)[-−](?!0(?:\.0+)?(?:\s|$))\d/.test(pick)) return 'FAV';

    const pat = heat.patternsCache && heat.patternsCache.games && heat.patternsCache.games[key];
    const map = heat.maps.get(key);
    const pickLow = pick.toLowerCase();
    const matchesTeam = (name) => {
      const clean = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (!clean) return false;
      if (pickLow.includes(clean)) return true;
      const toks = clean.split(' ').filter((w) => w.length >= 3 && !/^(fc|afc|cf|sc|the|city|united)$/.test(w));
      return toks.length > 0 && toks.some((w) => pickLow.includes(w));
    };

    // Priority 2: team name in pick vs dogTeam/favTeam (protects against swapped away/home side).
    const dogTeam = (pat && pat.dogTeam) || (map && map.fav && map.fav.dog) || '';
    const favTeam = (pat && pat.favTeam) || (map && map.fav && map.fav.name) || '';
    const hitDog = matchesTeam(dogTeam);
    const hitFav = matchesTeam(favTeam);
    if (hitDog && !hitFav) return 'DOG';
    if (hitFav && !hitDog) return 'FAV';

    // Priority 3: explicit role or side field fallback.
    const role = String(ai.role || '').toUpperCase();
    if (role === 'DOG' || role === 'FAV') return role;
    if (side !== 'away' && side !== 'home') return null;
    if (pat && pat.favTeam && pat.awayTeam && pat.homeTeam) {
      const favSide = pat.favTeam === pat.awayTeam ? 'away' : 'home';
      return side === favSide ? 'FAV' : 'DOG';
    }
    if (map && map.fav && map.names) {
      const favSide = (map.fav.side === 'away' || map.fav.name === map.names.away) ? 'away' : 'home';
      return side === favSide ? 'FAV' : 'DOG';
    }
    return null;
  }

  function intelHtml(game) {
    const key = game && game.key;
    if (!key) return '';
    const pat = heat.patternsCache && heat.patternsCache.games && heat.patternsCache.games[key];
    const ai = heat.aiCache && heat.aiCache.games && heat.aiCache.games[key];
    if (!pat && !ai) return '';

    const pills = [];
    const lines = [];
    let analogsHtml = '';
    let verdictHtml = '';
    let stampHtml = '';

    if (pat) {
      const lean = String(pat.lean || 'PASS').toUpperCase();
      const tone = lean === 'DOG' ? 'dog' : (lean === 'FAV' ? 'fav' : 'pass');
      const id = `pat:${key}`;
      const isOpen = heat.intelOpen.has(id);
      const rec = pat.record ? `${pat.record} (${Math.round(Number(pat.winPct) || 0)}%)` : '';
      const hasAnalogs = Array.isArray(pat.analogs) && pat.analogs.length > 0;
      const roiTxt = Number.isFinite(Number(pat.edgePct)) ? `${Number(pat.edgePct) >= 0 ? '+' : ''}${Number(pat.edgePct).toFixed(1)}% est ROI` : '';
      pills.push(`<button type="button" class="intel-pill ${tone}${isOpen ? ' open' : ''}" data-intel="${esc(id)}"><small>Pattern</small><span>${esc(pat.archetype || 'SIGNAL')}</span>${rec ? ` · <b>${esc(rec)}</b>` : ''} · ${esc(lean)}${hasAnalogs ? ` <small>${isOpen ? '▴' : '▾'}</small>` : ''}</button>`);
      lines.push(`<div class="intel-row"><b>${esc(pat.signal || 'Historical k-NN match')}</b><span>${esc(roiTxt)} · n=${esc(pat.sample || 0)}/${esc(pat.historyTotal || 0)} (${esc(pat.scope || 'ALL')})</span></div>`);
      if (isOpen && hasAnalogs) {
        analogsHtml = `<div class="intel-analogs">${pat.analogs.map((a) => `<div class="intel-analog"><span class="intel-wl ${a.won ? 'w' : 'l'}">${a.won ? 'W' : 'L'}</span><span class="intel-am">${esc(pretty(a.matchup || ''))}</span><span class="intel-meta">${esc(a.sport || '')} ${esc(a.line || '')} · ${esc(String(a.date || '').slice(5))} · ${esc(a.sim || 0)}%</span></div>`).join('')}</div>`;
      }
      if (!ai) {
        const call = lean === 'PASS' ? 'Pass' : `Lean ${pretty(pat.leanTeam || lean)}`;
        verdictHtml = `<div class="intel-role verdict"><b>Verdict</b> ${esc(call)}${rec ? ` (${esc(rec)}${roiTxt ? `, ${esc(roiTxt)}` : ''})` : ''}</div>`;
      }
    }

    if (ai) {
      const side = String(ai.side || 'pass').toLowerCase();
      const role = aiPickRole(game);
      const tone = side === 'pass' ? 'pass' : (role === 'DOG' ? 'dog' : (role === 'FAV' ? 'fav' : 'ai'));
      const map = heat.maps.get(key);
      const isLocked = !!(ai.frozen || gameStarted(game) || (map && map.live && map.live.state && map.live.state !== 'pre'));
      const stampTs = (isLocked && ai.pregame && ai.pregame.capturedAt) || ai.updatedAt;
      const tStr = stampTs ? new Date(stampTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      const stampLabel = isLocked ? 'Pregame locked' : (ai.trigger || 'Update');
      pills.push(`<span class="intel-pill ${tone} static"><small>AI ${esc(ai.confidence || '—')}/10</small><span>${esc(ai.pick || 'Pass')}</span></span>`);
      lines.push(`<div class="intel-role"><b>Hunter</b> ${esc(ai.hunter || '—')}</div>`);
      lines.push(`<div class="intel-role"><b>Skeptic</b> ${esc(ai.skeptic || '—')}</div>`);
      verdictHtml = `<div class="intel-role verdict"><b>Verdict</b> ${esc(ai.verdict || '—')}</div>`;
      stampHtml = `<div class="intel-stamp">${esc(stampLabel)}${tStr ? ` · ${esc(tStr)}` : ''}</div>`;
    }

    return `<div class="heat-intel"><div class="intel-pills">${pills.join('')}</div><div class="intel-box">${lines.join('')}${analogsHtml}${verdictHtml}${stampHtml}</div></div>`;
  }

  function snapshotBooks(game, names) {
    const snap = heat.snapshot;
    if (!snap || !Array.isArray(snap.games)) return [];
    const row = snap.games.find((g) => g.key === game.key)
      || snap.games.find((g) => sameMatch(game, g));
    if (!row) return [];
    return (row.books || []).map((raw) => {
      const book = emptyBook({
        ...raw,
        ticker: raw.ticker || `snap:${raw.label}`,
        source: 'Kalshi',
        gameKey: game.key,
        snapshot: true,
      });
      book.houseYes = Number(raw.houseYes) || 0;
      book.houseNo = Number(raw.houseNo) || 0;
      book.dollars = Number(raw.dollars) || 0;
      book.trades = Number(raw.trades) || 0;
      book.last = Number(raw.last) || 0;
      book.primed = true;
      return book;
    });
  }

  async function pool(items, n, fn) {
    const out = new Array(items.length);
    let next = 0;
    async function worker() {
      while (next < items.length) {
        const i = next;
        next += 1;
        out[i] = await fn(items[i], i);
      }
    }
    await Promise.all(Array.from({ length: Math.min(n, items.length) || 0 }, worker));
    return out;
  }

  function halves(matchup) {
    const parts = String(matchup || '').split(/\s+vs\.?\s+/i);
    return parts.length === 2 ? { away: parts[0].trim(), home: parts[1].trim() } : null;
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
    return {
      kind: 'upcoming',
      minutes: (days ? Number(days[1]) * 1440 : 0) + (hours ? Number(hours[1]) * 60 : 0) + (mins ? Number(mins[1]) : 0),
    };
  }

  function startOf(alerts) {
    const ordered = alerts.slice().sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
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

  function slateDate(ms) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  }

  function inBoard(startMs) {
    if (!Number.isFinite(startMs)) return false;
    const now = Date.now();
    return (startMs > now && startMs <= now + 24 * 3600000) || slateDate(startMs) === slateDate(now);
  }

  function groupDigest(alerts) {
    const map = new Map();
    for (const alert of alerts || []) {
      const key = alert.gameId || `${alert.sport}|${alert.matchup}`;
      if (!map.has(key)) map.set(key, { key, sport: alert.sport || 'Sport', matchup: alert.matchup || '', alerts: [] });
      const game = map.get(key);
      game.alerts.push(alert);
      if (alert.sport) game.sport = alert.sport;
      if (alert.matchup) game.matchup = alert.matchup;
    }
    return [...map.values()].map((game) => ({ ...game, startMs: startOf(game.alerts) })).filter((game) => inBoard(game.startMs));
  }

  function skipMarket(text) {
    if (/\b(champion|relegat(?:e|ed|ion)|outright|golden boot|top[\s-]?4|to qualify|make the playoffs|league winner|season winner)\b/i.test(text)) return true;
    if (/\bchampionship\b/i.test(text) && /\b(win|winner|champion)\b/i.test(text)) return true;
    if (/\bwin the\b.+\b(league|cup|title|championship|premier|series|division|conference)\b/i.test(text)) return true;
    if (/\b(1h|2h|1q|2q|3q|4q|1p|2p|3p|first half|1st half|second half|2nd half|team total|both teams|touchdown|player|anytime|exact margin)\b/i.test(text)) return true;
    if (/:\s*o\/u\b/i.test(text)) return false;
    return /\bo\/u\b/i.test(text);
  }

  function gameMoneyline(text, names) {
    const home = C.sideMatch(names.home, text) >= 0.5;
    const away = C.sideMatch(names.away, text) >= 0.5;
    if (/\b(champion|championship|premier league|la liga|serie a|bundesliga|ligue 1)\b/i.test(text) && !/\bvs\.?\b/i.test(text) && !(home && away)) return false;
    if (/\bwin on\b/i.test(text) && (home || away)) return true;
    if (/\b(draw|tie)\b/i.test(text) && (home || away || /\bvs\.?\b/i.test(text))) return true;
    return home && away;
  }

  async function kalshiEvents(series) {
    const hit = heat.events.get(series);
    if (hit && Date.now() - hit.at < 60000) return hit.rows;
    const rows = [];
    let failed = false;
    for (const status of ['open', 'closed']) {
      let cursor = '';
      for (let i = 0; i < 8; i += 1) {
        const q = new URLSearchParams({ series_ticker: series, limit: '200', status });
        if (cursor) q.set('cursor', cursor);
        let data;
        try { data = await kalshiGet(`/events?${q}`); } catch { failed = true; break; }
        rows.push(...(data.events || []));
        cursor = data.cursor || '';
        if (!cursor) break;
      }
      if (failed) break;
      if (rows.some((ev) => /26DEC26|27DEC26/.test(ev.event_ticker || '')) && status === 'open') break;
    }
    if (rows.length || !failed) heat.events.set(series, { at: Date.now(), rows });
    return rows;
  }

  const POLY_PREFIX = {
    nfl: 'NFL', cfb: 'NCAAF', nba: 'NBA', cbb: 'NCAAB', nhl: 'NHL', mlb: 'MLB', wnba: 'WNBA',
    mls: 'SOCCER', epl: 'SOCCER', ucl: 'SOCCER', efl: 'SOCCER', elc: 'SOCCER', lal: 'SOCCER',
    laliga: 'SOCCER', sea: 'SOCCER', seriea: 'SOCCER', bun: 'SOCCER', bund: 'SOCCER', fl1: 'SOCCER',
    bel: 'SOCCER', bel1: 'SOCCER', ere: 'SOCCER', por: 'SOCCER', scop: 'SOCCER', uel: 'SOCCER',
    bra: 'SOCCER', arg: 'SOCCER', spl: 'SOCCER',
  };
  const SLUG_PREFIX = { NFL: 'nfl', NCAAF: 'cfb', NBA: 'nba', NCAAB: 'cbb', NHL: 'nhl', MLB: 'mlb', WNBA: 'wnba' };

  const NHL_NICK = {
    anaheim: 'ducks', boston: 'bruins', buffalo: 'sabres', calgary: 'flames', carolina: 'hurricanes',
    chicago: 'blackhawks', colorado: 'avalanche', columbus: 'blue jackets', dallas: 'stars',
    detroit: 'red wings', edmonton: 'oilers', florida: 'panthers', 'los angeles': 'kings',
    minnesota: 'wild', montreal: 'canadiens', nashville: 'predators', 'new jersey': 'devils',
    'new york i': 'islanders', 'new york r': 'rangers', ottawa: 'senators', philadelphia: 'flyers',
    pittsburgh: 'penguins', 'san jose': 'sharks', seattle: 'kraken', 'st louis': 'blues',
    'tampa bay': 'lightning', toronto: 'maple leafs', utah: 'mammoth', vancouver: 'canucks',
    vegas: 'golden knights', washington: 'capitals', winnipeg: 'jets',
  };

  function nickKey(name) {
    return String(name || '').toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
  }

  const PRO_TEAMS = {
    NFL: {
      arizona: 'Arizona Cardinals', atlanta: 'Atlanta Falcons', baltimore: 'Baltimore Ravens', buffalo: 'Buffalo Bills',
      carolina: 'Carolina Panthers', chicago: 'Chicago Bears', cincinnati: 'Cincinnati Bengals', cleveland: 'Cleveland Browns',
      dallas: 'Dallas Cowboys', denver: 'Denver Broncos', detroit: 'Detroit Lions', 'green bay': 'Green Bay Packers',
      houston: 'Houston Texans', indianapolis: 'Indianapolis Colts', jacksonville: 'Jacksonville Jaguars', 'kansas city': 'Kansas City Chiefs',
      'las vegas': 'Las Vegas Raiders', 'los angeles c': 'Los Angeles Chargers', 'los angeles r': 'Los Angeles Rams',
      miami: 'Miami Dolphins', minnesota: 'Minnesota Vikings', 'new england': 'New England Patriots', 'new orleans': 'New Orleans Saints',
      'new york g': 'New York Giants', 'new york j': 'New York Jets', philadelphia: 'Philadelphia Eagles', pittsburgh: 'Pittsburgh Steelers',
      'san francisco': 'San Francisco 49ers', seattle: 'Seattle Seahawks', 'tampa bay': 'Tampa Bay Buccaneers',
      tennessee: 'Tennessee Titans', washington: 'Washington Commanders',
    },
    NBA: {
      atlanta: 'Atlanta Hawks', boston: 'Boston Celtics', brooklyn: 'Brooklyn Nets', charlotte: 'Charlotte Hornets',
      chicago: 'Chicago Bulls', cleveland: 'Cleveland Cavaliers', dallas: 'Dallas Mavericks', denver: 'Denver Nuggets',
      detroit: 'Detroit Pistons', 'golden state': 'Golden State Warriors', houston: 'Houston Rockets', indiana: 'Indiana Pacers',
      'los angeles c': 'Los Angeles Clippers', 'los angeles l': 'Los Angeles Lakers', memphis: 'Memphis Grizzlies', miami: 'Miami Heat',
      milwaukee: 'Milwaukee Bucks', minnesota: 'Minnesota Timberwolves', 'new orleans': 'New Orleans Pelicans', 'new york': 'New York Knicks',
      'oklahoma city': 'Oklahoma City Thunder', orlando: 'Orlando Magic', philadelphia: 'Philadelphia 76ers', phoenix: 'Phoenix Suns',
      portland: 'Portland Trail Blazers', sacramento: 'Sacramento Kings', 'san antonio': 'San Antonio Spurs', toronto: 'Toronto Raptors',
      utah: 'Utah Jazz', washington: 'Washington Wizards',
    },
    NHL: {
      anaheim: 'Anaheim Ducks', boston: 'Boston Bruins', buffalo: 'Buffalo Sabres', calgary: 'Calgary Flames',
      carolina: 'Carolina Hurricanes', chicago: 'Chicago Blackhawks', colorado: 'Colorado Avalanche', columbus: 'Columbus Blue Jackets',
      dallas: 'Dallas Stars', detroit: 'Detroit Red Wings', edmonton: 'Edmonton Oilers', florida: 'Florida Panthers',
      'los angeles': 'Los Angeles Kings', minnesota: 'Minnesota Wild', montreal: 'Montreal Canadiens', nashville: 'Nashville Predators',
      'new jersey': 'New Jersey Devils', 'new york i': 'New York Islanders', 'new york r': 'New York Rangers', ottawa: 'Ottawa Senators',
      philadelphia: 'Philadelphia Flyers', pittsburgh: 'Pittsburgh Penguins', 'san jose': 'San Jose Sharks', seattle: 'Seattle Kraken',
      'st louis': 'St. Louis Blues', 'tampa bay': 'Tampa Bay Lightning', toronto: 'Toronto Maple Leafs', utah: 'Utah Mammoth',
      vancouver: 'Vancouver Canucks', vegas: 'Vegas Golden Knights', washington: 'Washington Capitals', winnipeg: 'Winnipeg Jets',
    },
    MLB: {
      arizona: 'Arizona Diamondbacks', atlanta: 'Atlanta Braves', baltimore: 'Baltimore Orioles', boston: 'Boston Red Sox',
      'chicago c': 'Chicago Cubs', 'chicago w': 'Chicago White Sox', cincinnati: 'Cincinnati Reds', cleveland: 'Cleveland Guardians',
      colorado: 'Colorado Rockies', detroit: 'Detroit Tigers', houston: 'Houston Astros', 'kansas city': 'Kansas City Royals',
      'los angeles a': 'Los Angeles Angels', 'los angeles d': 'Los Angeles Dodgers', miami: 'Miami Marlins', milwaukee: 'Milwaukee Brewers',
      minnesota: 'Minnesota Twins', 'new york m': 'New York Mets', 'new york y': 'New York Yankees', athletics: 'Athletics',
      philadelphia: 'Philadelphia Phillies', pittsburgh: 'Pittsburgh Pirates', 'san diego': 'San Diego Padres',
      'san francisco': 'San Francisco Giants', seattle: 'Seattle Mariners', 'st louis': 'St. Louis Cardinals',
      'tampa bay': 'Tampa Bay Rays', texas: 'Texas Rangers', toronto: 'Toronto Blue Jays', washington: 'Washington Nationals',
    },
  };

  const CLUB_NICKS = [
    ['NFL', 'cardinals'], ['NFL', 'falcons'], ['NFL', 'ravens'], ['NFL', 'bills'], ['NFL', 'panthers'], ['NFL', 'bears'],
    ['NFL', 'bengals'], ['NFL', 'browns'], ['NFL', 'cowboys'], ['NFL', 'broncos'], ['NFL', 'lions'], ['NFL', 'packers'],
    ['NFL', 'texans'], ['NFL', 'colts'], ['NFL', 'jaguars'], ['NFL', 'chiefs'], ['NFL', 'raiders'], ['NFL', 'chargers'],
    ['NFL', 'rams'], ['NFL', 'dolphins'], ['NFL', 'vikings'], ['NFL', 'patriots'], ['NFL', 'saints'], ['NFL', 'giants'],
    ['NFL', 'jets'], ['NFL', 'eagles'], ['NFL', 'steelers'], ['NFL', '49ers'], ['NFL', 'seahawks'], ['NFL', 'buccaneers'],
    ['NFL', 'titans'], ['NFL', 'commanders'],
    ['NBA', 'hawks'], ['NBA', 'celtics'], ['NBA', 'nets'], ['NBA', 'hornets'], ['NBA', 'bulls'], ['NBA', 'cavaliers'],
    ['NBA', 'mavericks'], ['NBA', 'nuggets'], ['NBA', 'pistons'], ['NBA', 'warriors'], ['NBA', 'rockets'], ['NBA', 'pacers'],
    ['NBA', 'clippers'], ['NBA', 'lakers'], ['NBA', 'grizzlies'], ['NBA', 'heat'], ['NBA', 'bucks'], ['NBA', 'timberwolves'],
    ['NBA', 'pelicans'], ['NBA', 'knicks'], ['NBA', 'thunder'], ['NBA', 'magic'], ['NBA', '76ers'], ['NBA', 'suns'],
    ['NBA', 'trail blazers'], ['NBA', 'kings'], ['NBA', 'spurs'], ['NBA', 'raptors'], ['NBA', 'jazz'], ['NBA', 'wizards'],
    ['NHL', 'ducks'], ['NHL', 'bruins'], ['NHL', 'sabres'], ['NHL', 'flames'], ['NHL', 'hurricanes'], ['NHL', 'blackhawks'],
    ['NHL', 'avalanche'], ['NHL', 'blue jackets'], ['NHL', 'stars'], ['NHL', 'red wings'], ['NHL', 'oilers'], ['NHL', 'panthers'],
    ['NHL', 'kings'], ['NHL', 'wild'], ['NHL', 'canadiens'], ['NHL', 'predators'], ['NHL', 'devils'], ['NHL', 'islanders'],
    ['NHL', 'rangers'], ['NHL', 'senators'], ['NHL', 'flyers'], ['NHL', 'penguins'], ['NHL', 'sharks'], ['NHL', 'kraken'],
    ['NHL', 'blues'], ['NHL', 'lightning'], ['NHL', 'maple leafs'], ['NHL', 'mammoth'], ['NHL', 'canucks'], ['NHL', 'golden knights'],
    ['NHL', 'capitals'], ['NHL', 'jets'],
    ['MLB', 'diamondbacks'], ['MLB', 'braves'], ['MLB', 'orioles'], ['MLB', 'red sox'], ['MLB', 'cubs'], ['MLB', 'white sox'],
    ['MLB', 'reds'], ['MLB', 'guardians'], ['MLB', 'rockies'], ['MLB', 'tigers'], ['MLB', 'astros'], ['MLB', 'royals'],
    ['MLB', 'angels'], ['MLB', 'dodgers'], ['MLB', 'marlins'], ['MLB', 'brewers'], ['MLB', 'twins'], ['MLB', 'mets'],
    ['MLB', 'yankees'], ['MLB', 'phillies'], ['MLB', 'pirates'], ['MLB', 'padres'], ['MLB', 'giants'], ['MLB', 'mariners'],
    ['MLB', 'cardinals'], ['MLB', 'rays'], ['MLB', 'rangers'], ['MLB', 'blue jays'], ['MLB', 'nationals'],
  ];

  function officialName(name, sport) {
    const table = PRO_TEAMS[sportKey(sport)];
    const hit = table && table[nickKey(name)];
    if (hit) return hit;
    return pretty(name).replace(/\bSt\.$/, 'State');
  }

  function fullerName(espn, fallback) {
    const live = String(espn || '').trim();
    const known = String(fallback || '').trim();
    if (!live) return known;
    if (!known) return pretty(live);
    const a = live.toLowerCase();
    const b = known.toLowerCase();
    if (a.includes(b) || b.includes(a)) return live.length >= known.length ? pretty(live) : known;
    return pretty(live);
  }

  function matchupTitle(game) {
    const names = shownNames(game);
    return names ? `${names.away} vs ${names.home}` : pretty(game.matchup);
  }

  function shownNames(game, live) {
    const raw = halves(game.matchup);
    if (!raw) return null;
    const row = live || cacheLive(game) || heat.scores.get(game.key) || null;
    return {
      away: fullerName(row && row.awayName, officialName(raw.away, game.sport)),
      home: fullerName(row && row.homeName, officialName(raw.home, game.sport)),
    };
  }

  function clubNick(name) {
    const text = nickKey(name);
    const two = ['blue jackets', 'red wings', 'maple leafs', 'golden knights', 'trail blazers', 'red sox', 'white sox', 'blue jays'];
    const hit = two.find((nick) => text.endsWith(nick));
    if (hit) return hit;
    const parts = text.split(' ').filter(Boolean);
    return parts[parts.length - 1] || '';
  }

  function labelNamesOtherClub(game, label) {
    const names = shownNames(game);
    if (!names) return false;
    const mine = new Set([clubNick(names.away), clubNick(names.home), nickKey(names.away), nickKey(names.home)]);
    const text = String(label || '');
    for (const [, nick] of CLUB_NICKS) {
      if (!new RegExp(`\\b${nick.replace(/ /g, '\\s+')}\\b`, 'i').test(text)) continue;
      if (mine.has(nick) || [...mine].some((own) => own.includes(nick))) continue;
      return true;
    }
    return false;
  }

  function teamNick(name, sport) {
    const official = officialName(name, sport);
    const nick = clubNick(official);
    if (nick && nick !== nickKey(name)) return nick;
    return sportKey(sport) === 'NHL' ? (NHL_NICK[nickKey(name)] || '') : '';
  }

  function teamScore(name, text, sport) {
    const base = C.sideMatch(name, text);
    const nick = teamNick(name, sport);
    if (nick && new RegExp(`\\b${nick.replace(/ /g, '\\s+')}\\b`, 'i').test(String(text || ''))) return Math.max(base, 0.92);
    return base;
  }

  function polySportOf(slug, title) {
    const head = String(slug || '').toLowerCase().split('-')[0];
    if (POLY_PREFIX[head]) return POLY_PREFIX[head];
    const text = `${slug || ''} ${title || ''}`;
    if (/\b(mlb|yankees|phillies|cubs|innings?)\b/i.test(text)) return 'MLB';
    if (/\b(wnba|aces|lynx)\b/i.test(text)) return 'WNBA';
    if (/\b(mls|galaxy|courage)\b/i.test(text) || /\bcf\b/i.test(text)) return 'SOCCER';
    if (/\bnfl\b/i.test(text)) return 'NFL';
    if (/\bnhl\b/i.test(text)) return 'NHL';
    if (/\bnba\b/i.test(text)) return 'NBA';
    return '';
  }

  function labelHasClubNick(game, label) {
    const raw = halves(game.matchup);
    if (!raw) return false;
    const text = String(label || '');
    return [raw.away, raw.home].some((name) => {
      const nick = teamNick(name, game.sport) || clubNick(officialName(name, game.sport));
      return nick && nick !== nickKey(name) && new RegExp(`\\b${nick.replace(/ /g, '\\s+')}\\b`, 'i').test(text);
    });
  }

  function polyBookFits(game, label, slug) {
    const sport = sportKey(game.sport);
    const found = polySportOf(slug || '', label);
    if (found && found !== sport) return false;
    const want = SLUG_PREFIX[sport];
    const head = String(slug || '').toLowerCase().split('-')[0];
    if (want && slug && head !== want) return false;
    if (want && !slug && PRO_TEAMS[sport] && !labelHasClubNick(game, label)) return false;
    if (sport === 'NHL' && /\b(cardinals|phillies|cubs|yankees|innings?|aces|lynx|galaxy|courage|bulls)\b/i.test(String(label || ''))) return false;
    if (labelNamesOtherClub(game, label)) return false;
    const dated = String(label || '').match(/(20\d{2}-\d{2}-\d{2})/);
    const start = Number.isFinite(game.startMs) ? game.startMs : tickerStartMs(game.key);
    if (dated && Number.isFinite(start)) {
      const when = Date.parse(`${dated[1]}T12:00:00Z`);
      if (Number.isFinite(when) && Math.abs(when - start) > 48 * 3600000) return false;
    }
    return true;
  }

  function tickerStartMs(key) {
    const hit = String(key || '').match(/(\d{2})([A-Z]{3})(\d{2})/);
    if (!hit) return null;
    const months = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
    const month = months[hit[2]];
    if (month == null) return null;
    return Date.UTC(2000 + Number(hit[1]), month, Number(hit[3]), 17);
  }

  function polyEventFits(game, event) {
    const title = event && (event.title || '');
    const slug = event && (event.slug || '');
    if (!polyBookFits(game, `${slug} ${title}`, slug)) return false;
    const want = SLUG_PREFIX[sportKey(game.sport)];
    const head = String(slug || '').toLowerCase().split('-')[0];
    if (want && head !== want) return false;
    if (sportKey(game.sport) === 'SOCCER' && POLY_PREFIX[head] && POLY_PREFIX[head] !== 'SOCCER') return false;
    const start = Number.isFinite(game.startMs) ? game.startMs : tickerStartMs(game.key);
    const when = Date.parse((event && (event.startTime || event.eventDate || event.endDate)) || '');
    if (Number.isFinite(start) && Number.isFinite(when) && Math.abs(when - start) > 36 * 3600000) return false;
    const slugDay = String(slug).match(/(20\d{2}-\d{2}-\d{2})/);
    if (slugDay && Number.isFinite(start)) {
      const day = Date.parse(`${slugDay[1]}T12:00:00Z`);
      if (Number.isFinite(day) && Math.abs(day - start) > 36 * 3600000) return false;
    }
    return true;
  }

  function matchTitle(game, title) {
    const names = halves(game.matchup);
    const parts = String(title || '').replace(/:.*$/, '').split(/\s+vs\.?\s+/i);
    if (!names || parts.length !== 2) return null;
    const sport = game.sport;
    const a1 = teamScore(names.away, parts[0], sport);
    const h1 = teamScore(names.home, parts[1], sport);
    const a2 = teamScore(names.away, parts[1], sport);
    const h2 = teamScore(names.home, parts[0], sport);
    const flipped = a2 + h2 > a1 + h1;
    const pair = flipped ? [a2, h2] : [a1, h1];
    if (Math.min(...pair) < 0.66) return null;
    return { flipped, rank: pair[0] + pair[1] };
  }

  function matchKalshi(game, events) {
    let best = null;
    for (const ev of events) {
      const hit = matchTitle(game, ev.title || '');
      if (!hit) continue;
      const today = Number.isFinite(game.startMs) && String(ev.event_ticker || '').includes(kalshiStamp(game.startMs));
      const rank = hit.rank + (today ? 0.4 : 0);
      if (!best || rank > best.rank) best = { ev, flipped: hit.flipped, rank };
    }
    return best;
  }

  function kalshiStamp(ms) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: '2-digit', month: 'short', day: '2-digit' }).formatToParts(new Date(ms));
    const get = (type) => (parts.find((p) => p.type === type) || {}).value || '';
    return `${get('year')}${get('month').toUpperCase()}${get('day')}`;
  }

  function onBoardTicker(ticker) {
    const text = String(ticker || '');
    const now = Date.now();
    return [-1, 0, 1].some((delta) => text.includes(kalshiStamp(now + delta * 24 * 3600000)));
  }

  function emptyBook(meta) {
    return {
      ...meta,
      houseYes: 0,
      houseNo: 0,
      dollars: 0,
      contracts: 0,
      trades: 0,
      seen: new Set(),
      lastTs: 0,
      primed: false,
    };
  }

  function rememberTape(gameKey, row) {
    if (!heat.tape.has(gameKey)) heat.tape.set(gameKey, []);
    const tape = heat.tape.get(gameKey);
    tape.unshift(row);
    if (tape.length > 12) tape.length = 12;
  }

  function applyHouse(book, contracts, price, buyYes) {
    book.trades += 1;
    book.contracts += contracts;
    book.dollars += contracts * price;
    if (buyYes) {
      book.houseYes -= contracts * (1 - price);
      book.houseNo += contracts * price;
    } else {
      book.houseNo -= contracts * (1 - price);
      book.houseYes += contracts * price;
    }
  }

  function applyKalshiTrade(book, trade, gameKey) {
    const id = trade.trade_id;
    if (!id || book.seen.has(id)) return false;
    book.seen.add(id);
    const c = Number(trade.count_fp || 0);
    const yes = Number(trade.yes_price_dollars || 0);
    const no = Number(trade.no_price_dollars || (1 - yes));
    const side = String(trade.taker_outcome_side || trade.taker_side || '').toLowerCase();
    const ts = Date.parse(trade.created_time);
    if (Number.isFinite(ts)) book.lastTs = Math.max(book.lastTs, Math.floor(ts / 1000));
    if (side === 'yes') applyHouse(book, c, yes, true);
    else if (side === 'no') applyHouse(book, c, no, false);
    else return false;
    if (book.primed) {
      rememberTape(gameKey, {
        ts: Number.isFinite(ts) ? ts : Date.now(),
        dollars: c * (side === 'yes' ? yes : no),
        label: `${side === 'yes' ? 'YES' : 'NO'} ${book.label}`,
        source: 'Kalshi',
      });
    }
    return true;
  }

  function applyPolyTrade(book, trade, gameKey) {
    const id = `${trade.transaction_hash || ''}|${trade.timestamp}|${trade.token_id}|${trade.size}|${trade.price}|${trade.side}|${trade.outcome}`;
    if (book.seen.has(id)) return false;
    book.seen.add(id);
    const size = Number(trade.size || 0);
    const price = Number(trade.price || 0);
    const outcome = String(trade.outcome || '');
    const side = String(trade.side || '').toUpperCase();
    const buyYes = (side === 'BUY' && outcome === book.yesOutcome) || (side === 'SELL' && outcome !== book.yesOutcome);
    if (Number(trade.timestamp)) book.lastTs = Math.max(book.lastTs, Number(trade.timestamp));
    applyHouse(book, size, price, buyYes);
    if (book.primed) {
      rememberTape(gameKey, {
        ts: (Number(trade.timestamp) || Date.now() / 1000) * 1000,
        dollars: size * price,
        label: `${buyYes ? book.yesOutcome : 'NO'} ${book.label}`,
        source: 'Polymarket',
      });
    }
    return true;
  }

  async function loadKalshiTrades(book, gameKey) {
    let cursor = '';
    const incremental = book.primed;
    const minTs = incremental && book.lastTs ? Math.max(0, book.lastTs - 3) : 0;
    for (let i = 0; i < 200; i += 1) {
      const q = new URLSearchParams({ ticker: book.ticker, limit: '1000' });
      if (cursor) q.set('cursor', cursor);
      if (minTs) q.set('min_ts', String(minTs));
      const data = await getJson(`${heat.kalshiRoot || kalshiRoots()[0]}/markets/trades?${q}`, 8);
      const batch = data.trades || [];
      let fresh = 0;
      for (const trade of batch) if (applyKalshiTrade(book, trade, gameKey)) fresh += 1;
      cursor = data.cursor || '';
      if (!cursor || !batch.length) break;
      if (incremental && fresh === 0) break;
    }
    book.primed = true;
  }

  async function loadPolyTrades(book, gameKey) {
    let cursor = '';
    const incremental = book.primed;
    for (let i = 0; i < (incremental ? 3 : 80); i += 1) {
      const q = new URLSearchParams({ condition: book.conditionId, limit: '500' });
      if (cursor) q.set('cursor', cursor);
      const data = await getJson(`${POLY}/trades?${q}`);
      const batch = data.data || [];
      let fresh = 0;
      for (const trade of batch) if (applyPolyTrade(book, trade, gameKey)) fresh += 1;
      cursor = data.pagination && data.pagination.next_cursor;
      if (!cursor || !batch.length) break;
      if (incremental && fresh === 0) break;
    }
    book.primed = true;
  }

  function parseOutcomes(market) {
    try { return JSON.parse(market.outcomes || '[]'); } catch { return []; }
  }

  function parsePrices(market) {
    try { return JSON.parse(market.outcomePrices || '[]').map(Number); } catch { return []; }
  }

  function listedSpreadStrike(label) {
    const text = String(label || '');
    const paren = text.match(/\(([+-]?\d+(?:\.\d+)?)\)/);
    if (paren && Number.isFinite(Number(paren[1]))) return Math.abs(Number(paren[1]));
    const over = text.match(/wins by over\s+(\d+(?:\.\d+)?)/i);
    if (over && Number.isFinite(Number(over[1]))) return Number(over[1]);
    return null;
  }

  function classifyPoly(market, names) {
    const q = String(market.question || '');
    const group = String(market.groupItemTitle || '');
    const text = `${q} ${group}`;
    if (skipMarket(text)) return null;
    const outcomes = parseOutcomes(market);
    const prices = parsePrices(market);
    if (/spread/i.test(text)) {
      const strike = listedSpreadStrike(text);
      if (strike == null) return null;
      const team = outcomes[0] || q;
      const side = C.sideMatch(names.away, team) > C.sideMatch(names.home, team) ? 'away' : 'home';
      return { kind: 'spread', side, strike, label: q, yesOutcome: outcomes[0], last: prices[0] || 0 };
    }
    if (/o\/u|over\/under|total/i.test(text) && /o\/u|over/i.test(text)) {
      const strike = Number((text.match(/(\d+(?:\.\d+)?)/) || [])[1]);
      return { kind: 'total', side: 'over', strike, label: q, yesOutcome: outcomes[0] || 'Over', last: prices[0] || 0 };
    }
    if (/draw|tie/i.test(text)) {
      if (!gameMoneyline(text, names)) return null;
      return { kind: 'ml', side: 'tie', strike: null, label: q, yesOutcome: outcomes[0] || 'Yes', last: prices[0] || 0 };
    }
    if (/will .+ win/i.test(q) || outcomes.length === 2) {
      if (!gameMoneyline(`${q} ${group}`, names)) return null;
      const team = /will (.+) win/i.test(q) ? q.match(/will (.+) win/i)[1] : (outcomes[0] || q);
      const homeHit = C.sideMatch(names.home, team);
      const awayHit = C.sideMatch(names.away, team);
      if (Math.max(homeHit, awayHit) < 0.5 && !/vs/i.test(q)) return null;
      const side = awayHit > homeHit ? 'away' : 'home';
      const yesOutcome = /will .+ win/i.test(q) ? (outcomes[0] || 'Yes') : (awayHit > homeHit ? (outcomes.find((o) => C.sideMatch(names.away, o) >= 0.5) || outcomes[0]) : (outcomes.find((o) => C.sideMatch(names.home, o) >= 0.5) || outcomes[0]));
      const last = /will .+ win/i.test(q) ? (prices[0] || 0) : (yesOutcome === outcomes[1] ? prices[1] : prices[0]) || 0;
      return { kind: 'ml', side, strike: null, label: q, yesOutcome, last };
    }
    return null;
  }

  function parseMl(market, names) {
    const yes = String(market.yes_sub_title || market.title || '');
    const tie = /tie|draw/i.test(yes);
    const homeHit = C.sideMatch(names.home, yes);
    const awayHit = C.sideMatch(names.away, yes);
    let side = 'home';
    if (tie) side = 'tie';
    else if (awayHit > homeHit) side = 'away';
    return { kind: 'ml', side, strike: null, label: yes, last: Number(market.last_price_dollars || 0) };
  }

  function parseSpread(market, names) {
    const title = String(market.title || market.yes_sub_title || '');
    const strike = Number(market.floor_strike);
    const homeHit = C.sideMatch(names.home, title);
    const awayHit = C.sideMatch(names.away, title);
    return { kind: 'spread', side: awayHit > homeHit ? 'away' : 'home', strike, label: title, last: Number(market.last_price_dollars || 0) };
  }

  function parseTotal(market) {
    return { kind: 'total', side: 'over', strike: Number(market.floor_strike), label: market.title || market.yes_sub_title, last: Number(market.last_price_dollars || 0) };
  }

  function yesWins(book, score) {
    if (book.kind === 'ml') {
      if (book.side === 'tie') return score.home === score.away;
      if (book.side === 'home') return score.home > score.away;
      return score.away > score.home;
    }
    if (book.kind === 'spread') {
      const margin = book.side === 'home' ? score.home - score.away : score.away - score.home;
      return margin > book.strike;
    }
    return score.home + score.away > book.strike;
  }

  function settle(book, score, sport) {
    if (sport === 'NFL' && book.kind === 'ml' && book.side !== 'tie' && score.home === score.away) return 0;
    return yesWins(book, score) ? book.houseYes : book.houseNo;
  }

  function sportRange(sport) {
    if (sport === 'NCAAB') return { maxScore: 160, maxMargin: 65, maxTotal: 290 };
    if (sport === 'NBA' || sport === 'WNBA') return { maxScore: 160, maxMargin: 50, maxTotal: 290 };
    if (sport === 'NHL') return { maxScore: 12, maxMargin: 8, maxTotal: 16 };
    if (sport === 'MLB') return { maxScore: 20, maxMargin: 14, maxTotal: 28 };
    if (sport === 'SOCCER' || sport === 'MLS') return { maxScore: 8, maxMargin: 7, maxTotal: 10 };
    return { maxScore: 70, maxMargin: 55, maxTotal: 100 };
  }

  function tiesAllowed(sport) {
    return sport === 'NFL' || sport === 'SOCCER' || sport === 'MLS';
  }

  function stillPossible(score, live) {
    if (!live || live.away == null || live.home == null) return true;
    if (live.state === 'post') return score.away === live.away && score.home === live.home;
    return score.away >= live.away && score.home >= live.home;
  }

  function mainLine(books, kind) {
    const rows = books.filter((b) => b.kind === kind && Number.isFinite(b.strike));
    if (!rows.length) return null;
    const dist = (book) => {
      const price = Number(book.last);
      return Number.isFinite(price) && price > 0.02 && price < 0.98 ? Math.abs(price - 0.5) : 1;
    };
    return rows.slice().sort((a, b) => dist(a) - dist(b) || (b.dollars || 0) - (a.dollars || 0))[0];
  }

  function mainTotalBook(books) {
    const rows = books.filter((b) => b.kind === 'total' && Number.isFinite(b.strike));
    if (!rows.length) return null;
    const contested = rows.filter((b) => {
      const price = Number(b.last);
      return Number.isFinite(price) && price >= 0.15 && price <= 0.85;
    });
    const pool = contested.length ? contested : rows;
    return pool.slice().sort((a, b) => (b.dollars || 0) - (a.dollars || 0) || Math.abs((Number(a.last) || 0.5) - 0.5) - Math.abs((Number(b.last) || 0.5) - 0.5))[0];
  }

  function referenceTotalBook(books) {
    const rows = books.filter((b) => b.kind === 'total' && Number.isFinite(b.strike) && b.strike >= 20);
    if (!rows.length) return null;
    const main = rows.filter((b) => {
      const price = Number(b.last);
      return Number.isFinite(price) && price >= 0.35 && price <= 0.65;
    });
    const liquid = main.length ? main : rows;
    const peak = Math.max(...liquid.map((b) => b.dollars || 0), 0);
    const pool = liquid.filter((b) => (b.dollars || 0) >= peak * 0.25);
    return pool.slice().sort((a, b) => Math.abs((Number(a.last) || 0.5) - 0.5) - Math.abs((Number(b.last) || 0.5) - 0.5) || (b.dollars || 0) - (a.dollars || 0))[0];
  }

  function quotedYes(book) {
    const price = Number(book && book.last);
    if (!Number.isFinite(price) || price <= 0 || price >= 1) return null;
    return clamp(price, 0.02, 0.98);
  }

  function distFromLadder(points, overAt) {
    const p = {};
    for (const n of points) p[n] = 0;
    const strikes = [...overAt.keys()].sort((a, b) => a - b);
    if (!strikes.length) {
      const mid = points[Math.floor(points.length / 2)] || 0;
      p[mid] = 1;
      return p;
    }
    const cdfOver = (k) => {
      if (overAt.has(k)) return overAt.get(k);
      const lo = [...strikes].reverse().find((s) => s < k);
      const hi = strikes.find((s) => s > k);
      if (lo == null) return clamp(overAt.get(hi) + 0.08, 0.02, 0.98);
      if (hi == null) return clamp(overAt.get(lo) - 0.08, 0.02, 0.98);
      const t = (k - lo) / (hi - lo);
      return overAt.get(lo) * (1 - t) + overAt.get(hi) * t;
    };
    for (let i = 0; i < points.length; i += 1) {
      const n = points[i];
      const overLow = i === 0 ? 1 : cdfOver(n - 0.5);
      const overHigh = cdfOver(n + 0.5);
      p[n] = Math.max(0, overLow - overHigh);
    }
    const sum = points.reduce((s, n) => s + p[n], 0) || 1;
    for (const n of points) p[n] /= sum;
    return p;
  }

  function defaultTotal(sport) {
    if (sport === 'SOCCER' || sport === 'MLS') return 2.5;
    if (sport === 'NHL') return 5.5;
    if (sport === 'MLB') return 8.5;
    if (sport === 'NBA' || sport === 'WNBA') return 225.5;
    if (sport === 'NCAAB') return 145.5;
    return 44.5;
  }

  function scoreDists(game, books, hints = null) {
    const soccer = game.sport === 'SOCCER' || game.sport === 'MLS';
    const range = sportRange(game.sport);
    const totals = [];
    for (let t = 0; t <= range.maxTotal; t += 1) totals.push(t);
    const overAt = new Map();
    const overWeight = new Map();
    for (const book of books) {
      if (book.kind !== 'total' || !Number.isFinite(book.strike)) continue;
      const price = quotedYes(book);
      if (price == null) continue;
      const weight = Number(book.dollars) || 0;
      if (overAt.has(book.strike) && weight < (overWeight.get(book.strike) || 0)) continue;
      overAt.set(book.strike, price);
      overWeight.set(book.strike, weight);
    }
    if (overAt.size === 0 && hints && Number.isFinite(hints.line) && hints.line > 0) {
      const span = (soccer || game.sport === 'NHL') ? 1.5 : game.sport === 'MLB' ? 2.5 : (game.sport === 'NBA' || game.sport === 'WNBA' || game.sport === 'NCAAB') ? 12 : 8;
      overAt.set(Math.max(0.5, hints.line - span), 0.75);
      overAt.set(hints.line, 0.5);
      overAt.set(hints.line + span, 0.25);
    }
    const totalP = distFromLadder(totals, overAt);

    const margins = [];
    for (let m = -range.maxMargin; m <= range.maxMargin; m += 1) margins.push(m);
    const marginP = {};
    for (const m of margins) marginP[m] = 0;
    if (soccer) {
      const quoted = (rows) => rows.map(quotedYes).filter((price) => price != null);
      const homePrices = quoted(books.filter((b) => b.kind === 'ml' && b.side === 'home'));
      const awayPrices = quoted(books.filter((b) => b.kind === 'ml' && b.side === 'away'));
      const tiePrices = quoted(books.filter((b) => b.kind === 'ml' && b.side === 'tie'));
      const home = homePrices.reduce((n, price) => n + price, 0);
      const away = awayPrices.reduce((n, price) => n + price, 0);
      const tie = tiePrices.reduce((n, price) => n + price, 0);
      const z = home + away + tie || 1;
      marginP[0] = tie / z;
      const homeSpreads = books.filter((b) => b.kind === 'spread' && b.side === 'home').sort((a, b) => a.strike - b.strike);
      const awaySpreads = books.filter((b) => b.kind === 'spread' && b.side === 'away').sort((a, b) => a.strike - b.strike);
      let homeLeft = home / z;
      let awayLeft = away / z;
      for (let m = 1; m <= range.maxMargin; m += 1) {
        const cover = homeSpreads.find((b) => b.strike === m - 0.5);
        const coverPrice = cover ? quotedYes(cover) : null;
        const next = coverPrice == null ? homeLeft * 0.35 : coverPrice;
        const p = Math.max(0, homeLeft - next);
        marginP[m] = p;
        homeLeft = Math.max(0, homeLeft - p);
      }
      for (let m = 1; m <= range.maxMargin; m += 1) {
        const cover = awaySpreads.find((b) => b.strike === m - 0.5);
        const coverPrice = cover ? quotedYes(cover) : null;
        const next = coverPrice == null ? awayLeft * 0.35 : coverPrice;
        const p = Math.max(0, awayLeft - next);
        marginP[-m] = p;
        awayLeft = Math.max(0, awayLeft - p);
      }
    } else {
      const homeMl = books.filter((b) => b.kind === 'ml' && b.side === 'home').map(quotedYes).filter((price) => price != null);
      const awayMl = books.filter((b) => b.kind === 'ml' && b.side === 'away').map(quotedYes).filter((price) => price != null);
      const pHome = homeMl.length ? homeMl.reduce((a, b) => a + b, 0) / homeMl.length : 0.5;
      const pAway = awayMl.length ? awayMl.reduce((a, b) => a + b, 0) / awayMl.length : 1 - pHome;
      const z = pHome + pAway || 1;
      const homeSpreads = books.filter((b) => b.kind === 'spread' && b.side === 'home');
      const awaySpreads = books.filter((b) => b.kind === 'spread' && b.side === 'away');
      const sideMarginDist = (rows, totalProb, maxMargin, lineHint) => {
        const anchors = new Map();
        const weights = new Map();
        for (const book of rows) {
          if (!Number.isFinite(book.strike) || book.strike < 0.5 || book.strike >= maxMargin) continue;
          const price = quotedYes(book);
          if (price == null) continue;
          const weight = Number(book.dollars) || 0;
          if (anchors.has(book.strike) && weight < (weights.get(book.strike) || 0)) continue;
          anchors.set(book.strike, price);
          weights.set(book.strike, weight);
        }
        if (anchors.size === 0 && Number.isFinite(lineHint) && lineHint > 0.5 && lineHint < maxMargin && totalProb > 0) {
          anchors.set(lineHint, Math.min(totalProb * 0.85, 0.5));
        }
        const points = [{ strike: 0.5, prob: totalProb }];
        let prev = totalProb;
        for (const strike of [...anchors.keys()].sort((a, b) => a - b)) {
          const prob = Math.min(prev, anchors.get(strike));
          points.push({ strike, prob });
          prev = prob;
        }
        const survive = (k) => {
          if (k >= maxMargin + 0.5) return 0;
          if (k <= 0.5) return totalProb;
          const exact = points.find((pt) => Math.abs(pt.strike - k) < 0.001);
          if (exact) return exact.prob;
          let lo = points[0];
          let hi = null;
          for (const pt of points) {
            if (pt.strike < k) lo = pt;
            else if (pt.strike > k) { hi = pt; break; }
          }
          if (!hi) return lo.prob * Math.pow(0.55, k - lo.strike);
          const t = (k - lo.strike) / (hi.strike - lo.strike);
          return lo.prob * (1 - t) + hi.prob * t;
        };
        const out = {};
        for (let m = 1; m <= maxMargin; m += 1) {
          out[m] = Math.max(0, survive(m - 0.5) - survive(m + 0.5));
        }
        return out;
      };
      let homeLeft = pHome / z;
      let awayLeft = pAway / z;
      if (tiesAllowed(game.sport)) {
        marginP[0] = 0.01;
        homeLeft -= 0.005;
        awayLeft -= 0.005;
      } else {
        marginP[0] = 0;
      }
      const favLineHome = (hints && hints.fav && hints.fav.side === 'home' && Number.isFinite(hints.fav.line)) ? hints.fav.line : null;
      const favLineAway = (hints && hints.fav && hints.fav.side === 'away' && Number.isFinite(hints.fav.line)) ? hints.fav.line : null;
      const homeDist = sideMarginDist(homeSpreads, Math.max(0, homeLeft), range.maxMargin, favLineHome);
      const awayDist = sideMarginDist(awaySpreads, Math.max(0, awayLeft), range.maxMargin, favLineAway);
      for (let m = 1; m <= range.maxMargin; m += 1) {
        marginP[m] = homeDist[m] || 0;
        marginP[-m] = awayDist[m] || 0;
      }
    }
    const mSum = margins.reduce((n, m) => n + (marginP[m] || 0), 0) || 1;
    const marginArr = new Float64Array(2 * range.maxMargin + 1);
    for (const m of margins) marginArr[m + range.maxMargin] = (marginP[m] || 0) / mSum;
    const totalArr = new Float64Array(range.maxTotal + 1);
    for (let t = 0; t <= range.maxTotal; t += 1) totalArr[t] = totalP[t] || 0;
    return { range, marginArr, totalArr };
  }

  function plTables(books, sport, range) {
    const maxMargin = range.maxMargin;
    const marginTbl = new Float64Array(2 * maxMargin + 1);
    const totalTbl = new Float64Array(range.maxTotal + 1);
    const isNfl = sport === 'NFL';
    for (const b of books) {
      const hy = b.houseYes;
      const hn = b.houseNo;
      if (b.kind === 'total') {
        const strike = b.strike;
        for (let t = 0; t <= range.maxTotal; t += 1) {
          totalTbl[t] += t > strike ? hy : hn;
        }
      } else if (b.kind === 'ml') {
        const side = b.side;
        for (let m = -maxMargin; m <= maxMargin; m += 1) {
          if (isNfl && side !== 'tie' && m === 0) continue;
          const win = side === 'tie' ? m === 0 : (side === 'home' ? m > 0 : m < 0);
          marginTbl[m + maxMargin] += win ? hy : hn;
        }
      } else if (b.kind === 'spread') {
        const homeSide = b.side === 'home';
        const strike = b.strike;
        for (let m = -maxMargin; m <= maxMargin; m += 1) {
          const margin = homeSide ? m : -m;
          marginTbl[m + maxMargin] += margin > strike ? hy : hn;
        }
      }
    }
    return { marginTbl, totalTbl };
  }

  function scoreMatrix(game, books, live, hints = null) {
    const { range, marginArr, totalArr } = scoreDists(game, books, hints);
    const { marginTbl, totalTbl } = plTables(books, game.sport, range);
    const maxMargin = range.maxMargin;
    const maxTotal = range.maxTotal;
    const maxScore = range.maxScore;
    const allowTie = tiesAllowed(game.sport);
    const hasLive = !!(live && live.away != null && live.home != null);
    const isPost = !!(live && live.state === 'post');
    const liveAway = hasLive ? live.away : 0;
    const liveHome = hasLive ? live.home : 0;
    const finalTie = !!(isPost && Number(live.away) === Number(live.home));

    const board = [];
    const liveOnly = [];
    let boardZ = 0;
    let liveZ = 0;
    let liveCount = 0;
    let maxScoreAbsPl = 0;

    for (let away = 0; away <= maxScore; away += 1) {
      const homeMin = Math.max(0, away - maxMargin);
      const homeMax = Math.min(maxScore, away + maxMargin, maxTotal - away);
      if (homeMin > homeMax) continue;
      for (let home = homeMin; home <= homeMax; home += 1) {
        const marginHome = home - away;
        const isTie = marginHome === 0;
        const inBoard = allowTie || !isTie;
        const possible = !hasLive || (isPost ? (away === liveAway && home === liveHome) : (away >= liveAway && home >= liveHome));
        const inLive = possible && (allowTie || !isTie || finalTie);
        if (!inBoard && !inLive) continue;
        const total = away + home;
        const mIdx = marginHome + maxMargin;
        const rawP = marginArr[mIdx] * totalArr[total];
        const pl = marginTbl[mIdx] + totalTbl[total];
        if (inBoard) {
          boardZ += rawP;
          const absPl = pl < 0 ? -pl : pl;
          if (absPl > maxScoreAbsPl) maxScoreAbsPl = absPl;
        }
        if (inLive) {
          liveZ += rawP;
          liveCount += 1;
        }
        const entry = { away, home, total, marginHome, pl, pre: rawP, p: inLive ? rawP : 0, open: inLive };
        if (inBoard) board.push(entry);
        else liveOnly.push(entry);
      }
    }

    const boardCount = board.length;
    const invBoardZ = boardZ > 0 ? 1 / boardZ : 0;
    const invBoardCount = boardCount ? 1 / boardCount : 0;
    const invLiveZ = liveZ > 0 ? 1 / liveZ : 0;
    const invLiveCount = liveCount ? 1 / liveCount : 0;

    for (let i = 0; i < boardCount; i += 1) {
      const s = board[i];
      s.pre = boardZ > 0 ? s.pre * invBoardZ : invBoardCount;
      if (s.open) {
        s.p = isPost ? invLiveCount : (liveZ > 0 ? s.p * invLiveZ : invLiveCount);
      }
    }
    for (let i = 0; i < liveOnly.length; i += 1) {
      const s = liveOnly[i];
      s.pre = 0;
      s.p = isPost ? invLiveCount : (liveZ > 0 ? s.p * invLiveZ : invLiveCount);
    }

    return { board, liveOnly, range, marginTbl, totalTbl, maxScoreAbsPl, liveCount };
  }

  function chanceModel(game, books, names, live, constrain = true, hints = null) {
    const { range, marginArr, totalArr } = scoreDists(game, books, hints);
    const maxMargin = range.maxMargin;
    const maxTotal = range.maxTotal;
    const maxScore = range.maxScore;
    const allowTie = tiesAllowed(game.sport);
    const isPost = !!(constrain && live && live.state === 'post');
    const finalTie = !!(live && live.state === 'post' && Number(live.away) === Number(live.home));
    const hasLive = !!(constrain && live && live.away != null && live.home != null);
    const liveAway = hasLive ? live.away : 0;
    const liveHome = hasLive ? live.home : 0;
    const scores = [];
    let z = 0;
    for (let away = 0; away <= maxScore; away += 1) {
      const homeMin = Math.max(0, away - maxMargin);
      const homeMax = Math.min(maxScore, away + maxMargin, maxTotal - away);
      if (homeMin > homeMax) continue;
      for (let home = homeMin; home <= homeMax; home += 1) {
        const marginHome = home - away;
        if (!allowTie && marginHome === 0 && !finalTie) continue;
        if (hasLive && (isPost ? (away !== liveAway || home !== liveHome) : (away < liveAway || home < liveHome))) continue;
        const total = away + home;
        const p = marginArr[marginHome + maxMargin] * totalArr[total];
        z += p;
        scores.push({ away, home, total, marginHome, p });
      }
    }
    if (isPost && scores.length) {
      const u = 1 / scores.length;
      for (let i = 0; i < scores.length; i += 1) scores[i].p = u;
      return scores;
    }
    if (!z && scores.length) {
      const u = 1 / scores.length;
      for (let i = 0; i < scores.length; i += 1) scores[i].p = u;
      return scores;
    }
    const inv = 1 / (z || 1);
    for (let i = 0; i < scores.length; i += 1) scores[i].p *= inv;
    return scores;
  }

  function favoriteOf(books, names) {
    const home = books.filter((b) => b.kind === 'ml' && b.side === 'home').map(quotedYes).filter((price) => price != null);
    const away = books.filter((b) => b.kind === 'ml' && b.side === 'away').map(quotedYes).filter((price) => price != null);
    const hp = home.length ? home.reduce((n, price) => n + price, 0) / home.length : 0;
    const ap = away.length ? away.reduce((n, price) => n + price, 0) / away.length : 0;
    return hp >= ap ? { side: 'home', name: names.home, dog: names.away } : { side: 'away', name: names.away, dog: names.home };
  }

  function spreadFavorite(game, names) {
    const label = spreadLabel(game);
    const hit = String(label || '').match(/^(.*?)\s*([+-]\d+(?:\.\d+)?)\s*$/);
    if (!hit) return null;
    const team = hit[1].trim();
    const line = Number(hit[2]);
    if (!team || !Number.isFinite(line) || line === 0) return null;
    const homeHit = C.sideMatch(names.home, team);
    const awayHit = C.sideMatch(names.away, team);
    if (Math.max(homeHit, awayHit) < 0.5) return null;
    const named = awayHit > homeHit ? 'away' : 'home';
    const side = line < 0 ? named : (named === 'home' ? 'away' : 'home');
    return {
      side,
      name: side === 'home' ? names.home : names.away,
      dog: side === 'home' ? names.away : names.home,
      line: Math.abs(line),
    };
  }

  function bucketLabel(map, score) {
    if (!map || !score) return '—';
    const row = (map.rows || []).find((item) => item.test ? item.test(score) : item.band && bandHas(item.band, score.marginHome));
    const col = (map.cols || []).find((item) => item.test ? item.test(score) : item.band && bandHas(item.band, score.total));
    if (!row || !col) return '—';
    return `${row.label}, ${col.label}`;
  }

  function squarePick(squares) {
    const spots = [];
    squares.forEach((line, i) => line.forEach((square, j) => {
      if (!square || !Number.isFinite(square.pl) || !square.score) return;
      spots.push({ i, j, square });
    }));
    if (!spots.length) return { best: null, worst: null, bestAt: null, worstAt: null };
    let best = spots[0];
    let worst = spots[0];
    for (const spot of spots) {
      if (spot.square.pl > best.square.pl || (spot.square.pl === best.square.pl && spot.square.p > best.square.p)) best = spot;
      if (spot.square.pl < worst.square.pl || (spot.square.pl === worst.square.pl && spot.square.p > worst.square.p)) worst = spot;
    }
    const pack = (spot) => ({ ...spot.square.score, pl: spot.square.pl, p: spot.square.p });
    return { best: pack(best), worst: pack(worst), bestAt: best, worstAt: worst };
  }

  function markSquare(cells, pick) {
    if (!pick.bestAt || !pick.worstAt) return;
    const same = pick.bestAt.i === pick.worstAt.i && pick.bestAt.j === pick.worstAt.j;
    const bestCell = cells[pick.bestAt.i] && cells[pick.bestAt.i][pick.bestAt.j];
    const worstCell = cells[pick.worstAt.i] && cells[pick.worstAt.i][pick.worstAt.j];
    if (bestCell && bestCell.open) bestCell.badge = same ? "BOOK'S BEST · BOOK'S WORST" : "BOOK'S BEST";
    if (!same && worstCell && worstCell.open) worstCell.badge = "BOOK'S WORST";
  }

  function axisScore(marginHome, total) {
    let points = Math.max(total, Math.abs(marginHome));
    if ((points + marginHome) % 2 !== 0) points += 1;
    const home = (points + marginHome) / 2;
    const away = (points - marginHome) / 2;
    return { away, home, total: points, marginHome };
  }

  function marginPl(books, marginHome, sport) {
    const score = axisScore(marginHome, Math.max(Math.abs(marginHome), 40));
    return books.filter((b) => b.kind === 'ml' || b.kind === 'spread').reduce((n, b) => n + settle(b, score, sport), 0);
  }

  function totalPl(books, total, sport) {
    const score = { away: Math.floor(total / 2), home: Math.ceil(total / 2), total, marginHome: 0 };
    return books.filter((b) => b.kind === 'total').reduce((n, b) => n + settle(b, score, sport), 0);
  }

  function bandAverage(rows) {
    if (!rows.length) return { lo: null, hi: null, chance: 0, result: 0 };
    const chance = rows.reduce((n, row) => n + row.chance, 0);
    const result = chance > 0 ? rows.reduce((n, row) => n + row.result * row.chance, 0) / chance : rows.reduce((n, row) => n + row.result, 0) / rows.length;
    return { lo: rows[0].lo ?? null, hi: rows[rows.length - 1].hi ?? null, chance, result };
  }

  function bandWorst(rows) {
    return { ...bandAverage(rows), result: rows.length ? Math.min(...rows.map((row) => row.result)) : 0 };
  }

  function splitBands(bands, cuts, openLo, openHi) {
    let next = bands;
    for (const cut of [...new Set(cuts)].sort((a, b) => a - b)) {
      if (!Number.isFinite(cut) || next.some((band) => band.hi != null && Math.abs(band.hi - cut) < 0.001)) continue;
      const idx = next.findIndex((band) => (band.lo == null || cut > band.lo + 0.001) && (band.hi == null || cut < band.hi - 0.001));
      if (idx < 0) continue;
      const band = next[idx];
      const lo = band.lo ?? openLo;
      const hi = band.hi ?? openHi;
      if (!(hi > lo) || cut <= lo || cut >= hi) continue;
      const share = Math.max(0, Math.min(1, (cut - lo) / (hi - lo)));
      next = [...next.slice(0, idx), { ...band, hi: cut, chance: band.chance * share }, { ...band, lo: cut, chance: band.chance * (1 - share) }, ...next.slice(idx + 1)];
    }
    return next;
  }

  function nearestCut(bands, cut) {
    let hit = null;
    let best = Infinity;
    for (let i = 0; i < bands.length - 1; i += 1) {
      if (bands[i].hi == null) continue;
      const dist = Math.abs(bands[i].hi - cut);
      if (dist < best) { best = dist; hit = i; }
    }
    return hit;
  }

  function compressBands(bands, limit, cuts) {
    if (bands.length <= 1) return bands;
    const keep = new Set();
    for (const cut of cuts) if (Number.isInteger(cut) && cut >= 0 && cut < bands.length - 1) keep.add(cut);
    const swings = bands.slice(0, -1).map((band, index) => ({ index, swing: Math.abs((bands[index + 1]?.result ?? 0) - (band.result ?? 0)) }))
      .filter((row) => row.swing > 0.01 && !keep.has(row.index))
      .sort((a, b) => b.swing - a.swing || a.index - b.index);
    for (const row of swings) {
      if (keep.size >= limit) break;
      keep.add(row.index);
    }
    const groups = [];
    let buf = [];
    bands.forEach((band, index) => {
      buf.push(band);
      if (index === bands.length - 1 || keep.has(index)) { groups.push(buf); buf = []; }
    });
    return groups.filter((group) => group.length).map(bandWorst);
  }

  function nflMatrix(rows, cols, spreadAt, totalAt) {
    const marginCuts = spreadAt != null && spreadAt < 0 ? [-14.5, -10.5, -6.5, -2.5, -1.5, -0.5, 0.5] : [-0.5, 0.5, 1.5, 2.5, 6.5, 10.5, 14.5];
    const splitRows = splitBands(rows, marginCuts, -100.5, 100.5);
    const splitCols = totalAt == null ? cols : splitBands(cols, [Math.ceil(totalAt) - 0.5, Math.ceil(totalAt) + 0.5, Math.ceil(totalAt) + 1.5, Math.ceil(totalAt) + 2.5], -0.5, 100.5);
    const rowCuts = marginCuts.map((cut) => nearestCut(splitRows, cut)).filter((cut) => cut != null);
    const colCuts = [];
    if (totalAt != null) {
      const base = Math.ceil(totalAt) - 0.5;
      for (const cut of [base, base + 1, base + 2, base + 3]) {
        const hit = nearestCut(cols, cut);
        if (hit != null) colCuts.push(hit);
      }
    }
    return { rows: compressBands(splitRows, 7, rowCuts), cols: compressBands(splitCols, 4, colCuts) };
  }

  function splitAtLine(rows, spreadAt) {
    if (spreadAt == null || rows.length < 2) return [bandAverage(rows)];
    let idx = 1;
    for (let i = 1; i < rows.length; i += 1) {
      const here = rows[i].lo;
      const best = rows[idx].lo;
      if (here != null && (best == null || Math.abs(here - spreadAt) < Math.abs(best - spreadAt))) idx = i;
    }
    return [bandAverage(rows.slice(0, idx)), bandAverage(rows.slice(idx))];
  }

  function nflOverview(matrix, spreadAt, totalAt) {
    const rows = spreadAt == null ? matrix.rows : splitBands(matrix.rows, [spreadAt], -100.5, 100.5);
    const tie = rows.filter((row) => row.lo != null && Math.abs(row.lo + 0.5) < 0.001 && row.hi != null && Math.abs(row.hi - 0.5) < 0.001);
    const hasTie = tie.length > 0;
    const favEdge = hasTie ? -0.5 : 0;
    const dogEdge = hasTie ? 0.5 : 0;
    const negative = rows.filter((row) => row.hi != null && row.hi <= favEdge);
    const positive = rows.filter((row) => row.lo != null && row.lo >= dogEdge);
    const homeFav = spreadAt == null ? positive.reduce((n, row) => n + row.chance, 0) >= negative.reduce((n, row) => n + row.chance, 0) : spreadAt > 0;
    const favRows = homeFav ? [...negative, ...tie] : negative;
    const dogRows = homeFav ? positive : [...tie, ...positive];
    const favGroups = homeFav ? [bandAverage(favRows)] : splitAtLine(favRows, spreadAt);
    const dogGroups = homeFav ? splitAtLine(dogRows, spreadAt) : [bandAverage(dogRows)];
    const groupedRows = favRows.length && dogRows.length ? (homeFav ? [...favGroups, ...dogGroups] : [...dogGroups, ...favGroups.reverse()]) : [bandAverage(rows)];
    let cols = totalAt == null ? matrix.cols : splitBands(matrix.cols, [Math.ceil(totalAt) - 3.5, Math.ceil(totalAt) + 2.5], -0.5, 100.5);
    let groupedCols = cols;
    if (totalAt != null && cols.length > 2) {
      const his = cols.slice(0, -1).map((col) => col.hi);
      const nearest = (target, from, to) => {
        let idx = -1;
        let best = Infinity;
        for (let i = from; i <= to; i += 1) {
          if (his[i] == null) continue;
          const dist = Math.abs(his[i] - target);
          if (dist < best) { idx = i; best = dist; }
        }
        return idx;
      };
      const low = Math.ceil(totalAt) - 3.5;
      const high = Math.ceil(totalAt) + 2.5;
      const lowIdx = nearest(low, 0, cols.length - 2);
      const highIdx = lowIdx >= 0 ? nearest(high, lowIdx + 1, cols.length - 2) : -1;
      groupedCols = lowIdx >= 0 && highIdx > lowIdx ? [bandAverage(cols.slice(0, lowIdx + 1)), bandAverage(cols.slice(lowIdx + 1, highIdx + 1)), bandAverage(cols.slice(highIdx + 1))] : cols;
    }
    return { rows: groupedRows.slice().reverse(), cols: groupedCols };
  }

  function bandHas(band, value) {
    return (band.lo == null || value > band.lo) && (band.hi == null || value <= band.hi);
  }

  function marginLabel(band, names) {
    if (band.lo != null && Math.abs(band.lo + 0.5) < 0.001 && band.hi != null && Math.abs(band.hi - 0.5) < 0.001) return 'Tie';
    if (band.lo != null && Math.abs(band.lo + 0.5) < 0.001 && band.hi == null) return `${pretty(names.home)} win or tie`;
    if (band.hi != null && band.hi > 0 && band.hi <= 0.5 && (band.lo == null || band.lo < -0.001)) return `${pretty(names.away)} win or tie`;
    if (band.hi != null && band.hi <= 0) {
      const least = Math.floor(-band.hi) + 1;
      const most = band.lo == null ? null : Math.ceil(-band.lo) - 1;
      if (least === 1 && most == null) return `${pretty(names.away)} win`;
      return most == null || most === least ? `${pretty(names.away)} win by ${least}${most == null ? ' or more' : ''}` : `${pretty(names.away)} win by ${least}-${most}`;
    }
    if (band.lo != null && band.lo >= 0) {
      const least = Math.floor(band.lo) + 1;
      const most = band.hi == null ? null : Math.ceil(band.hi) - 1;
      if (least === 1 && most == null) return `${pretty(names.home)} win`;
      return most == null || most === least ? `${pretty(names.home)} win by ${least}${most == null ? ' or more' : ''}` : `${pretty(names.home)} win by ${least}-${most}`;
    }
    return 'Any winner';
  }

  function totalLabel(band) {
    if (band.lo == null && band.hi == null) return 'Any total';
    if (band.lo == null) return `${Math.ceil(band.hi ?? 0) - 1} or fewer`;
    const lo = Math.floor(band.lo) + 1;
    const hi = band.hi == null ? null : Math.ceil(band.hi) - 1;
    if (hi == null) return `${lo} or more`;
    return lo === hi ? `${lo}` : `${lo}–${hi}`;
  }

  function nflHeat(game, books, names, fav, line, live) {
    const spreadAt = fav.side === 'home' ? fav.line : -fav.line;
    const hints = { fav, line };
    const { board, liveOnly, range, marginTbl, totalTbl, maxScoreAbsPl, liveCount } = scoreMatrix(game, books, live, hints);
    const maxMargin = range.maxMargin;
    const maxTotal = range.maxTotal;
    const liveLocked = !!(live && (live.state === 'in' || live.state === 'post') && liveCount > 0);
    let useLive = liveLocked;
    if (!useLive) {
      for (let i = 0; i < board.length; i += 1) if (board[i].open && board[i].p > 0) { useLive = true; break; }
      if (!useLive) for (let i = 0; i < liveOnly.length; i += 1) if (liveOnly[i].p > 0) { useLive = true; break; }
    }
    const marginChance = new Float64Array(2 * maxMargin + 1);
    const totalChance = new Float64Array(maxTotal + 1);
    let weight = 0;
    let pos = 0;
    const addSource = (s) => {
      const p = useLive ? s.p : s.pre;
      marginChance[s.marginHome + maxMargin] += p;
      totalChance[s.total] += p;
      weight += s.pl * p;
      if (s.pl > 0) pos += p;
    };
    for (let i = 0; i < board.length; i += 1) {
      const s = board[i];
      if (!useLive || s.open) addSource(s);
    }
    if (useLive) {
      for (let i = 0; i < liveOnly.length; i += 1) addSource(liveOnly[i]);
    }
    const rows = [];
    for (let margin = -maxMargin; margin <= maxMargin; margin += 1) {
      rows.push({
        lo: margin === -maxMargin ? null : margin - 0.5,
        hi: margin === maxMargin ? null : margin + 0.5,
        chance: marginChance[margin + maxMargin],
        result: marginTbl[margin + maxMargin],
      });
    }
    const cols = [];
    for (let total = 0; total <= maxTotal; total += 1) {
      cols.push({
        lo: total === 0 ? null : total - 0.5,
        hi: total === maxTotal ? null : total + 0.5,
        chance: totalChance[total],
        result: totalTbl[total],
      });
    }
    const overview = nflOverview(nflMatrix(rows, cols, spreadAt, line), spreadAt, line);
    const settled = !!(live && live.state === 'post');
    const nRows = overview.rows.length;
    const nCols = overview.cols.length;
    const srcCount = Array.from({ length: nRows }, () => new Int32Array(nCols));
    const rankFirst = Array.from({ length: nRows }, () => new Array(nCols).fill(null));
    const findRow = (m) => {
      for (let i = 0; i < nRows; i += 1) if (bandHas(overview.rows[i], m)) return i;
      return -1;
    };
    const findCol = (t) => {
      for (let j = 0; j < nCols; j += 1) if (bandHas(overview.cols[j], t)) return j;
      return -1;
    };
    const tally = (s, inSrc, inRank) => {
      const ri = findRow(s.marginHome);
      if (ri < 0) return;
      const cj = findCol(s.total);
      if (cj < 0) return;
      if (inSrc) srcCount[ri][cj] += 1;
      if (inRank && !rankFirst[ri][cj]) rankFirst[ri][cj] = s;
    };
    for (let i = 0; i < board.length; i += 1) {
      const s = board[i];
      const inSrc = !useLive || s.open;
      const inRank = settled || inSrc;
      if (inSrc || inRank) tally(s, inSrc, inRank);
    }
    if (useLive) {
      for (let i = 0; i < liveOnly.length; i += 1) tally(liveOnly[i], true, !settled);
    }
    const cells = overview.rows.map((row, i) => overview.cols.map((col, j) => {
      const n = srcCount[i][j];
      if (!n) return { pl: null, p: 0, n: 0, open: false, badge: '' };
      return { pl: row.result + col.result, p: row.chance * col.chance, n, open: true, badge: '' };
    }));
    const rankSquares = overview.rows.map((row, i) => overview.cols.map((col, j) => {
      const first = rankFirst[i][j];
      const chance = settled ? (first ? 1 : 0) : row.chance * col.chance;
      return { pl: first ? row.result + col.result : null, p: chance, score: first };
    }));
    const picked = squarePick(rankSquares);
    const best = picked.best;
    const worst = picked.worst;
    markSquare(cells, picked);
    const peak = Math.max(...cells.flat().map((cell) => Math.abs(cell.pl || 0)), 0);
    const squarePeak = Math.max(peak, ...rankSquares.flat().map((c) => Math.abs(c.pl || 0)));
    return {
      names, fav, line, rows: overview.rows.map((row) => ({ label: marginLabel(row, names), band: row })),
      cols: overview.cols.map((col) => ({ label: totalLabel(col), band: col })),
      cells,
      scores: board,
      maxScoreAbsPl,
      best, worst,
      bestBand: best ? [best] : [],
      worstBand: worst ? [worst] : [],
      weighted: weight, pos,
      rowChance: overview.rows.map((row) => row.chance),
      colChance: overview.cols.map((col) => col.chance),
      peak,
      squarePeak,
      spreadText: fav.line ? `${pretty(fav.name)} −${fav.line}` : '',
      marketText: fav.line ? `${pretty(fav.name)} −${fav.line}` : marketText(game, books, names),
      lineSig: lineSignature(game),
      dollars: books.reduce((n, b) => n + b.dollars, 0),
      trades: books.reduce((n, b) => n + b.trades, 0),
      venues: [...new Set(books.map((b) => b.source))],
      live,
    };
  }

  function referenceSpreadBooks(game, books, live) {
    if (!live || (live.state !== 'in' && live.state !== 'post')) return books;
    const row = cacheRow(game);
    if (row && Array.isArray(row.pregameBooks) && row.pregameBooks.length) {
      if (!row._preBooks) row._preBooks = hydrateBooks(game, row.pregameBooks);
      return row._preBooks;
    }
    return books;
  }

  function lineSignature(game) {
    const spread = spreadLabel(game);
    const total = game && !game.liveLine && Number.isFinite(game.mainTotal)
      ? game.mainTotal
      : (game && Number.isFinite(game.espnTotal) ? game.espnTotal : '');
    return `${spread}|${total}`;
  }

  function buildMap(game, books, live) {
    const names = shownNames(game, live) || halves(game.matchup);
    const soccer = game.sport === 'SOCCER' || game.sport === 'MLS';
    const spreadFav = soccer ? null : spreadFavorite(game, names);
    const spreadRefBooks = soccer ? books : referenceSpreadBooks(game, books, live);
    const mlRefBooks = spreadRefBooks.some((b) => b.kind === 'ml' && quotedYes(b) != null) ? spreadRefBooks : books;
    let fav = spreadFav || favoriteOf(mlRefBooks, names);
    const listedMain = game.sport === 'NFL' && !game.liveLine && Number.isFinite(game.mainTotal)
      ? books.find((b) => b.kind === 'total' && Math.abs(b.strike - game.mainTotal) < 0.01)
      : null;
    const totalBook = game.sport === 'NFL' || game.sport === 'NCAAF' ? (listedMain || referenceTotalBook(books)) : mainTotalBook(books);
    const spreadBook = mainLine(spreadRefBooks, 'spread') || (spreadRefBooks !== books ? mainLine(books, 'spread') : null);
    if (!fav.line && spreadBook && Number.isFinite(spreadBook.strike) && Math.abs(spreadBook.strike) > 0) {
      const last = Number(spreadBook.last);
      const contested = Number.isFinite(last) && last > 0.02 && last < 0.98;
      if (contested && (spreadBook.side === 'home' || spreadBook.side === 'away')) {
        fav = {
          side: spreadBook.side,
          name: spreadBook.side === 'home' ? names.home : names.away,
          dog: spreadBook.side === 'home' ? names.away : names.home,
          line: Math.abs(spreadBook.strike),
        };
      } else if (spreadBook.side === fav.side) {
        fav = { ...fav, line: Math.abs(spreadBook.strike) };
      } else {
        const sameSide = mainLine(spreadRefBooks.filter((b) => b.side === fav.side), 'spread');
        if (sameSide && Number.isFinite(sameSide.strike) && Math.abs(sameSide.strike) > 0) {
          fav = { ...fav, line: Math.abs(sameSide.strike) };
        }
      }
    }
    const line = totalBook
      ? totalBook.strike
      : (Number.isFinite(game.mainTotal) && !game.liveLine
        ? game.mainTotal
        : (Number.isFinite(game.espnTotal) ? game.espnTotal : defaultTotal(game.sport)));
    if (game.sport === 'NFL' && fav.line) return nflHeat(game, books, names, fav, line, live);
    const hints = { fav, line };
    const { board, liveOnly, maxScoreAbsPl, liveCount } = scoreMatrix(game, books, live, hints);
    const rows = soccer
      ? [
        { id: 'home', label: `${pretty(names.home)} win`, test: (s) => s.home > s.away },
        { id: 'tie', label: 'Draw', test: (s) => s.home === s.away },
        { id: 'away', label: `${pretty(names.away)} win`, test: (s) => s.away > s.home },
      ]
      : (() => {
        const points = fav && Number.isFinite(fav.line) && fav.line > 0 ? fav.line : 1.5;
        const cut = Math.max(1, Math.floor(points));
        const margin = (s) => (fav.side === 'home' ? s.marginHome : -s.marginHome);
        const close = cut === 1 ? `${pretty(fav.name)} win by 1` : `${pretty(fav.name)} win by 1-${cut}`;
        const rows = [
          { id: 'favCover', label: `${pretty(fav.name)} win by ${cut + 1} or more`, test: (s) => margin(s) >= cut + 1 },
          { id: 'favClose', label: close, test: (s) => margin(s) >= 1 && margin(s) <= cut },
        ];
        if (tiesAllowed(game.sport) || (live && live.state === 'post' && Number(live.away) === Number(live.home))) {
          rows.push({ id: 'tie', label: 'Tie', test: (s) => s.home === s.away });
        }
        rows.push({ id: 'dog', label: `${pretty(fav.dog)} win`, test: (s) => margin(s) < 0 });
        return rows;
      })();
    const midTotal = Math.max(0, Math.floor(line));
    const lowCut = soccer || game.sport === 'NHL' ? midTotal - 1 : Math.floor(line - 3);
    const cols = soccer || game.sport === 'NHL'
      ? [
        { id: 'low', label: lowCut < 0 ? 'Under' : `${lowCut} or fewer`, test: (s) => s.total < midTotal },
        { id: 'mid', label: `${midTotal}`, test: (s) => s.total === midTotal },
        { id: 'high', label: `${midTotal + 1} or more`, test: (s) => s.total > midTotal },
      ]
      : [
        { id: 'low', label: `${lowCut} or fewer`, test: (s) => s.total <= lowCut },
        { id: 'mid', label: `${lowCut + 1}–${Math.floor(line)}`, test: (s) => s.total > lowCut && s.total <= line },
        { id: 'high', label: `${Math.ceil(line) === line ? line + 1 : Math.ceil(line)} or more`, test: (s) => s.total > line },
      ];
    const settled = !!(live && live.state === 'post');
    const useLiveRank = !settled && liveCount > 0;
    const nRows = rows.length;
    const nCols = cols.length;
    const rowChance = new Array(nRows).fill(0);
    const colChance = new Array(nCols).fill(0);
    const acc = Array.from({ length: nRows }, () => Array.from({ length: nCols }, () => ({
      lSumPlP: 0, lSumP: 0, lSumPl: 0, lN: 0, firstL: null,
      bSumPlP: 0, bSumP: 0, bSumPl: 0, bN: 0, firstB: null,
    })));
    const findIdx = (list, s) => {
      for (let i = 0; i < list.length; i += 1) if (list[i].test(s)) return i;
      return -1;
    };
    let weight = 0;
    let pos = 0;
    const visit = (s, inBoard) => {
      const ri = findIdx(rows, s);
      const cj = findIdx(cols, s);
      if (s.open) {
        weight += s.pl * s.p;
        if (s.pl > 0) pos += s.p;
        if (ri >= 0) rowChance[ri] += s.p;
        if (cj >= 0) colChance[cj] += s.p;
      }
      if (ri < 0 || cj < 0) return;
      const cell = acc[ri][cj];
      if (inBoard) {
        cell.bN += 1;
        cell.bSumP += s.pre;
        cell.bSumPlP += s.pl * s.pre;
        cell.bSumPl += s.pl;
        if (!cell.firstB) cell.firstB = s;
      }
      if (s.open) {
        cell.lN += 1;
        cell.lSumP += s.p;
        cell.lSumPlP += s.pl * s.p;
        cell.lSumPl += s.pl;
        if (!cell.firstL) cell.firstL = s;
      }
    };
    for (let i = 0; i < board.length; i += 1) visit(board[i], true);
    for (let i = 0; i < liveOnly.length; i += 1) visit(liveOnly[i], false);

    const cells = acc.map((lineAcc) => lineAcc.map((c) => {
      if (!c.lN) return { pl: null, p: 0, n: c.bN, open: false, badge: '' };
      const pl = c.lSumP ? c.lSumPlP / c.lSumP : c.lSumPl / c.lN;
      return { pl, p: c.lSumP, n: c.bN, open: true, badge: '' };
    }));
    const rankSquares = acc.map((lineAcc) => lineAcc.map((c) => {
      const n = useLiveRank ? c.lN : c.bN;
      if (!n) return { pl: null, p: 0, score: null };
      const sumP = useLiveRank ? c.lSumP : c.bSumP;
      const sumPlP = useLiveRank ? c.lSumPlP : c.bSumPlP;
      const sumPl = useLiveRank ? c.lSumPl : c.bSumPl;
      const pl = sumP ? sumPlP / sumP : sumPl / n;
      const chance = settled ? 1 : sumP;
      return { pl, p: chance, score: useLiveRank ? c.firstL : c.firstB };
    }));
    const picked = squarePick(rankSquares);
    const best = picked.best;
    const worst = picked.worst;
    markSquare(cells, picked);
    const bestBand = best ? [best] : [];
    const worstBand = worst ? [worst] : [];
    const peak = Math.max(...cells.flat().map((c) => Math.abs(c.pl || 0)), 0);
    const squarePeak = Math.max(peak, ...rankSquares.flat().map((c) => Math.abs(c.pl || 0)));
    return {
      names, fav, line, spreadBook, totalBook, rows, cols, cells, scores: board, maxScoreAbsPl,
      best, worst, bestBand, worstBand,
      weighted: weight, pos, rowChance, colChance, peak, squarePeak,
      dollars: books.reduce((n, b) => n + b.dollars, 0),
      trades: books.reduce((n, b) => n + b.trades, 0),
      venues: [...new Set(books.map((b) => b.source))],
      marketText: (!soccer && !moneylineSport(game.sport) && fav && fav.line)
        ? `${pretty(fav.name)} −${fav.line}`
        : marketText(game, spreadRefBooks, names),
      lineSig: lineSignature(game),
      live,
    };
  }

  function signedLine(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '';
    return `${v > 0 ? '+' : ''}${v}`;
  }

  function digestSpread(game) {
    const rows = (game.alerts || []).filter((a) => a.kind === 'spread' && a.take).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    const pre = rows.find((a) => !/started|live now|^final$/i.test(a.timeText || '')) || rows[0];
    return pre ? String(pre.take).trim() : '';
  }

  function spreadLabel(game) {
    if (game.pregameLine) return game.pregameLine;
    const fromDigest = digestSpread(game);
    if (fromDigest) return fromDigest;
    const names = halves(game.matchup);
    const away = !game.liveLine && Number.isFinite(game.mainAwaySpread)
      ? Number(game.mainAwaySpread)
      : (Number.isFinite(game.espnAwaySpread) ? Number(game.espnAwaySpread) : NaN);
    if (!names || !Number.isFinite(away)) return '';
    if (away < 0) return `${pretty(names.away)} ${signedLine(away)}`;
    if (away > 0) return `${pretty(names.home)} ${signedLine(-away)}`;
    return 'Pick';
  }

  function moneylineSport(sport) {
    return sport === 'NHL' || sport === 'MLB';
  }

  function americanFromProb(price) {
    const p = clamp(Number(price) || 0.5, 0.02, 0.98);
    const odds = p >= 0.5 ? -Math.round((100 * p) / (1 - p)) : Math.round((100 * (1 - p)) / p);
    return odds > 0 ? `+${odds}` : `${odds}`;
  }

  function formatAmerican(odds) {
    const n = Math.round(Number(odds));
    if (!Number.isFinite(n) || n === 0) return '';
    return n > 0 ? `+${n}` : `${n}`;
  }

  function digestMoneyline(game, names) {
    const rows = (game.alerts || []).filter((a) => a.kind === 'moneyline' && a.team && Number.isFinite(Number(a.thinOdds)) && Number.isFinite(Number(a.heavyOdds)));
    if (!rows.length || !names) return '';
    const ordered = rows.slice().sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    const pre = ordered.slice().reverse().find((a) => !/started|live now|^final$/i.test(a.timeText || '')) || ordered[ordered.length - 1];
    const takeOdds = Number(pre.thinOdds);
    const oppOdds = Number(pre.heavyOdds);
    const takeFav = takeOdds <= oppOdds;
    const favName = takeFav ? pre.team : (pre.opponent || '');
    const favOdds = formatAmerican(takeFav ? takeOdds : oppOdds);
    if (!favName || !favOdds) return '';
    const homeHit = C.sideMatch(names.home, favName);
    const awayHit = C.sideMatch(names.away, favName);
    const name = Math.max(homeHit, awayHit) >= 0.5 ? (awayHit > homeHit ? names.away : names.home) : favName;
    return `${pretty(name)} ${favOdds}`;
  }

  function bookMoneyline(books, names) {
    if (!names) return '';
    const fav = favoriteOf(books, names);
    if (!fav || !fav.name) return '';
    const rows = books.filter((b) => b.kind === 'ml' && b.side === fav.side);
    const kalshi = rows.filter((b) => b.source === 'Kalshi');
    const pool = kalshi.length ? kalshi : rows;
    if (!pool.length) return `${pretty(fav.name)} ML`;
    const prices = pool.map(quotedYes).filter((price) => price != null);
    const price = prices.length ? prices.reduce((n, value) => n + value, 0) / prices.length : 0.5;
    return `${pretty(fav.name)} ${americanFromProb(price)}`;
  }

  function spreadMarketText(game, books, names) {
    const lbl = spreadLabel(game);
    if (lbl) {
      if (/^(?:pick|pk)$/i.test(lbl)) return 'PK';
      const zeroHit = String(lbl).match(/^(.*?)\s+(?:[+-]?0(?:\.0+)?|pk)$/i);
      if (zeroHit) {
        const team = zeroHit[1].trim();
        return team ? `${pretty(team)} 0` : 'PK';
      }
    }
    const fav = spreadFavorite(game, names);
    if (fav && fav.line) return `${pretty(fav.name)} −${fav.line}`;
    const row = cacheRow(game);
    const klSp = row && row.kalshiLines && row.kalshiLines.spread;
    if (klSp && Number.isFinite(klSp.homeNow) && klSp.homeNow === 0) {
      if (soccerSport(game.sport)) {
        const mlFav = favoriteOf(books, names);
        return mlFav && mlFav.name ? `${pretty(mlFav.name)} 0` : 'PK';
      }
      return 'PK';
    }
    const book = mainLine(books, 'spread');
    if (!book || !Number.isFinite(book.strike) || !names) return '';
    if (soccerSport(game.sport)) {
      const p = quotedYes(book);
      if (p != null && p < 0.30) return bookMoneyline(books, names) || 'PK';
    }
    const name = book.side === 'home' ? names.home : names.away;
    return `${pretty(name)} −${Math.abs(book.strike)}`;
  }

  function moneylineMarketText(game, books, names) {
    return digestMoneyline(game, names) || bookMoneyline(books, names);
  }

  function marketText(game, books, names) {
    return moneylineSport(game.sport) ? moneylineMarketText(game, books, names) : spreadMarketText(game, books, names);
  }

  function fmtLineNum(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '';
    return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);
  }

  function formatSignedSpread(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '';
    if (n === 0) return 'PK';
    const abs = fmtLineNum(Math.abs(n));
    return n < 0 ? `-${abs}` : `+${abs}`;
  }

  function shortTeamLabel(name, sport, abbr) {
    const code = String(abbr || '').trim().toUpperCase();
    if (code && code.length <= 5 && sportKey(sport) !== 'SOCCER') return code;
    return sideNick(name, sport);
  }

  function formatSpreadSide(homeSpread, names, sport, live) {
    const n = Number(homeSpread);
    if (!Number.isFinite(n)) return null;
    if (n === 0) return { label: 'PK', favSide: 'pk', team: '', num: 'PK' };
    const homeLbl = shortTeamLabel(names && names.home, sport, live && live.homeAbbr);
    const awayLbl = shortTeamLabel(names && names.away, sport, live && live.awayAbbr);
    if (n < 0) {
      const num = formatSignedSpread(n);
      return { label: `${homeLbl} ${num}`, favSide: 'home', team: homeLbl, num };
    }
    const num = formatSignedSpread(-n);
    return { label: `${awayLbl} ${num}`, favSide: 'away', team: awayLbl, num };
  }

  function interpHalfJs(pairs) {
    const clean = pairs.filter((pair) => Number.isFinite(pair[0]) && Number.isFinite(pair[1])).sort((a, b) => a[0] - b[0]);
    if (!clean.length) return null;
    for (let i = 0; i < clean.length - 1; i += 1) {
      const [x1, p1] = clean[i];
      const [x2, p2] = clean[i + 1];
      if ((p1 >= 0.5 && p2 <= 0.5) || (p1 <= 0.5 && p2 >= 0.5)) {
        if (Math.abs(p1 - p2) < 1e-6) return Math.round(x1 * 2) / 2;
        const t = (0.5 - p1) / (p2 - p1);
        return Math.round((x1 + t * (x2 - x1)) * 2) / 2;
      }
    }
    let best = clean[0];
    let bestDiff = Math.abs(best[1] - 0.5);
    for (let i = 1; i < clean.length; i += 1) {
      const diff = Math.abs(clean[i][1] - 0.5);
      if (diff < bestDiff) { best = clean[i]; bestDiff = diff; }
    }
    return Math.round(best[0] * 2) / 2;
  }

  function liveKalshiNow(game, row) {
    const base = row && row.kalshiLines;
    if (!base || typeof base !== 'object') return null;
    const out = {
      ml: base.ml ? { ...base.ml } : null,
      spread: base.spread ? { ...base.spread } : null,
      total: base.total ? { ...base.total } : null,
      updatedAt: base.updatedAt || '',
    };
    if (!heat.kalshiLive || !heat.primed.has(game.key)) return out;
    const books = (heat.gameBooks.get(game.key) || []).filter((b) => b && b.source === 'Kalshi' && !b.snapshot);
    if (!books.length) return out;
    const mlBooks = books.filter((b) => b.kind === 'ml');
    if (mlBooks.length && out.ml) {
      for (const side of ['away', 'home', 'tie']) {
        const hit = mlBooks.find((b) => b.side === side);
        const p = hit ? quotedYes(hit) : null;
        if (p != null) out.ml[`${side}Now`] = Math.round(p * 10000) / 10000;
      }
    }
    const spBooks = books.filter((b) => b.kind === 'spread' && Number.isFinite(b.strike) && b.strike > 0);
    if (spBooks.length && out.spread) {
      const pairs = [];
      for (const b of spBooks) {
        const p = quotedYes(b);
        if (p == null) continue;
        pairs.push([b.side === 'home' ? b.strike : -b.strike, b.side === 'home' ? p : 1 - p]);
      }
      const hNow = interpHalfJs(pairs);
      if (hNow != null) out.spread.homeNow = hNow === 0 ? 0 : -hNow;
      if (out.spread.mainSide && Number.isFinite(out.spread.mainStrike)) {
        const mainBook = spBooks.find((b) => b.side === out.spread.mainSide && Math.abs(b.strike - out.spread.mainStrike) < 1e-6);
        const mp = mainBook ? quotedYes(mainBook) : null;
        if (mp != null) out.spread.mainNowProb = Math.round(mp * 10000) / 10000;
      }
    }
    const totBooks = books.filter((b) => b.kind === 'total' && Number.isFinite(b.strike) && b.strike > 0);
    if (totBooks.length && out.total) {
      const pairs = [];
      for (const b of totBooks) {
        const p = quotedYes(b);
        if (p == null) continue;
        pairs.push([b.strike, p]);
      }
      const tNow = interpHalfJs(pairs);
      if (tNow != null) out.total.nowLine = tNow;
      if (Number.isFinite(out.total.mainStrike)) {
        const mainBook = totBooks.find((b) => Math.abs(b.strike - out.total.mainStrike) < 1e-6);
        const mp = mainBook ? quotedYes(mainBook) : null;
        if (mp != null) out.total.mainNowProb = Math.round(mp * 10000) / 10000;
      }
    }
    return out;
  }

  function probMoveHtml(openP, nowP) {
    const hasOpen = Number.isFinite(openP);
    const hasNow = Number.isFinite(nowP);
    if (hasOpen && hasNow) {
      const o = americanFromProb(openP);
      const n = americanFromProb(nowP);
      return o === n ? `<span class="now">${esc(n)}</span>` : `${esc(o)}<span class="arrow">→</span><span class="now">${esc(n)}</span>`;
    }
    if (hasNow) return `<span class="now">${esc(americanFromProb(nowP))}</span>`;
    if (hasOpen) return `${esc(americanFromProb(openP))}`;
    return '';
  }

  function lmLine(n) {
    if (n > 0) return `+${fmtLineNum(n)}`;
    if (n < 0) return `−${fmtLineNum(Math.abs(n))}`;
    return 'PK';
  }

  function lmPrice(n) {
    return n > 0 ? `+${n}` : `−${Math.abs(n)}`;
  }

  function lmCents(n) {
    return n < 0 ? n + 100 : n - 100;
  }

  function americanIntFromProb(price) {
    const p = clamp(Number(price) || 0.5, 0.02, 0.98);
    return p >= 0.5 ? -Math.round((100 * p) / (1 - p)) : Math.round((100 * (1 - p)) / p);
  }

  function heatLeanInfo(board, names, favSide) {
    const sides = board && Array.isArray(board.sides) ? board.sides : [];
    const top = sides[0];
    const next = sides[1];
    if (!top || !top.count || (next && next.count === top.count) || !names) return null;
    const mine = C.tokens ? C.tokens(top.name) : [];
    const score = (name) => {
      const tokHits = C.tokens ? C.tokens(name).filter((t) => mine.includes(t)).length : 0;
      const match = C.sideMatch ? C.sideMatch(top.name, name) / 2 : 0;
      return tokHits + match;
    };
    const sa = score(names.away);
    const sh = score(names.home);
    if (Math.max(sa, sh) < 0.33 || sa === sh) return null;
    const side = sa > sh ? 'away' : 'home';
    return favSide ? { side, kind: side === favSide ? 'fav' : 'dog' } : null;
  }

  function heatLineMoveHtml(game, map, board) {
    const row = cacheRow(game);
    const kl = liveKalshiNow(game, row);
    if (kl && (kl.spread || kl.total || kl.ml)) {
      const names = (map && map.names) || halves(game.matchup);
      if (names) {
        const live = (map && map.live) || cacheLive(game) || null;
        const sport = game.sport;
        const isSoccer = soccerSport(sport);
        const isMl = moneylineSport(sport);
        const awayLbl = shortTeamLabel(names.away, sport, live && live.awayAbbr);
        const homeLbl = shortTeamLabel(names.home, sport, live && live.homeAbbr);

        let favSide = null;
        if (kl.spread && Number.isFinite(kl.spread.homeNow) && kl.spread.homeNow !== 0) {
          favSide = kl.spread.homeNow < 0 ? 'home' : 'away';
        } else if (kl.spread && Number.isFinite(kl.spread.homeOpen) && kl.spread.homeOpen !== 0) {
          favSide = kl.spread.homeOpen < 0 ? 'home' : 'away';
        } else if (kl.ml && Number.isFinite(kl.ml.homeNow) && Number.isFinite(kl.ml.awayNow) && kl.ml.homeNow !== kl.ml.awayNow) {
          favSide = kl.ml.homeNow > kl.ml.awayNow ? 'home' : 'away';
        }
        const lean = heatLeanInfo(board, names, favSide);
        const hot = (side) => (lean && side === lean.side ? ` lean ${lean.kind}` : '');
        const pill = (kind, valHtml, deltaHtml, moved) =>
          `<span class="heat-line-pill${moved ? ' moved' : ''}"><small>${kind}</small><span class="hl-val">${valHtml}</span>${deltaHtml ? `<span class="hl-delta">${deltaHtml}</span>` : ''}</span>`;

        let spreadPill = '';
        if (kl.spread && Number.isFinite(kl.spread.homeOpen) && Number.isFinite(kl.spread.homeNow)) {
          const s = kl.spread;
          const isPk = s.homeNow === 0 && s.homeOpen === 0;
          const homeFav = isPk
            ? favSide === 'home'
            : (s.homeNow < 0 || (s.homeNow === 0 && s.homeOpen < 0));
          const favLbl = isPk
            ? (favSide === 'home' ? homeLbl : (favSide === 'away' ? awayLbl : ''))
            : (homeFav ? homeLbl : awayLbl);
          const open = homeFav ? s.homeOpen : -s.homeOpen;
          const now = homeFav ? s.homeNow : -s.homeNow;
          const d = Math.round((now - open) * 10) / 10;
          const toward = d < 0 ? (homeFav ? 'home' : 'away') : (homeFav ? 'away' : 'home');
          const valHtml = isPk
            ? `${favLbl ? `${esc(favLbl)} ` : ''}PK`
            : (d === 0
              ? `${esc(favLbl)} ${lmLine(now)}`
              : `${esc(favLbl)} ${lmLine(open)}<span class="arrow">→</span><span class="now">${lmLine(now)}</span>`);
          let deltaHtml = '';
          let hasMainMove = false;
          if (d < 0) {
            deltaHtml = `<b class="mv${hot(toward)}">−${fmtLineNum(Math.abs(d))} fav</b>`;
          } else if (d > 0) {
            deltaHtml = `<b class="mv${hot(toward)}">+${fmtLineNum(d)} dog</b>`;
          } else if (
            Number.isFinite(s.mainOpenProb)
            && Number.isFinite(s.mainNowProb)
            && Number.isFinite(s.mainStrike)
            && Math.abs(s.mainStrike - Math.abs(now)) <= 0.5
          ) {
            const mo = americanIntFromProb(s.mainOpenProb);
            const mn = americanIntFromProb(s.mainNowProb);
            if (mo !== mn) {
              hasMainMove = true;
              deltaHtml = `${lmPrice(mo)}→${lmPrice(mn)}`;
            }
          }
          spreadPill = pill('Spread', valHtml, deltaHtml, d !== 0 || hasMainMove);
        }

        let totalPill = '';
        if (kl.total && Number.isFinite(kl.total.openLine) && Number.isFinite(kl.total.nowLine)) {
          const t = kl.total;
          const d = Math.round((t.nowLine - t.openLine) * 10) / 10;
          const valHtml = d === 0
            ? fmtLineNum(t.nowLine)
            : `${fmtLineNum(t.openLine)}<span class="arrow">→</span><span class="now">${fmtLineNum(t.nowLine)}</span>`;
          let deltaHtml = '';
          let hasMainMove = false;
          if (d > 0) {
            deltaHtml = `<b class="mv">+${fmtLineNum(d)}</b>`;
          } else if (d < 0) {
            deltaHtml = `<b class="mv">−${fmtLineNum(Math.abs(d))}</b>`;
          } else if (Number.isFinite(t.mainStrike) && Number.isFinite(t.mainOpenProb) && Number.isFinite(t.mainNowProb)) {
            const mo = americanIntFromProb(t.mainOpenProb);
            const mn = americanIntFromProb(t.mainNowProb);
            if (mo !== mn) {
              hasMainMove = true;
              deltaHtml = `O${fmtLineNum(t.mainStrike)} ${lmPrice(mo)}→${lmPrice(mn)}`;
            }
          }
          totalPill = pill('Total', valHtml, deltaHtml, d !== 0 || hasMainMove);
        }

        let mlPill = '';
        if (kl.ml) {
          const m = kl.ml;
          const candidates = [];
          if (Number.isFinite(m.awayOpen) && Number.isFinite(m.awayNow)) {
            candidates.push({ side: 'away', label: awayLbl, openP: m.awayOpen, nowP: m.awayNow });
          }
          if (Number.isFinite(m.homeOpen) && Number.isFinite(m.homeNow)) {
            candidates.push({ side: 'home', label: homeLbl, openP: m.homeOpen, nowP: m.homeNow });
          }
          if (isSoccer && Number.isFinite(m.tieOpen) && Number.isFinite(m.tieNow)) {
            candidates.push({ side: 'tie', label: 'Draw', openP: m.tieOpen, nowP: m.tieNow });
          }
          if (candidates.length) {
            for (const cand of candidates) {
              cand.o = americanIntFromProb(cand.openP);
              cand.n = americanIntFromProb(cand.nowP);
              cand.c = lmCents(cand.o) - lmCents(cand.n);
            }
            const pos = candidates.filter((cand) => cand.c > 0).sort((a, b) => b.c - a.c);
            const allFlat = candidates.every((cand) => cand.c === 0);
            let pick;
            if (pos.length) {
              pick = pos[0];
            } else if (allFlat) {
              pick = candidates.slice().sort((a, b) => b.nowP - a.nowP)[0];
            } else {
              pick = candidates.slice().sort((a, b) => Math.abs(b.c) - Math.abs(a.c))[0];
            }
            if (pick.c === 0) {
              mlPill = pill('ML', `${esc(pick.label)} ${lmPrice(pick.n)}`, '', false);
            } else {
              const cTxt = pick.c > 0 ? `+${pick.c}c` : `${pick.c}c`;
              mlPill = pill(
                'ML',
                `${esc(pick.label)} ${lmPrice(pick.o)}<span class="arrow">→</span><span class="now">${lmPrice(pick.n)}</span>`,
                `<b class="mv${hot(pick.side)}">${cTxt}</b>`,
                Math.abs(pick.c) >= 5
              );
            }
          }
        }

        const pills = (isMl || isSoccer)
          ? [mlPill, totalPill, spreadPill].filter(Boolean)
          : [spreadPill, totalPill, mlPill].filter(Boolean);
        if (pills.length) {
          return `<div class="heat-lines" title="Open → ${gameStarted(game) ? 'close' : 'now'} · Kalshi" aria-label="Opening to current odds">${pills.join('')}</div>`;
        }
      }
    }
    return '';
  }

  function peakSquare(map) {
    if (!map || map.error) return 0;
    if (Number.isFinite(map.squarePeak)) return map.squarePeak;
    if (Array.isArray(map.cells)) {
      return map.cells.flat().reduce((n, cell) => Math.max(n, cell && cell.pl != null ? Math.abs(cell.pl) : 0), 0);
    }
    return map.peak || 0;
  }

  function liveRank(live) {
    if (!live) return -1;
    if (live.state === 'post') return 2;
    if (live.state === 'in') return 1;
    if (live.state === 'pre') return 0;
    return -1;
  }

  function livePoints(live) {
    return (Number(live && live.away) || 0) + (Number(live && live.home) || 0);
  }

  function fresherLive(prev, next) {
    if (!next) return prev || null;
    if (!prev) return next;
    if (prev.synthetic && !next.synthetic) return next;
    if (!prev.synthetic && next.synthetic) return prev;
    if (liveRank(next) < liveRank(prev)) return prev;
    if (liveRank(next) > liveRank(prev)) return next;
    const prevAt = Date.parse(prev.updatedAt || '') || 0;
    const nextAt = Date.parse(next.updatedAt || '') || 0;
    if (prevAt && nextAt) return nextAt >= prevAt ? next : prev;
    if (prevAt && !nextAt) return prev;
    return next;
  }

  function rememberLive(game, live) {
    const prev = heat.scores.get(game.key) || ((heat.maps.get(game.key) || {}).live) || null;
    const kept = fresherLive(prev, live);
    if (kept) {
      heat.scores.set(game.key, kept);
      if (Number.isFinite(kept.startMs)) game.startMs = kept.startMs;
    }
    return kept || null;
  }

  function cacheRow(game) {
    const snap = heat.bookCache;
    if (!snap || !Array.isArray(snap.games)) return null;
    return (snap._byKey && snap._byKey.get(game.key))
      || snap.games.find((g) => sameMatch(game, g))
      || null;
  }

  function cacheLive(game) {
    const row = cacheRow(game);
    const bookLive = row && row.live ? row.live : null;
    const published = heat.liveCache && heat.liveCache.games ? heat.liveCache.games[game.key] : null;
    return fresherLive(bookLive, published);
  }

  const scoreboards = new Map();

  async function loadScoreboard(sport, date) {
    const key = `${sport}|${date}`;
    if (scoreboards.has(key)) return scoreboards.get(key);
    const pending = (async () => {
      if (C.fetchBoard) {
        try {
          const data = await C.fetchBoard(sport, date);
          const events = C.parseEvents(data);
          if (events.length) return events;
        } catch { /* fall through to the host loop */ }
      }
      for (const url of scoreboardFetchUrls(sport, date)) {
        try {
          const data = await getJson(url, 2, 'default');
          const events = C.parseEvents(data);
          if (events.length) return events;
        } catch { /* try the next ESPN host */ }
      }
      return [];
    })();
    scoreboards.set(key, pending);
    return pending;
  }

  async function espnLive(game) {
    const cached = rememberLive(game, cacheLive(game));
    if (!C.BOARDS[game.sport]) return cached;
    const names = halves(game.matchup);
    if (!names) return cached;
    const listed = Number.isFinite(game.startMs) ? game.startMs : tickerStartMs(game.key);
    const dates = new Set(C.datesFor(Number.isFinite(listed) ? listed : Date.now()));
    dates.add(C.etDate(Date.now()));
    if (!Number.isFinite(listed)) {
      dates.add(C.etDate(Date.now() - 86400000));
      dates.add(C.etDate(Date.now() + 86400000));
    }
    const events = [];
    for (const date of dates) events.push(...await loadScoreboard(game.sport, date));
    const start = Number.isFinite(listed) ? listed : Date.now();
    let hit = C.matchEvent({ ...names, start }, events);
    if (!hit && Number.isFinite(listed)) {
      hit = C.matchEvent({ ...names, start: Date.now() }, events);
    }
    if (!hit) return rememberLive(game, cached);
    const g = hit.g;
    if (g.odds) {
      if (Number.isFinite(g.odds.homeSpread) && !Number.isFinite(game.espnAwaySpread)) {
        game.espnAwaySpread = hit.flipped ? g.odds.homeSpread : -g.odds.homeSpread;
      }
      if (Number.isFinite(g.odds.total) && !Number.isFinite(game.espnTotal)) {
        game.espnTotal = g.odds.total;
      }
    }
    const live = {
      state: g.state,
      detail: g.detail,
      period: g.period,
      clock: g.clock,
      away: hit.flipped ? g.homeScore : g.awayScore,
      home: hit.flipped ? g.awayScore : g.homeScore,
      half: /half|^ht\b/i.test(`${g.detail || ''} ${g.clock || ''}`),
      awayAbbr: hit.flipped ? g.homeAbbr : g.awayAbbr,
      homeAbbr: hit.flipped ? g.awayAbbr : g.homeAbbr,
      awayLogo: hit.flipped ? g.homeLogo : g.awayLogo,
      homeLogo: hit.flipped ? g.awayLogo : g.homeLogo,
      awayName: hit.flipped ? g.home : g.away,
      homeName: hit.flipped ? g.away : g.home,
      awayActive: hit.flipped ? g.homeActive : g.awayActive,
      homeActive: hit.flipped ? g.awayActive : g.homeActive,
      updatedAt: new Date().toISOString(),
      source: 'espn',
    };
    const startMs = Date.parse(g.date);
    if (Number.isFinite(startMs)) {
      live.startMs = startMs;
      game.startMs = startMs;
    }
    heat.scores.set(game.key, live);
    if (Number.isFinite(live.startMs)) game.startMs = live.startMs;
    return live;
  }

  function polyQuery(names) {
    const last = (name) => {
      const words = C.tokens(name);
      return words[words.length - 1] || name;
    };
    return `${last(names.away)} ${last(names.home)}`;
  }

  async function findPolyEvents(game, names) {
    const nicks = [teamNick(names.away, game.sport), teamNick(names.home, game.sport)].filter(Boolean);
    const sport = sportKey(game.sport);
    const queries = [`${sport} ${pretty(names.away)} ${pretty(names.home)}`, `${pretty(names.away)} ${pretty(names.home)}`, polyQuery(names)];
    if (nicks.length === 2) queries.push(`${sport} ${nicks.join(' ')}`, nicks.join(' '));
    let events = [];
    for (const q of queries) {
      try {
        const data = await getJson(`${GAMMA}/public-search?q=${encodeURIComponent(q)}`);
        events.push(...(data.events || []));
      } catch { /* try the shorter game query */ }
    }
    const seen = new Set();
    events = events.filter((ev) => {
      const id = ev.slug || ev.id;
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const ranked = events.map((ev) => {
      if (skipMarket(ev.title || '') || !polyEventFits(game, ev)) return null;
      const hit = matchTitle(game, ev.title || '');
      if (!hit) return null;
      const start = Number.isFinite(game.startMs) ? game.startMs : tickerStartMs(game.key);
      const when = Date.parse(ev.startTime || ev.eventDate || ev.endDate || 0);
      const hours = Number.isFinite(when) && Number.isFinite(start) ? Math.abs(when - start) / 3600000 : 12;
      if (hours > 36) return null;
      return { ev, rank: hit.rank - hours / 100 };
    }).filter(Boolean).sort((a, b) => b.rank - a.rank);
    if (!ranked.length) return [];
    const slug = ranked[0].ev.slug;
    const out = [];
    for (const id of [slug, `${slug}-more-markets`]) {
      try {
        const rows = await getJson(`${GAMMA}/events?slug=${encodeURIComponent(id)}`);
        if (rows[0]) out.push(rows[0]);
      } catch { /* optional extra book */ }
    }
    return out;
  }

  async function loadKalshiGame(game, names) {
    const series = SERIES[game.sport];
    if (!series) return [];
    if (!await ensureKalshi()) return [];
    const events = [];
    for (const s of series.game) {
      try { events.push(...await kalshiEvents(s)); } catch { /* series can 404 */ }
    }
    const matched = matchKalshi(game, events);
    if (!matched) return [];
    const suffix = matched.ev.event_ticker.split('-').slice(1).join('-');
    const family = String(matched.ev.series_ticker || matched.ev.event_ticker.split('-')[0]).replace(/GAME$/, '');
    const jobs = [
      { ticker: `${family}GAME-${suffix}`, kind: 'ml' },
      { ticker: `${family}SPREAD-${suffix}`, kind: 'spread' },
      { ticker: `${family}TOTAL-${suffix}`, kind: 'total' },
    ];
    const books = [];
    for (const job of jobs) {
      let markets = [];
      try { markets = (await kalshiGet(`/events/${encodeURIComponent(job.ticker)}`)).markets || []; } catch { continue; }
      const tradable = markets.filter((m) => Number(m.volume_fp || 0) > 0 || m.status === 'active' || m.status === 'closed');
      await pool(tradable, POOL, async (market) => {
        const title = `${market.title || ''} ${market.yes_sub_title || ''}`;
        if (skipMarket(title)) return;
        const parsed = job.kind === 'spread' ? parseSpread(market, names) : job.kind === 'total' ? parseTotal(market) : parseMl(market, names);
        if (!heat.books.has(market.ticker)) {
          heat.books.set(market.ticker, emptyBook({ ...parsed, ticker: market.ticker, source: 'Kalshi', gameKey: game.key }));
        } else {
          heat.books.get(market.ticker).last = parsed.last;
        }
        const book = heat.books.get(market.ticker);
        await loadKalshiTrades(book, game.key);
        books.push(book);
      });
    }
    return books;
  }

  async function loadPolyGame(game, names) {
    const events = await findPolyEvents(game, names);
    const books = [];
    const markets = [];
    for (const ev of events) {
      for (const market of ev.markets || []) {
        if (!market.conditionId) continue;
        if (!(Number(market.volume) > 0)) continue;
        const meta = classifyPoly(market, names);
        if (meta && polyBookFits(game, meta.label, ev.slug)) markets.push({ market, meta, slug: ev.slug });
      }
    }
    await pool(markets, POOL, async ({ market, meta, slug }) => {
      const key = `poly:${market.conditionId}`;
      if (!heat.books.has(key)) heat.books.set(key, emptyBook({ ...meta, ticker: key, conditionId: market.conditionId, source: 'Polymarket', gameKey: game.key, slug }));
      else heat.books.get(key).last = meta.last;
      const book = heat.books.get(key);
      try { await loadPolyTrades(book, game.key); } catch { /* venue can miss a market */ }
      books.push(book);
    });
    return books;
  }

  async function refreshPrimed(game) {
    const books = heat.gameBooks.get(game.key) || [];
    if (!books.length) return false;
    await pool(books, POOL, async (book) => {
      try {
        if (book.snapshot) return;
        if (book.source === 'Kalshi') await loadKalshiTrades(book, game.key);
        else await loadPolyTrades(book, game.key);
      } catch {
        /* keep the last counted book if one market misses a beat */
      }
    });
    const live = await espnLive(game);
    heat.maps.set(game.key, buildMap(game, books, live));
    return true;
  }

  async function loadGame(game) {
    const names = halves(game.matchup);
    if (!names) {
      heat.maps.set(game.key, { error: 'Could not read this matchup' });
      return;
    }
    const primedBooks = heat.gameBooks.get(game.key) || [];
    const missingKalshi = heat.kalshiLive && !primedBooks.some((b) => b.source === 'Kalshi' && !b.snapshot);
    if (heat.primed.has(game.key) && !missingKalshi && await refreshPrimed(game)) return;
    const books = [];
    try { books.push(...await loadKalshiGame(game, names)); } catch (err) {
      if (!books.length) heat.status = `Kalshi retrying (${err.message})`;
    }
    if (!books.some((b) => b.source === 'Kalshi')) {
      await loadKalshiSnapshot();
      books.push(...snapshotBooks(game, names));
    }
    try { books.push(...await loadPolyGame(game, names)); } catch { /* Polymarket is additive */ }
    heat.gameBooks.set(game.key, books);
    if (!books.length) {
      const prev = heat.maps.get(game.key);
      if (prev && !prev.error) return;
      heat.maps.set(game.key, { error: 'No Kalshi or Polymarket score markets matched' });
      return;
    }
    const live = await espnLive(game);
    heat.maps.set(game.key, buildMap(game, books, live));
    if (!heat.kalshiLive || books.some((b) => b.source === 'Kalshi' && !b.snapshot)) heat.primed.add(game.key);
  }

  function cellTone(pl, maxAbs) {
    const t = Math.max(-1, Math.min(1, pl / (maxAbs || 1)));
    if (t >= 0) return `rgba(52, 211, 153, ${0.12 + t * 0.55})`;
    return `rgba(251, 113, 133, ${0.12 + Math.abs(t) * 0.55})`;
  }

  function scorePick(game, score, names) {
    if (!score) return '—';
    if (game.sport === 'SOCCER' || game.sport === 'MLS') {
      if (score.home === score.away) return `Draw ${score.away}–${score.home}`;
      return score.home > score.away ? `${pretty(names.home)} ${score.home}–${score.away}` : `${pretty(names.away)} ${score.away}–${score.home}`;
    }
    const margin = score.home - score.away;
    if (margin === 0) return 'Tie';
    return margin > 0 ? `${pretty(names.home)} by ${margin}` : `${pretty(names.away)} by ${-margin}`;
  }

  function liveLabel(live) {
    if (!live) return 'Pregame';
    if (live.state === 'post') return `Final ${live.away}–${live.home}`;
    if (live.state === 'in') {
      const half = live.half ? 'Halftime' : (live.detail || `P${live.period || ''} ${live.clock || ''}`.trim());
      return `${half} · ${live.away}–${live.home}`;
    }
    return 'Pregame';
  }

  function startText(game, live) {
    const ms = live && Number.isFinite(live.startMs) ? live.startMs : game.startMs;
    if (!Number.isFinite(ms)) return '';
    const when = new Date(ms);
    const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (when.toDateString() === new Date().toDateString()) return time;
    return `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
  }

  function startHtml(game, live) {
    const text = startText(game, live);
    return text ? `<span class="heat-start">${esc(text)}</span>` : '';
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

  function boardCounts(game) {
    const alerts = game.alerts || [];
    if (!alerts.length) return null;
    const labels = [];
    for (const alert of alerts) {
      if (alert.team) labels.push(alert.team);
      if (alert.opponent) labels.push(alert.opponent);
    }
    const sides = new Map();
    const sideOf = (name) => {
      const label = canonicalName(name, labels);
      const id = label.toLowerCase();
      if (!id) return null;
      if (!sides.has(id)) sides.set(id, { name: label, count: 0, moneyline: 0, spread: 0, other: 0, preCount: 0, startCount: 0, lastTake: '' });
      return sides.get(id);
    };
    const ordered = alerts.slice().sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
    let startMs = null;
    for (const alert of ordered) {
      const parsed = parseTiming(alert.timeText);
      if (!parsed) continue;
      if (parsed.kind !== 'upcoming') {
        if (parsed.minutes === 0 && startMs == null) startMs = Date.parse(alert.ts);
        continue;
      }
      const estimate = Date.parse(alert.ts) + parsed.minutes * 60000;
      if (Number.isFinite(estimate)) { startMs = estimate; break; }
    }
    const cutoff = Number.isFinite(startMs) ? startMs - 60 * 60000 : null;
    let first = null;
    for (const alert of alerts) {
      sideOf(alert.opponent);
      const side = sideOf(alert.team);
      if (!side || !alert.take) continue;
      side.count += 1;
      const takenAt = Date.parse(alert.ts);
      if (cutoff != null && takenAt <= cutoff) side.preCount += 1;
      if (Number.isFinite(startMs) && takenAt <= startMs) side.startCount += 1;
      side.lastTake = alert.take;
      if (!first || String(alert.ts) < String(first.ts)) first = { take: alert.take, ts: alert.ts };
      if (alert.kind === 'moneyline') side.moneyline += 1;
      else if (alert.kind === 'spread') side.spread += 1;
      else side.other += 1;
    }
    const ranked = [...sides.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    if (!ranked.length) return null;
    const total = ranked.reduce((n, side) => n + side.count, 0);
    return { sides: ranked, total, cutoff, startMs: Number.isFinite(startMs) ? startMs : null, locked: cutoff != null && Date.now() >= cutoff, first };
  }

  function countSide(side, lead, pre, locked) {
    if (!side) return `<div class="side${pre ? ' pre' : ''}"><div class="name">No takes yet</div><div class="count">0</div></div>`;
    if (pre) {
      return `<div class="side pre${lead && locked ? ' lead' : ''}"><div class="name">${esc(side.name)}</div><div class="count">${locked ? side.preCount : '—'}</div><div class="meta${locked ? '' : ' pending'}">${locked ? '1hr before' : 'Not 1hr before yet'}</div></div>`;
    }
    const bits = [];
    if (side.moneyline) bits.push(`${side.moneyline} ML`);
    if (side.spread) bits.push(`${side.spread} spread`);
    if (side.other) bits.push(`${side.other} other`);
    return `<div class="side${lead ? ' lead' : ''}"><div class="name">${esc(side.name)}</div><div class="count">${side.count}</div><div class="meta">${esc(bits.join(' · ') || 'No market split')}${side.lastTake ? ` · last ${esc(side.lastTake)}` : ''}</div></div>`;
  }

  function zeroBoard(game) {
    const map = heat.maps.get(game.key);
    const names = (map && map.names) || halves(game.matchup) || {};
    const sides = [names.away, names.home].filter(Boolean).map((name) => ({
      name: pretty(name),
      count: 0,
      moneyline: 0,
      spread: 0,
      other: 0,
      preCount: 0,
      startCount: 0,
      lastTake: '',
    }));
    if (sides.length < 2) return null;
    const startMs = Number.isFinite(game.startMs) ? game.startMs : null;
    const cutoff = startMs == null ? null : startMs - 60 * 60000;
    return { sides, total: 0, cutoff, locked: cutoff != null && Date.now() >= cutoff, first: null };
  }

  function countsHtml(game, map) {
    const board = boardCounts(game) || zeroBoard(game);
    const hasKalshi = !!(cacheRow(game) && cacheRow(game).kalshiLines);
    const fallbackLm = (!hasKalshi && window.LineMoves && typeof window.LineMoves.html === 'function')
      ? (window.LineMoves.html({ ...game, sides: board ? board.sides : [] }) || '')
      : '';
    if (!board) {
      return fallbackLm ? `<div class="heat-counts">${fallbackLm}</div>` : '';
    }
    const left = board.sides[0];
    const right = board.sides[1];
    const tied = left && right && left.count === right.count;
    const leftPct = board.total ? Math.round((left.count / board.total) * 100) : 0;
    const rightPct = board.total && right ? Math.round((right.count / board.total) * 100) : 0;
    const lean = !board.total
      ? 'No takes yet'
      : tied
        ? `Split evenly at <strong>${left.count}</strong> each`
        : `Leaning <strong>take ${esc(left.name)}</strong> · ${left.count} of ${board.total}`;
    const pre = board.cutoff == null ? '' : `<div class="sides pre-sides">${countSide(left, left && left.preCount > (right ? right.preCount : 0), true, board.locked)}${countSide(right, right && left && right.preCount > left.preCount, true, board.locked)}</div>`;
    const firstMs = board.first ? Date.parse(board.first.ts) : NaN;
    const firstAt = Number.isFinite(firstMs)
      ? new Date(firstMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : '';
    const first = board.first
      ? `<p class="first-take" title="${esc(new Date(board.first.ts).toLocaleString())}">First ping: <strong>take ${esc(board.first.take)}</strong>${firstAt ? ` · ${esc(firstAt)}` : ''}</p>`
      : '';
    return `<div class="heat-counts"><div class="sides">${countSide(left, !tied, false, board.locked)}${countSide(right, false, false, board.locked)}</div>${pre}<div class="bar" aria-hidden="true"><span class="a" style="width:${leftPct}%"></span><span class="b" style="width:${rightPct}%"></span></div><p class="lean">${lean}</p>${first}${fallbackLm}</div>`;
  }

  function tapeHtml(game) {
    const rows = heat.tape.get(game.key) || [];
    if (!rows.length) return '';
    return `<ol class="heat-tape">${rows.slice(0, 6).map((row) => `<li><b>${cash(row.dollars)}</b> ${esc(row.label)} <span>${esc(row.source)}</span></li>`).join('')}</ol>`;
  }

  function gameSearchText(game) {
    const map = heat.maps.get(game.key);
    const live = gameLive(game);
    return [
      game.matchup,
      matchupTitle(game),
      map && map.names && map.names.away,
      map && map.names && map.names.home,
      live && live.awayAbbr,
      live && live.homeAbbr,
      game.sport,
    ].filter(Boolean).join(' ').toLowerCase();
  }

  function cardHtml(game) {
    const map = heat.maps.get(game.key);
    const sport = String(game.sport || 'SPORT').replace(/[^A-Z0-9]/gi, '');
    const search = esc(gameSearchText(game));
    if (!map) return `<article class="heat-card" data-key="${esc(game.key)}" data-sport="${esc(sport)}" data-search="${search}"><div class="heat-top"><div><span class="sport">${esc(game.sport)}</span>${startHtml(game)}<h2>${esc(matchupTitle(game))}</h2><p class="heat-muted">${heat.bookCache && heat.bookCache.building ? 'Counting bets…' : 'Waiting for counted bets…'}</p></div></div></article>`;
    if (map.error) return `<article class="heat-card" data-key="${esc(game.key)}" data-sport="${esc(sport)}" data-search="${search}"><div class="heat-top"><div><span class="sport">${esc(game.sport)}</span>${startHtml(game)}<h2>${esc(matchupTitle(game))}</h2><p class="heat-muted">${esc(map.error)}</p></div></div></article>`;
    const maxAbs = Math.max(...map.cells.flat().map((c) => Math.abs(c.pl || 0)), 1);
    const head = map.cols.map((c, i) => `<div class="heat-h">${esc(c.label)}<span>${pct(map.colChance[i])}</span></div>`).join('');
    const body = map.rows.map((row, i) => `<div class="heat-r">${esc(row.label)}<span>${pct(map.rowChance[i])}</span></div>${map.cells[i].map((cell) => {
      const closed = !cell.open || cell.pl == null;
      return `<div class="heat-c${closed ? ' dead' : ''}${!closed && cell.badge ? ' mark' : ''}" style="background:${cellTone(closed ? 0 : cell.pl || 0, maxAbs)}"><b>${closed ? '—' : money(cell.pl)}</b>${!closed && cell.badge ? `<small>${esc(cell.badge)}</small>` : ''}<span>${pct(closed ? 0 : cell.p)}</span></div>`;
    }).join('')}`).join('');
    const open = heat.expanded.has(game.key);
    const matrix = open ? `<div class="heat-full">${map.scores.filter((s) => s.open !== false).slice().sort((a, b) => b.pl - a.pl).slice(0, 80).map((s) => `<div style="background:${cellTone(s.pl, maxAbs)}"><b>${esc(scorePick(game, s, map.names))} · ${s.total}</b><span>${money(s.pl)} · ${pct(s.p)}</span></div>`).join('')}</div>` : '';
    const market = map.marketText || marketText(game, heat.gameBooks.get(game.key) || [], map.names);
    const line = [
      market,
      Number.isFinite(map.line) ? `Total ${map.line}` : '',
    ].filter(Boolean).join(' · ');
    const bestText = map.best ? bucketLabel(map, map.best) : '—';
    const worstText = map.worst ? bucketLabel(map, map.worst) : '—';
    return `<article class="heat-card${map.live && map.live.half ? ' half' : ''}${map.live && map.live.state === 'in' ? ' live' : ''}" data-key="${esc(game.key)}" data-sport="${esc(sport)}" data-search="${search}">
      <div class="heat-top">
        <div>
          <span class="sport">${esc(game.sport)}</span>
          ${startHtml(game, map.live)}
          <span class="heat-live">${esc(liveLabel(map.live))}</span>
          <h2>${esc(pretty(map.names.away))} vs ${esc(pretty(map.names.home))}</h2>
          <p class="heat-muted">${esc(line || 'Main markets')} · ${cash(map.dollars)} counted · ${map.trades} fills · ${esc((map.venues || []).join(' + ') || 'exchanges')}</p>
        </div>
        <div class="heat-sum">
          <span>Weighted ${money(map.weighted)}</span>
          <span>Book wins ${pct(map.pos)} of chance</span>
        </div>
      </div>
      ${heatLineMoveHtml(game, map, boardCounts(game))}
      <div class="heat-board">
        <div></div>${head}${body}
      </div>
      <div class="heat-best">
        <div><span>Book’s best</span><b>${esc(bestText)}</b><strong class="up">${money(map.best && map.best.pl)}</strong></div>
        <div><span>Book’s worst</span><b>${esc(worstText)}</b><strong class="down">${money(map.worst && map.worst.pl)}</strong></div>
      </div>
      ${countsHtml(game, map)}
      ${tapeHtml(game)}
      ${intelHtml(game)}
      <div class="heat-foot">
        <button type="button" class="more heat-more">${open ? 'Hide scores' : 'Every score'}</button>
        ${ratingHtml(game)}
      </div>
      ${matrix}
    </article>`;
  }

  function soccerSport(sport) {
    return sport === 'SOCCER' || sport === 'MLS';
  }

  function todaySlate(startMs, live) {
    if (live) return slateDate(Date.now()) === slateDate(Date.now());
    if (!Number.isFinite(startMs)) return false;
    const today = slateDate(Date.now());
    return slateDate(startMs) === today;
  }

  function gameKey(sport, matchup, id) {
    return id || `${sport}|${String(matchup || '').toUpperCase()}`;
  }

  function sameSport(a, b) {
    const left = sportKey(a && a.sport);
    const right = sportKey(b && b.sport);
    if (!left || !right || left === 'Sport' || right === 'Sport') return true;
    return left === right;
  }

  function sameMatch(a, b) {
    if (!a || !b || !sameSport(a, b)) return false;
    return !!matchTitle(a, String(b.matchup || '').replace(/\s+VS\s+/i, ' vs '));
  }

  function mergeGame(list, game) {
    const hit = list.find((row) => sameMatch(row, game) || row.key === game.key);
    if (!hit) {
      list.push(game);
      return game;
    }
    if (game.alerts && game.alerts.length) {
      const seen = new Set((hit.alerts || []).map((alert) => alert.id || `${alert.ts}|${alert.take}|${alert.team}`));
      hit.alerts = [...(hit.alerts || [])];
      for (const alert of game.alerts) {
        const id = alert.id || `${alert.ts}|${alert.take}|${alert.team}`;
        if (seen.has(id)) continue;
        seen.add(id);
        hit.alerts.push(alert);
      }
    }
    if (game.url) hit.url = game.url;
    if (game.gameId) hit.gameId = game.gameId;
    if (Number.isFinite(game.startMs) && game.source !== 'cache' && (game.source !== 'kalshi' || !Number.isFinite(hit.startMs))) hit.startMs = game.startMs;
    if (Number.isFinite(game.startMs) && game.source === 'cache' && !Number.isFinite(hit.startMs)) hit.startMs = game.startMs;
    if (game.pregameLine && !hit.pregameLine) hit.pregameLine = game.pregameLine;
    if (Number.isFinite(game.mainAwaySpread) && !hit.liveLine) {
      hit.mainAwaySpread = game.mainAwaySpread;
      hit.mainHomeSpread = game.mainHomeSpread;
    }
    if (Number.isFinite(game.mainTotal) && !game.liveLine && !Number.isFinite(hit.mainTotal)) hit.mainTotal = game.mainTotal;
    if (game.liveLine) hit.liveLine = true;
    if (!hit.pregameLine) hit.pregameLine = digestSpread(hit) || spreadLabel(hit);
    return hit;
  }

  function fourcasterUrl(league, sport) {
    const q = new URLSearchParams({
      leagueRequested: league,
      sportRequested: sport,
      sortBy: 'start',
      limit: '80',
      lines: 'main',
      includeOrderSummary: 'false',
    });
    const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    if (local) return `${location.origin}/proxy/4casters/exchange/getOrderbookPaginated?${q}`;
    return `https://api.4casters.io/exchange/getOrderbookPaginated?${q}`;
  }

  async function loadFourcaster(league, sport) {
    const hit = heat.fourcaster.get(league);
    if (hit && Date.now() - hit.at < 60000) return hit.games;
    if (heat.fourcasterBlocked && Date.now() - heat.fourcasterBlocked < 5 * 60000) return [];
    let data;
    try {
      const res = await fetch(fourcasterUrl(league, sport), { cache: 'no-store' });
      if (!res.ok) {
        if (res.status === 403 || res.status === 401) heat.fourcasterBlocked = Date.now();
        heat.fourcaster.set(league, { at: Date.now(), games: [] });
        return [];
      }
      data = await res.json();
    } catch {
      heat.fourcaster.set(league, { at: Date.now(), games: [] });
      return [];
    }
    const games = (((data || {}).data || {}).games) || [];
    heat.fourcaster.set(league, { at: Date.now(), games });
    return games;
  }

  function fromFourcaster(raw, sport) {
    const period = String(raw.periodName || '').toLowerCase();
    if (raw.isSpecials) return null;
    if (period && !/full time|^ft$|^game$|^full-time$/.test(period)) return null;
    const parts = raw.participants || [];
    const away = (parts.find((p) => p.homeAway === 'away') || parts[0] || {}).longName;
    const home = (parts.find((p) => p.homeAway === 'home') || parts[1] || {}).longName;
    const matchup = raw.eventName || (away && home ? `${away} VS ${home}` : '');
    if (!halves(matchup)) return null;
    const startMs = Date.parse(raw.start);
    if (!todaySlate(startMs, raw.live) && !raw.live) return null;
    if (raw.ended && !todaySlate(startMs, false)) return null;
    const game = {
      key: gameKey(sport, matchup, raw.parentGameID || raw.id),
      sport,
      matchup,
      startMs,
      alerts: [],
      url: raw.id ? `https://4casters.io/exchange-single/${raw.parentGameID || raw.id}` : '',
      gameId: raw.parentGameID || raw.id,
      mainAwaySpread: Number(raw.mainAwaySpread),
      mainHomeSpread: Number(raw.mainHomeSpread),
      mainTotal: Number(raw.mainTotal),
      liveLine: !!raw.live,
      source: '4casters',
    };
    if (!raw.live) game.pregameLine = spreadLabel(game);
    return game;
  }

  async function fourcasterSlate() {
    const out = [];
    const jobs = [];
    for (const row of US_LEAGUES) {
      for (const league of [row.league, `${row.league}-LIVE`]) {
        jobs.push(loadFourcaster(league, row.kind).then((games) => ({ games, sport: row.sport })).catch(() => ({ games: [], sport: row.sport })));
      }
    }
    for (const pack of await Promise.all(jobs)) {
      for (const raw of pack.games) {
        const game = fromFourcaster(raw, pack.sport);
        if (game) mergeGame(out, game);
      }
    }
    return out;
  }

  async function fourcasterSoccer() {
    const out = [];
    let leagues = ['ALL', 'PREMIER-LEAGUE', 'PREMIER-LEAGUE-LIVE', 'ENGLAND-CHAMPIONSHIP', 'ENGLAND-CHAMPIONSHIP-LIVE'];
    try {
      const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
      const url = local ? `${location.origin}/proxy/4casters/exchange/getSportLeagues` : 'https://api.4casters.io/exchange/getSportLeagues';
      const data = await getJson(url, 2);
      const listed = (((data || {}).data || {}).sportsAvailable || {}).soccer || [];
      if (listed.length) {
        leagues = listed.filter((name) => name === 'ALL' || /LIVE$/.test(name) || /^(PREMIER-LEAGUE|ENGLAND-CHAMPIONSHIP|LA-LIGA|SERIE-A|BUNDESLIGA|LIGUE-1|MLS|CHAMPIONS-LEAGUE)$/.test(name));
      }
    } catch { /* keep the main soccer boards */ }
    for (const league of leagues) {
      try {
        const games = await loadFourcaster(league, 'soccer');
        for (const raw of games) {
          const game = fromFourcaster(raw, 'SOCCER');
          if (game) mergeGame(out, game);
        }
      } catch { /* league board can miss */ }
    }
    return out;
  }

  function tickerStart(ticker) {
    const hit = String(ticker || '').match(/-(\d{2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{2})/);
    if (!hit) return Date.now();
    const months = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
    return Date.parse(`20${hit[1]}-${months[hit[2]]}-${hit[3]}T17:00:00Z`);
  }

  async function kalshiUsSlate() {
    const out = [];
    if (!await ensureKalshi()) return out;
    for (const row of US_LEAGUES) {
      const series = SERIES[row.sport];
      if (!series) continue;
      for (const name of series.game) {
        let events = [];
        try { events = await kalshiEvents(name); } catch { continue; }
        for (const ev of events) {
          if (!onBoardTicker(ev.event_ticker)) continue;
          const title = String(ev.title || '').replace(/:.*$/, '');
          const parts = title.split(/\s+vs\.?\s+/i);
          if (parts.length !== 2) continue;
          const matchup = `${parts[0].trim()} VS ${parts[1].trim()}`;
          mergeGame(out, {
            key: gameKey(row.sport, matchup, ev.event_ticker),
            sport: row.sport,
            matchup,
            startMs: tickerStart(ev.event_ticker),
            alerts: [],
            source: 'kalshi',
          });
        }
      }
    }
    return out;
  }

  async function kalshiSoccer() {
    const out = [];
    if (!await ensureKalshi()) return out;
    for (const series of SERIES.SOCCER.game) {
      let events = [];
      try { events = await kalshiEvents(series); } catch { continue; }
      for (const ev of events) {
        if (!onBoardTicker(ev.event_ticker)) continue;
        const title = String(ev.title || '').replace(/:.*$/, '');
        const parts = title.split(/\s+vs\.?\s+/i);
        if (parts.length !== 2) continue;
        const matchup = `${parts[1].trim()} VS ${parts[0].trim()}`;
        mergeGame(out, {
          key: gameKey('SOCCER', matchup, ev.event_ticker),
          sport: 'SOCCER',
          matchup,
          startMs: null,
          alerts: [],
          source: 'kalshi',
        });
      }
    }
    return out;
  }

  function gameClock(game) {
    const map = heat.maps.get(game.key);
    if (map && map.live && map.live.state === 'in') return Date.now();
    if (map && map.live && Number.isFinite(map.live.startMs)) return map.live.startMs;
    if (Number.isFinite(game.startMs)) return game.startMs;
    return Number.POSITIVE_INFINITY;
  }

  function bucketPl(scores, test) {
    const rows = scores.filter((score) => score.open !== false && test(score));
    if (!rows.length) return null;
    const weight = rows.reduce((n, score) => n + (score.p || 0), 0);
    if (!weight) return rows.reduce((n, score) => n + (score.pl || 0), 0) / rows.length;
    return rows.reduce((n, score) => n + (score.pl || 0) * (score.p || 0), 0) / weight;
  }

  function rowTest(row) {
    if (!row) return null;
    if (row.test) return row.test;
    if (row.band) return (score) => bandHas(row.band, score.marginHome);
    return null;
  }

  function sideRank(game, map = heat.maps.get(game.key)) {
    if (!map || map.error || !map.fav || !Array.isArray(map.scores)) return null;
    const favHome = map.fav.side === 'home';
    const margin = (score) => (favHome ? score.marginHome : -score.marginHome);
    const dogWin = bucketPl(map.scores, (score) => margin(score) < 0);
    const open = map.scores.filter((score) => score.open !== false);
    const bands = (map.rows || []).map((row) => {
      const test = rowTest(row);
      if (!test) return null;
      const hit = open.filter(test);
      if (!hit.length) return null;
      const margins = hit.map(margin);
      return {
        pl: bucketPl(map.scores, test),
        lo: Math.min(...margins),
        hi: Math.max(...margins),
      };
    }).filter(Boolean);
    const dogBand = bands.find((band) => band.hi < 0) || bands.find((band) => band.hi <= 0 && band.lo < 0);
    const dog = dogBand && dogBand.pl != null ? dogBand.pl : dogWin;
    const favBands = bands.filter((band) => band.lo >= 1).sort((a, b) => a.lo - b.lo || a.hi - b.hi);
    if (favBands.length < 2) return { gap: null, dog, close: null, beyond: null };
    const close = favBands[0];
    const beyond = favBands[favBands.length - 1];
    const gap = close.pl == null || beyond.pl == null ? null : close.pl - beyond.pl;
    return { gap, dog, close: close.pl, beyond: beyond.pl };
  }

  function boardRank(map) {
    if (!map || map.error || !map.fav || !Array.isArray(map.scores)) return null;
    if (map._boardRank !== undefined) return map._boardRank;
    const favHome = map.fav.side === 'home';
    const scores = map.scores;
    const tests = (map.rows || []).map(rowTest);
    const nRows = tests.length;
    const bSumP = new Float64Array(nRows);
    const bSumPlP = new Float64Array(nRows);
    const bSumPl = new Float64Array(nRows);
    const bN = new Int32Array(nRows);
    const bLo = new Float64Array(nRows).fill(Infinity);
    const bHi = new Float64Array(nRows).fill(-Infinity);
    let dogP = 0, dogPlP = 0, dogPl = 0, dogN = 0;
    let favP = 0, favPlP = 0, favPl = 0, favN = 0;
    for (let i = 0; i < scores.length; i += 1) {
      const s = scores[i];
      const p = Number.isFinite(s.pre) ? s.pre : (s.p || 0);
      const m = favHome ? s.marginHome : -s.marginHome;
      if (m < 0) { dogN += 1; dogP += p; dogPlP += s.pl * p; dogPl += s.pl; }
      else if (m > 0) { favN += 1; favP += p; favPlP += s.pl * p; favPl += s.pl; }
      for (let r = 0; r < nRows; r += 1) {
        const t = tests[r];
        if (!t || !t(s)) continue;
        bN[r] += 1;
        bSumP[r] += p;
        bSumPlP[r] += s.pl * p;
        bSumPl[r] += s.pl;
        if (m < bLo[r]) bLo[r] = m;
        if (m > bHi[r]) bHi[r] = m;
      }
    }
    const avg = (sumPlP, sumP, sumPl, n) => (n ? (sumP ? sumPlP / sumP : sumPl / n) : null);
    const dogWin = avg(dogPlP, dogP, dogPl, dogN);
    const favWin = avg(favPlP, favP, favPl, favN);
    const bands = [];
    for (let r = 0; r < nRows; r += 1) {
      if (!bN[r]) continue;
      bands.push({ pl: avg(bSumPlP[r], bSumP[r], bSumPl[r], bN[r]), lo: bLo[r], hi: bHi[r] });
    }
    const dogBand = bands.find((band) => band.hi < 0) || bands.find((band) => band.hi <= 0 && band.lo < 0);
    const dog = dogBand && dogBand.pl != null ? dogBand.pl : dogWin;
    const favBands = bands.filter((band) => band.lo >= 1).sort((a, b) => a.lo - b.lo || a.hi - b.hi);
    const out = favBands.length < 2
      ? { gap: null, dog, close: null, beyond: null, fav: favWin }
      : {
        gap: favBands[0].pl == null || favBands[favBands.length - 1].pl == null ? null : favBands[0].pl - favBands[favBands.length - 1].pl,
        dog,
        close: favBands[0].pl,
        beyond: favBands[favBands.length - 1].pl,
        fav: favWin,
      };
    map._boardRank = out;
    return out;
  }

  function countValue(side, mode) {
    if (!side) return 0;
    if (mode === 'start') return side.startCount || 0;
    if (mode === 'pre') return side.preCount || 0;
    return side.count || 0;
  }

  function sideScore(side, name) {
    if (!side || !name) return 0;
    return Math.max(C.sideMatch(side.name, name), C.sideMatch(name, side.name));
  }

  function pairCounts(board, dogName, favName, mode) {
    if (!board || !dogName || !favName) return { dog: 0, fav: 0 };
    let best = null;
    for (const dogSide of board.sides) {
      for (const favSide of board.sides) {
        if (dogSide === favSide) continue;
        const dogHit = sideScore(dogSide, dogName);
        const favHit = sideScore(favSide, favName);
        if (dogHit < 0.5 || favHit < 0.5) continue;
        const score = dogHit + favHit;
        if (!best || score > best.score) {
          best = { score, dog: countValue(dogSide, mode), fav: countValue(favSide, mode) };
        }
      }
    }
    if (best) return { dog: best.dog, fav: best.fav };
    return { dog: 0, fav: 0 };
  }

  function ratingStartMs(game, board) {
    const live = cacheLive(game) || heat.scores.get(game.key) || ((heat.maps.get(game.key) || {}).live) || null;
    if (live && Number.isFinite(live.startMs)) return live.startMs;
    if (Number.isFinite(game.startMs)) return game.startMs;
    if (board && Number.isFinite(board.startMs)) return board.startMs;
    return null;
  }

  function ratingsFrozen(game) {
    if (gameStarted(game)) return true;
    const start = ratingStartMs(game, null);
    return Number.isFinite(start) && Date.now() >= start;
  }

  function gameStarted(game) {
    const live = cacheLive(game) || heat.scores.get(game.key) || ((heat.maps.get(game.key) || {}).live) || null;
    if (live && (live.state === 'in' || live.state === 'post')) return true;
    if (live && live.state === 'pre') return false;
    return Number.isFinite(game.startMs) && Date.now() >= game.startMs;
  }

  function diamondBooks(game) {
    const row = cacheRow(game);
    if (row && Array.isArray(row.pregameBooks) && row.pregameBooks.length) {
      if (!row._preBooks) row._preBooks = hydrateBooks(game, row.pregameBooks);
      return row._preBooks;
    }
    if (!gameStarted(game)) {
      const livePre = heat.gameBooks.get(game.key) || [];
      if (livePre.length) heat.clientPregameBooks.set(game.key, livePre.map((b) => ({ ...b })));
      return livePre;
    }
    return heat.clientPregameBooks.get(game.key) || [];
  }

  function ratingBooks(game) {
    return diamondBooks(game);
  }

  function pregameMap(game) {
    const stamp = (heat.bookCache && heat.bookCache.updatedAt) || '';
    if (heat.pregameAt !== stamp) {
      heat.pregameMaps = new Map();
      heat.pregameAt = stamp;
    }
    if (heat.pregameMaps.has(game.key)) return heat.pregameMaps.get(game.key);
    const row = cacheRow(game);
    if (!gameStarted(game) && (!row || !Array.isArray(row.pregameBooks) || !row.pregameBooks.length)) {
      const existing = heat.maps.get(game.key);
      if (existing && !existing.error && (!existing.live || (existing.live.state === 'pre' && !(existing.live.away > 0) && !(existing.live.home > 0)))) {
        heat.pregameMaps.set(game.key, existing);
        return existing;
      }
    }
    const books = ratingBooks(game);
    if (!books.length) {
      heat.pregameMaps.set(game.key, null);
      return null;
    }
    try {
      const map = buildMap(game, books, null);
      heat.pregameMaps.set(game.key, map);
      return map;
    } catch {
      heat.pregameMaps.set(game.key, null);
      return null;
    }
  }

  function pickSide(dogScore, favScore) {
    return dogScore > favScore ? 'DOG' : 'FAV';
  }

  function pingLead(lead, trail) {
    if (!(lead > trail)) return 0;
    if (trail <= 0 || lead >= trail * 2) return 1;
    return 0.7;
  }

  function outOfTen(score) {
    return Math.max(0, Math.min(10, Math.round((Number(score) || 0) * 10)));
  }

  function heatScores(rank, map) {
    if (!rank || !Number.isFinite(rank.dog)) return null;
    const dog = rank.dog;
    const fav = Number.isFinite(rank.fav) ? rank.fav : 0;
    const span = Math.abs(dog) + Math.abs(fav);
    if (!(span > 0) || dog === fav) return { dogScore: 0, favScore: 0 };
    const mapPeak = (map && Number.isFinite(map.peak) && map.peak > 0) ? map.peak : 0;
    if (dog > fav) {
      const close = rank.close;
      const beyond = rank.beyond;
      const steep = Number.isFinite(close) && Number.isFinite(beyond) && dog > close && close > beyond;
      if (!steep) return { dogScore: Math.min(0.6, (dog - fav) / span), favScore: 0 };
      const peak = Math.max(Math.abs(dog), Math.abs(close), Math.abs(beyond), mapPeak, 1);
      const liftShare = Math.min(1, (dog - close) / peak);
      const steepShare = Math.min(1, (close - beyond) / peak / 0.18);
      return { dogScore: Math.min(1, 0.4 * liftShare + 0.6 * steepShare), favScore: 0 };
    }
    const close = rank.close;
    const beyond = rank.beyond;
    const steep = Number.isFinite(close) && Number.isFinite(beyond) && beyond > close && close > dog;
    if (!steep) {
      const coverOnly = Number.isFinite(close) && Number.isFinite(beyond) && beyond > 0 && close < 0 && dog < 0;
      if (coverOnly) {
        const peak = Math.max(Math.abs(beyond), Math.abs(close), Math.abs(dog), mapPeak, 1);
        const coverGap = Math.min(1, (beyond - Math.max(close, dog)) / peak / 0.85);
        const bothRed = Math.min(1, Math.min(Math.abs(close), Math.abs(dog)) / peak / 0.45);
        return { dogScore: 0, favScore: Math.min(0.8, 0.5 * coverGap + 0.3 * bothRed) };
      }
      return { dogScore: 0, favScore: Math.min(0.5, (fav - dog) / span) };
    }
    const peak = Math.max(Math.abs(beyond), Math.abs(close), Math.abs(dog), mapPeak, 1);
    const coverShare = Math.min(1, (beyond - close) / peak / 0.35);
    const dogShare = Math.min(1, (close - dog) / peak / 0.5);
    return { dogScore: 0, favScore: Math.min(1, 0.6 * coverShare + 0.4 * dogShare) };
  }

  function pregameHeatRank(game) {
    const map = pregameMap(game);
    const rank = boardRank(map);
    return rank && Number.isFinite(rank.dog) ? heatScores(rank, map) : null;
  }

  function badgeRow(cells, badge) {
    if (!Array.isArray(cells)) return -1;
    for (let i = 0; i < cells.length; i += 1) {
      const row = cells[i] || [];
      for (let j = 0; j < row.length; j += 1) {
        const text = row[j] && row[j].badge;
        if (text && text.includes(badge)) return i;
      }
    }
    return -1;
  }

  function topBottomAligned(map, side) {
    const cells = map && map.cells;
    if (!cells || cells.length < 3) return false;
    const bestPl = map.best && Number.isFinite(map.best.pl) ? map.best.pl : null;
    const worstPl = map.worst && Number.isFinite(map.worst.pl) ? map.worst.pl : null;
    if (bestPl == null || worstPl == null || !(bestPl > 0) || !(worstPl < 0)) return false;
    const bestR = badgeRow(cells, "BOOK'S BEST");
    const worstR = badgeRow(cells, "BOOK'S WORST");
    const last = cells.length - 1;
    if (side === 'FAV') return bestR === 0 && worstR === last;
    if (side === 'DOG') return worstR === 0 && bestR === last;
    return false;
  }

  function favCoverAligned(map, rank) {
    const cells = map && map.cells;
    if (!cells || cells.length < 3 || !rank) return false;
    const bestPl = map.best && Number.isFinite(map.best.pl) ? map.best.pl : null;
    const worstPl = map.worst && Number.isFinite(map.worst.pl) ? map.worst.pl : null;
    if (bestPl == null || worstPl == null || !(bestPl > 0) || !(worstPl < 0)) return false;
    const bestR = badgeRow(cells, "BOOK'S BEST");
    const worstR = badgeRow(cells, "BOOK'S WORST");
    return bestR === 0 && worstR > 0
      && Number.isFinite(rank.beyond) && rank.beyond > 0
      && Number.isFinite(rank.close) && rank.close < 0
      && Number.isFinite(rank.dog) && rank.dog < 0;
  }

  function capHeatScore(score, map, side, rank) {
    if (score == null) return score;
    if (topBottomAligned(map, side)) return score;
    if (side === 'FAV' && favCoverAligned(map, rank)) return Math.min(score, 8);
    return Math.min(score, 6);
  }

  function rateGames(games) {
    const ratings = new Map();
    for (const game of games) {
      const map = pregameMap(game);
      const rank = boardRank(map);
      const board = boardCounts(game);
      const frozen = ratingsFrozen(game);
      const startMs = ratingStartMs(game, board);
      const mode = frozen ? 'start' : 'live';
      if (frozen && board && Number.isFinite(startMs) && startMs !== board.startMs) {
        for (const side of board.sides) side.startCount = 0;
        for (const alert of game.alerts || []) {
          if (!alert.take || !(Date.parse(alert.ts) <= startMs)) continue;
          const label = String(alert.team || '').toLowerCase();
          const side = board.sides.find((row) => row.name.toLowerCase() === label)
            || board.sides.find((row) => sideScore(row, alert.team) >= 0.5);
          if (side) side.startCount += 1;
        }
      }
      const paired = map && map.fav ? pairCounts(board, map.fav.dog, map.fav.name, mode) : { dog: 0, fav: 0 };
      const dogCount = paired.dog;
      const favCount = paired.fav;
      const total = dogCount + favCount;
      const dogDisp = pingLead(dogCount, favCount);
      const favDisp = pingLead(favCount, dogCount);
      const counted = total > 0;
      const heatScorePair = rank && Number.isFinite(rank.dog) ? heatScores(rank, map) : null;
      const heatReady = !!(heatScorePair && (heatScorePair.dogScore > 0 || heatScorePair.favScore > 0));
      const heatSide = heatReady ? pickSide(heatScorePair.dogScore, heatScorePair.favScore) : '';
      const rawHeat = heatReady ? outOfTen(heatSide === 'DOG' ? heatScorePair.dogScore : heatScorePair.favScore) : null;
      const heatScore = capHeatScore(rawHeat, map, heatSide, rank);
      const countSide = counted ? pickSide(dogDisp, favDisp) : '';
      const countScore = countSide === 'DOG' ? dogDisp : favDisp;
      if (!heatReady && !counted) continue;
      ratings.set(game.key, {
        heatSide,
        heatScore: heatScore,
        countSide,
        countScore: counted ? outOfTen(countScore) : null,
        favCount,
        dogCount,
        dog: heatReady ? (heatScorePair.dogScore + dogDisp) / 2 : dogDisp,
        fav: heatReady ? (heatScorePair.favScore + favDisp) / 2 : favDisp,
      });
    }
    heat.ratings = ratings;
  }

  function ratingChip(kind, side, score) {
    if (!side || score == null) return '';
    return `<span class="heat-rate ${side === 'DOG' ? 'dog' : 'fav'}"><small>${kind}</small>${side} ${score}/10</span>`;
  }

  function ratingHtml(game) {
    const rating = heat.ratings.get(game.key);
    if (!rating) return '';
    const chips = [
      ratingChip('Pings', rating.countSide, rating.countScore),
      ratingChip('Heat map', rating.heatSide, rating.heatScore),
    ].filter(Boolean).join('');
    return chips ? `<span class="heat-rates">${chips}</span>` : '';
  }

  const TWO_WORD_NICKS = new Set([
    'maple leafs', 'blue jackets', 'red wings', 'golden knights', 'trail blazers',
    'white sox', 'red sox', 'blue jays',
  ]);

  function sideNick(name, sport) {
    const label = pretty(String(name || '').replace(/\s+/g, ' ').trim());
    const parts = label.split(' ').filter(Boolean);
    if (parts.length < 2) return label;
    const key = sportKey(sport);
    if (key === 'NCAAF' || key === 'NCAAB' || key === 'SOCCER') return label;
    const tail = parts.slice(-2).join(' ');
    if (TWO_WORD_NICKS.has(tail.toLowerCase())) return tail;
    const nick = parts[parts.length - 1];
    return nick.length <= 2 ? label : nick;
  }

  function pickMarket(game) {
    return moneylineSport(game.sport) ? 'ML' : 'SPREAD';
  }

  function mlEdge(game) {
    if (moneylineSport(game.sport)) return null;
    const map = pregameMap(game);
    const fav = map && map.fav;
    if (!fav || !fav.name || !fav.dog || !Array.isArray(map.scores)) return null;
    if (map._mlEdge !== undefined) return map._mlEdge;
    const line = Number.isFinite(fav.line) ? Math.abs(fav.line) : null;
    if (!Number.isFinite(line) || line > 3) {
      map._mlEdge = null;
      return null;
    }
    const favHome = fav.side === 'home';
    const scores = map.scores;
    let fP = 0, fPlP = 0, fPl = 0, fN = 0;
    let dP = 0, dPlP = 0, dPl = 0, dN = 0;
    for (let i = 0; i < scores.length; i += 1) {
      const s = scores[i];
      const p = Number.isFinite(s.pre) ? s.pre : (s.p || 0);
      const m = favHome ? s.marginHome : -s.marginHome;
      if (m > 0) { fN += 1; fP += p; fPlP += s.pl * p; fPl += s.pl; }
      else if (m < 0) { dN += 1; dP += p; dPlP += s.pl * p; dPl += s.pl; }
    }
    const favPl = fN ? (fP ? fPlP / fP : fPl / fN) : null;
    const dogPl = dN ? (dP ? dPlP / dP : dPl / dN) : null;
    if (!Number.isFinite(favPl) || !Number.isFinite(dogPl)) {
      map._mlEdge = null;
      return null;
    }
    const gap = favPl - dogPl;
    const out = gap < 375000 ? null : { side: 'FAV', name: fav.name, gap };
    map._mlEdge = out;
    return out;
  }

  function isRecommendedGame(game) {
    if (!game || staleFinal(game)) return false;
    const rating = heat.ratings.get(game.key);
    if (!rating || !rating.countSide || rating.countScore == null || rating.countScore < 7) return false;
    const map = pregameMap(game);
    const fav = map && map.fav;
    if (!fav || !fav.name || !fav.dog) return false;
    const side = rating.countSide;
    if (rating.heatSide === side && rating.heatScore != null && rating.heatScore >= 7) return true;
    const edge = mlEdge(game);
    if (edge && edge.side === side) return true;
    return false;
  }

  function ratingPairs(side) {
    const rows = [];
    const now = Date.now();
    for (const game of visibleGames()) {
      if (staleFinal(game)) continue;
      if (heat.diamondSport !== 'all' && sportKey(game.sport) !== heat.diamondSport) continue;
      const rating = heat.ratings.get(game.key);
      const map = pregameMap(game);
      const fav = map && map.fav;
      if (!fav || !fav.name || !fav.dog) continue;
      const market = pickMarket(game);
      const live = gameLive(game);
      const final = gameFinal(game) ? 1 : 0;
      const clock = live && live.state === 'in'
        ? now
        : (live && Number.isFinite(live.startMs) ? live.startMs : gameClock(game));
      const dist = Math.abs(clock - now);
      if (rating && rating.countSide === side && rating.heatSide === side && rating.countScore != null && rating.heatScore != null && rating.countScore >= 7 && rating.heatScore >= 7) {
        rows.push({
          name: `${sideNick(side === 'DOG' ? fav.dog : fav.name, game.sport)} ${market}`,
          when: rateWhen(game),
          countScore: rating.countScore,
          heatScore: rating.heatScore,
          rank: Math.min(rating.countScore, rating.heatScore) * 20 + rating.countScore + rating.heatScore,
          final,
          clock,
          dist,
        });
      }
      const edge = mlEdge(game);
      if (!edge || edge.side !== side) continue;
      if (!rating || rating.countSide !== side || rating.countScore == null || rating.countScore < 7) continue;
      const label = `${sideNick(edge.name, game.sport)} ML`;
      if (rows.some((row) => row.name === label)) continue;
      rows.push({
        name: label,
        when: rateWhen(game),
        countScore: rating.countScore,
        heatScore: rating.heatScore,
        rank: 200 + rating.countScore + (rating.heatScore || 0) + edge.gap / 100000,
        final,
        clock,
        dist,
      });
    }
    return rows.sort((a, b) => a.final - b.final || a.dist - b.dist || a.clock - b.clock || b.rank - a.rank || a.name.localeCompare(b.name));
  }

  function ratingListHtml(side) {
    const rows = ratingPairs(side);
    if (!rows.length) return '';
    const label = side === 'DOG' ? 'Pings and heat map both dog' : 'Pings and heat map both favorite';
    return `<ul class="diamond-rates ${side === 'DOG' ? 'dog' : 'fav'}" aria-label="${label}">${rows.map((row) => `<li>${row.when ? `<em class="${row.when === 'LIVE' ? 'live' : row.when === 'FINAL' ? 'final' : ''}">${esc(row.when)}</em> ` : ''}<b>${esc(row.name)}</b>${row.countScore == null ? '' : ` <span>${side} ${row.countScore}/10</span>`}${row.heatScore == null ? '' : ` <span>${side} ${row.heatScore}/10</span>`}</li>`).join('')}</ul>`;
  }

  function rateWhen(game) {
    const live = cacheLive(game) || ((heat.maps.get(game.key) || {}).live) || heat.scores.get(game.key) || null;
    if (live && live.state === 'post') return 'FINAL';
    if (live && live.state === 'in') return 'LIVE';
    const start = live && Number.isFinite(live.startMs) ? live.startMs : game.startMs;
    if (Number.isFinite(start) && Date.now() >= start) return 'LIVE';
    return startText(game, live);
  }

  function gameLive(game) {
    return heat.scores.get(game.key) || cacheLive(game) || ((heat.maps.get(game.key) || {}).live) || null;
  }

  function gameFinal(game) {
    const live = gameLive(game);
    return !!(live && live.state === 'post');
  }

  function collegeGameOk(game) {
    if (sportKey(game.sport) !== 'NCAAB') return true;
    const day = gameDay(game);
    if (!day || day !== slateDate(Date.now())) return false;
    const live = gameLive(game);
    if (!live || live.awayActive == null || live.homeActive == null) return false;
    return live.awayActive !== false && live.homeActive !== false;
  }

  function staleFinal(game) {
    const day = gameDay(game);
    if (!day || !(day < slateDate(Date.now()))) return false;
    if (gameFinal(game)) return true;
    const live = gameLive(game);
    if (live && live.state === 'in') return false;
    const end = finishMs(game);
    return !Number.isFinite(end) || Date.now() >= end + 2 * 3600000;
  }

  function futureSlate(game) {
    const day = gameDay(game);
    return !!(day && day > slateDate(Date.now()));
  }

  function hasTakePing(game) {
    return !!(game && Array.isArray(game.alerts) && game.alerts.some((alert) => alert && alert.take));
  }

  function soccerQualifies(game) {
    const map = heat.maps.get(game.key);
    if (!map || map.error) return false;
    if (hasTakePing(game)) return true;
    const row = cacheRow(game);
    if (row && Array.isArray(row.pregameBooks) && row.pregameBooks.length) {
      const pre = pregameMap(game);
      return !!(pre && !pre.error && peakSquare(pre) >= SOCCER_SQUARE);
    }
    if (gameStarted(game)) return false;
    const live = gameLive(game);
    if (!live && !Number.isFinite(game.startMs)) return false;
    return peakSquare(map) >= SOCCER_SQUARE;
  }

  function visibleGames() {
    const games = heat.games.filter((game) => {
      if (futureSlate(game) || !collegeGameOk(game)) return false;
      if (!soccerSport(game.sport)) return true;
      return soccerQualifies(game);
    });
    const now = Date.now();
    const finalsLast = (a, b) => Number(gameFinal(a)) - Number(gameFinal(b));
    if (heat.sort === 'volume') {
      return games.sort((a, b) => finalsLast(a, b) || ((heat.maps.get(b.key) || {}).dollars || 0) - ((heat.maps.get(a.key) || {}).dollars || 0) || gameClock(a) - gameClock(b));
    }
    if (heat.sort === 'dog' || heat.sort === 'fav') {
      const want = heat.sort === 'fav' ? 'FAV' : 'DOG';
      const rawKey = heat.sort === 'fav' ? 'favScore' : 'dogScore';
      return games.sort((a, b) => {
        const done = finalsLast(a, b);
        if (done) return done;
        const ra = heat.ratings.get(a.key);
        const rb = heat.ratings.get(b.key);
        const sa = ra && ra.heatSide === want && ra.heatScore != null ? ra.heatScore : -1;
        const sb = rb && rb.heatSide === want && rb.heatScore != null ? rb.heatScore : -1;
        if (sb !== sa) return sb - sa;
        const vol = ((heat.maps.get(b.key) || {}).dollars || 0) - ((heat.maps.get(a.key) || {}).dollars || 0);
        if (vol) return vol;
        const left = pregameHeatRank(a);
        const right = pregameHeatRank(b);
        const leftRaw = left && Number.isFinite(left[rawKey]) ? left[rawKey] : -1;
        const rightRaw = right && Number.isFinite(right[rawKey]) ? right[rawKey] : -1;
        if (rightRaw !== leftRaw) return rightRaw - leftRaw;
        return Math.abs(gameClock(a) - now) - Math.abs(gameClock(b) - now);
      });
    }
    if (heat.sort === 'aiDog' || heat.sort === 'aiFav') {
      const want = heat.sort === 'aiFav' ? 'FAV' : 'DOG';
      const aiScore = (game) => {
        const ai = heat.aiCache && heat.aiCache.games && heat.aiCache.games[game.key];
        if (!ai || aiPickRole(game) !== want) return -1;
        return Number(ai.confidence) || 0;
      };
      if (heat.aiClose) {
        return games.sort((a, b) => {
          const done = finalsLast(a, b);
          if (done) return done;
          const ma = aiPickRole(a) === want ? 0 : 1;
          const mb = aiPickRole(b) === want ? 0 : 1;
          if (ma !== mb) return ma - mb;
          const dt = Math.abs(gameClock(a) - now) - Math.abs(gameClock(b) - now) || gameClock(a) - gameClock(b);
          if (dt) return dt;
          const sa = aiScore(a);
          const sb = aiScore(b);
          if (sb !== sa) return sb - sa;
          return ((heat.maps.get(b.key) || {}).dollars || 0) - ((heat.maps.get(a.key) || {}).dollars || 0);
        });
      }
      return games.sort((a, b) => {
        const done = finalsLast(a, b);
        if (done) return done;
        const sa = aiScore(a);
        const sb = aiScore(b);
        if (sb !== sa) return sb - sa;
        const vol = ((heat.maps.get(b.key) || {}).dollars || 0) - ((heat.maps.get(a.key) || {}).dollars || 0);
        if (vol) return vol;
        const ra = heat.ratings.get(a.key);
        const rb = heat.ratings.get(b.key);
        const ha = ra && ra.heatSide === want && ra.heatScore != null ? ra.heatScore : -1;
        const hb = rb && rb.heatSide === want && rb.heatScore != null ? rb.heatScore : -1;
        if (hb !== ha) return hb - ha;
        return Math.abs(gameClock(a) - now) - Math.abs(gameClock(b) - now);
      });
    }
    if (heat.sort === 'favPings' || heat.sort === 'dogPings') {
      const want = heat.sort === 'favPings' ? 'FAV' : 'DOG';
      const pingStat = (game) => {
        const r = heat.ratings.get(game.key);
        if (!r) return { score: -1, lead: Number.NEGATIVE_INFINITY, mine: 0 };
        const mine = want === 'FAV' ? (r.favCount || 0) : (r.dogCount || 0);
        const other = want === 'FAV' ? (r.dogCount || 0) : (r.favCount || 0);
        const score = r.countSide === want && r.countScore != null ? r.countScore : -1;
        return { score, lead: mine - other, mine };
      };
      return games.sort((a, b) => {
        const done = finalsLast(a, b);
        if (done) return done;
        const pa = pingStat(a);
        const pb = pingStat(b);
        if (pb.score !== pa.score) return pb.score - pa.score;
        if (pb.lead !== pa.lead) return pb.lead - pa.lead;
        if (pb.mine !== pa.mine) return pb.mine - pa.mine;
        return Math.abs(gameClock(a) - now) - Math.abs(gameClock(b) - now);
      });
    }
    return games.sort((a, b) => finalsLast(a, b) || Math.abs(gameClock(a) - now) - Math.abs(gameClock(b) - now) || gameClock(a) - gameClock(b));
  }

  function tileSports() {
    const order = ['NFL', 'NCAAF', 'NBA', 'WNBA', 'NCAAB', 'NHL', 'MLB', 'SOCCER'];
    const sports = [...new Set(listedGames().map((game) => sportKey(game.sport)).filter(Boolean))];
    return sports.sort((a, b) => {
      const ai = order.indexOf(a);
      const bi = order.indexOf(b);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || a.localeCompare(b);
    });
  }

  function listedGames() {
    return visibleGames().filter((game) => !staleFinal(game));
  }

  function tileGames() {
    let games = listedGames();
    if (heat.aiClose && (heat.sort === 'aiFav' || heat.sort === 'aiDog') && heat.aiCache && heat.aiCache.games) {
      const want = heat.sort === 'aiFav' ? 'FAV' : 'DOG';
      games = games.filter((game) => aiPickRole(game) === want);
    }
    if (heat.onlyRecs) games = games.filter(isRecommendedGame);
    if (heat.heatSport === 'all') return games;
    return games.filter((game) => sportKey(game.sport) === heat.heatSport);
  }

  function bindHeatSearch() {
    if (searchBound) return;
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        heat.query = searchInput.value;
        applySearchFilter();
      });
      searchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && heat.query) {
          searchInput.value = '';
          heat.query = '';
          applySearchFilter();
        }
      });
      searchBound = true;
    }
    if (searchClear) {
      searchClear.addEventListener('click', () => {
        heat.query = '';
        if (searchInput) {
          searchInput.value = '';
          searchInput.focus({ preventScroll: true });
        }
        applySearchFilter();
      });
    }
  }

  function ensureHeatSearch() {
    if (!sortBar) return;
    if (!searchInput) searchInput = document.getElementById('heatSearch');
    if (!searchClear) searchClear = document.getElementById('heatSearchClear');
    if (!searchInput && typeof document.createElement === 'function') {
      let tools = sortBar.querySelector('.heat-tools');
      if (!tools) {
        tools = document.createElement('div');
        tools.className = 'heat-tools';
        sortBar.appendChild(tools);
      }
      const wrap = document.createElement('div');
      wrap.className = 'heat-search';
      searchInput = document.createElement('input');
      searchInput.id = 'heatSearch';
      searchInput.type = 'text';
      searchInput.placeholder = 'Search team…';
      searchInput.setAttribute('autocomplete', 'off');
      searchInput.setAttribute('spellcheck', 'false');
      searchInput.setAttribute('aria-label', 'Search heat maps');
      searchClear = document.createElement('button');
      searchClear.type = 'button';
      searchClear.id = 'heatSearchClear';
      searchClear.className = 'heat-search-clear';
      searchClear.setAttribute('aria-label', 'Clear search');
      searchClear.hidden = true;
      searchClear.textContent = '×';
      wrap.appendChild(searchInput);
      wrap.appendChild(searchClear);
      const sports = tools.querySelector('.heat-sports');
      if (sports && typeof tools.insertBefore === 'function') tools.insertBefore(wrap, sports);
      else tools.appendChild(wrap);
    }
    bindHeatSearch();
  }

  const SORT_BUTTONS = [
    ['close', 'Closest to Game'],
    ['volume', 'Highest Volume'],
    ['favPings', 'Fav Pings'],
    ['dogPings', 'Dog Pings'],
    ['fav', 'Fav Heat Map'],
    ['dog', 'Dog Heat Map'],
    ['aiFav', 'AI Fav'],
    ['aiDog', 'AI Dog'],
  ];

  function sortButtonActive(key) {
    return heat.sort === key || (heat.aiClose && key === 'close' && (heat.sort === 'aiFav' || heat.sort === 'aiDog'));
  }

  function ensureSortButtons() {
    if (!sortBar || typeof document.createElement !== 'function') return;
    const tools = sortBar.querySelector('.heat-tools');
    const existing = new Map();
    for (const btn of sortBar.querySelectorAll('[data-sort]')) {
      const key = (btn.dataset && btn.dataset.sort) || (typeof btn.getAttribute === 'function' ? btn.getAttribute('data-sort') : '');
      if (key) existing.set(key, btn);
    }
    for (const [key, label] of SORT_BUTTONS) {
      let btn = existing.get(key);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chip';
        if (btn.dataset) btn.dataset.sort = key;
        if (typeof btn.setAttribute === 'function') btn.setAttribute('data-sort', key);
      }
      if (btn.textContent !== label) btn.textContent = label;
      if (btn.classList && typeof btn.classList.toggle === 'function') btn.classList.toggle('on', sortButtonActive(key));
      if (tools && typeof sortBar.insertBefore === 'function') sortBar.insertBefore(btn, tools);
      else if (typeof sortBar.appendChild === 'function') sortBar.appendChild(btn);
    }
    let recBtn = sortBar.querySelector('[data-heat-recs]');
    if (!recBtn) {
      recBtn = document.createElement('button');
      recBtn.type = 'button';
      recBtn.className = 'chip rec-chip';
      if (recBtn.dataset) recBtn.dataset.heatRecs = '1';
      if (typeof recBtn.setAttribute === 'function') recBtn.setAttribute('data-heat-recs', '1');
    }
    const recCount = listedGames().filter(isRecommendedGame).length;
    const recLabel = recCount > 0 ? `Recommendations (${recCount})` : 'Recommendations';
    if (recBtn.textContent !== recLabel) recBtn.textContent = recLabel;
    if (recBtn.classList && typeof recBtn.classList.toggle === 'function') recBtn.classList.toggle('on', heat.onlyRecs);
    if (typeof recBtn.setAttribute === 'function') recBtn.setAttribute('aria-pressed', heat.onlyRecs ? 'true' : 'false');
    if (tools && typeof sortBar.insertBefore === 'function') sortBar.insertBefore(recBtn, tools);
    else if (typeof sortBar.appendChild === 'function') sortBar.appendChild(recBtn);
  }

  function renderHeatSports() {
    if (!sortBar) return;
    ensureSortButtons();
    ensureHeatSearch();
    let tools = sortBar.querySelector('.heat-tools');
    let bar = sortBar.querySelector('.heat-sports');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'heat-sports';
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', 'Heat map sports');
      if (tools) tools.appendChild(bar);
      else sortBar.appendChild(bar);
    }
    const sports = tileSports();
    if (heat.heatSport !== 'all' && !sports.includes(heat.heatSport)) heat.heatSport = 'all';
    const html = sports.map((sport) => `<button type="button" class="chip${heat.heatSport === sport ? ' on' : ''}" data-sport="${esc(sport)}" data-heat-sport="${esc(sport)}">${esc(sport)}</button>`).join('');
    if (html === lastSportsHtml) return;
    lastSportsHtml = html;
    bar.innerHTML = html;
  }

  function scoreboardFetchUrls(sport, date) {
    const url = C.scoreboardUrl(sport, date);
    if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
      return [`${location.origin}/proxy/espn?u=${encodeURIComponent(url)}`];
    }
    // GitHub Pages can read site.web.api.espn.com; site.api.espn.com often fails to fetch.
    const web = url.replace('https://site.api.espn.com/', 'https://site.web.api.espn.com/');
    return web === url ? [url] : [web, url];
  }

  const DIAMOND = { mid: 500, step: 220 };

  function bookMoney(n) {
    const v = Number(n) || 0;
    const sign = v > 0 ? '+' : v < 0 ? '−' : '';
    const abs = Math.abs(v);
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
    if (abs >= 1000) return `${sign}$${Math.round(abs / 1000)}K`;
    return `${sign}$${Math.round(abs)}`;
  }

  function bookCash(n) {
    return bookMoney(n).replace(/^\+/, '');
  }

  function sportKey(sport) {
    return sport === 'MLS' ? 'SOCCER' : sport;
  }

  function sportName(sport) {
    return ({
      SOCCER: 'Soccer',
      NCAAF: 'College Football',
      NBA: 'NBA',
      NFL: 'NFL',
      NHL: 'NHL',
      NCAAB: 'College Basketball',
      MLB: 'MLB',
      WNBA: 'WNBA',
    })[sport] || sport;
  }

  function mainSpreadStrike(game, books) {
    const rows = books.filter((b) => b.kind === 'spread' && Number.isFinite(b.strike));
    if (!rows.length) return null;
    const label = spreadLabel(game);
    const hit = String(label || '').match(/([+-]?\d+(?:\.\d+)?)\s*$/);
    const want = hit ? Math.abs(Number(hit[1])) : null;
    if (Number.isFinite(want) && rows.some((b) => Math.abs(Math.abs(b.strike) - want) < 0.01)) return want;
    const book = mainLine(books, 'spread');
    return book && Number.isFinite(book.strike) ? Math.abs(book.strike) : null;
  }

  function bookMarkets(game) {
    const books = diamondBooks(game);
    if (!books.length) return null;
    const ml = books.filter((b) => b.kind === 'ml');
    const spreadAt = mainSpreadStrike(game, books);
    const spread = Number.isFinite(spreadAt)
      ? books.filter((b) => b.kind === 'spread' && Number.isFinite(b.strike) && Math.abs(Math.abs(b.strike) - spreadAt) < 0.01)
      : [];
    const totalBook = game.sport === 'NFL' || game.sport === 'NCAAF' ? referenceTotalBook(books) : mainTotalBook(books);
    const total = totalBook
      ? books.filter((b) => b.kind === 'total' && Number.isFinite(b.strike) && Math.abs(b.strike - totalBook.strike) < 0.01)
      : [];
    const used = [...ml, ...spread, ...total];
    if (!used.length) return null;
    return { books, ml, spread, total, used };
  }

  function worstRemaining(game) {
    const map = pregameMap(game);
    const live = gameLive(game);
    if (live && live.state === 'post') return null;
    const names = (map && map.names) || halves(game.matchup) || { away: game.matchup, home: '' };
    const label = `${(live && live.awayAbbr) || pretty(names.away)}–${(live && live.homeAbbr) || pretty(names.home)}`;
    if (map && map.worst && Number.isFinite(map.worst.pl)) {
      return {
        key: game.key,
        sport: sportKey(game.sport),
        label,
        scenario: bucketLabel(map, map.worst),
        pl: map.worst.pl,
      };
    }
    const books = diamondBooks(game);
    if (!books.length) return null;
    const scores = chanceModel(game, books, names, null).filter((score) => score.p > 0);
    if (!scores.length) return null;
    let worst = null;
    for (const score of scores) {
      const pl = books.reduce((n, book) => n + settle(book, score, game.sport), 0);
      if (!worst || pl < worst.pl - 0.5 || (Math.abs(pl - worst.pl) < 0.5 && score.p > worst.p)) {
        worst = { ...score, pl };
      }
    }
    if (!worst) return null;
    return {
      key: game.key,
      sport: sportKey(game.sport),
      label,
      scenario: '',
      pl: worst.pl,
    };
  }

  function settledBooks(game) {
    const live = gameLive(game);
    const markets = bookMarkets(game);
    if (!markets || !live || live.state !== 'post' || live.away == null || live.home == null) return null;
    const score = {
      away: Number(live.away),
      home: Number(live.home),
      total: Number(live.away) + Number(live.home),
      marginHome: Number(live.home) - Number(live.away),
    };
    const sum = (rows) => rows.reduce((n, b) => n + settle(b, score, game.sport), 0);
    const handle = (rows) => rows.reduce((n, b) => n + (Number(b.dollars) || 0), 0);
    const moneylineResult = markets.ml.length ? sum(markets.ml) : null;
    const spreadResult = markets.spread.length ? sum(markets.spread) : null;
    const totalResult = markets.total.length ? sum(markets.total) : null;
    const used = markets.used;
    const names = halves(game.matchup) || { away: game.matchup, home: '' };
    return {
      key: game.key,
      sport: sportKey(game.sport),
      result: (moneylineResult || 0) + (spreadResult || 0) + (totalResult || 0),
      handle: handle(used),
      moneylineResult,
      spreadResult,
      totalResult,
      score,
      live,
      label: `${live.awayAbbr || pretty(names.away)}–${live.homeAbbr || pretty(names.home)}`,
      teams: [
        { name: pretty(names.away), abbr: live.awayAbbr || pretty(names.away), logo: live.awayLogo || '' },
        { name: pretty(names.home), abbr: live.homeAbbr || pretty(names.home), logo: live.homeLogo || '' },
      ],
    };
  }

  function diamondPoints(rows) {
    const maxHandle = Math.max(1, ...rows.map((row) => row.handle));
    const maxAbs = Math.max(0.001, ...rows.map((row) => Math.abs(row.result)));
    const points = rows.map((row) => {
      const share = Math.abs(row.result) / maxAbs;
      const money = 2 * Math.sqrt(row.handle / maxHandle) - 1;
      const signed = Math.sign(row.result) * Math.sqrt(share);
      const x = DIAMOND.mid + (money - signed) * DIAMOND.step;
      const y = DIAMOND.mid - (money + signed) * DIAMOND.step;
      const size = Math.round(44 + 36 * share);
      const teams = Math.max(1, row.teams.length);
      return {
        ...row,
        x, y, cx: x, cy: y, size, share,
        text: bookMoney(row.result),
        w: Math.max(teams * size + (teams - 1) * 4, 124) + 12,
        h: size + 52,
      };
    });
    for (let pass = 0; pass < 120; pass += 1) {
      let moved = false;
      for (let i = 0; i < points.length; i += 1) {
        for (let j = i + 1; j < points.length; j += 1) {
          const a = points[i];
          const b = points[j];
          const dx = b.cx - a.cx;
          const dy = b.cy - a.cy;
          const overlapX = (a.w + b.w) / 2 - Math.abs(dx);
          const overlapY = (a.h + b.h) / 2 - Math.abs(dy);
          if (overlapX <= 0 || overlapY <= 0) continue;
          moved = true;
          if (overlapX < overlapY) {
            const dir = dx === 0 ? (j % 2 ? 1 : -1) : Math.sign(dx);
            a.cx -= dir * overlapX / 2;
            b.cx += dir * overlapX / 2;
          } else {
            const dir = dy === 0 ? (j % 2 ? 1 : -1) : Math.sign(dy);
            a.cy -= dir * overlapY / 2;
            b.cy += dir * overlapY / 2;
          }
        }
      }
      for (const point of points) {
        const reach = Math.abs(point.cx - DIAMOND.mid) + Math.abs(point.cy - DIAMOND.mid);
        if (reach > 400) {
          point.cx = DIAMOND.mid + (point.cx - DIAMOND.mid) * 400 / reach;
          point.cy = DIAMOND.mid + (point.cy - DIAMOND.mid) * 400 / reach;
        }
      }
      if (!moved) break;
    }
    return points;
  }

  function stampDay(ticker) {
    const hit = String(ticker || '').match(/-(\d{2})([A-Z]{3})(\d{2})/);
    const months = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
    const month = hit && months[hit[2]];
    return month ? `20${hit[1]}-${month}-${hit[3]}` : '';
  }

  function gameDay(game) {
    const live = gameLive(game);
    const start = live && Number.isFinite(live.startMs) ? live.startMs : game.startMs;
    if (Number.isFinite(start)) return slateDate(start);
    return stampDay(game.key);
  }

  function finishMs(game) {
    const live = heat.scores.get(game.key) || ((heat.maps.get(game.key) || {}).live) || null;
    const start = live && Number.isFinite(live.startMs) ? live.startMs : game.startMs;
    if (!Number.isFinite(start)) return null;
    const sport = sportKey(game.sport);
    const hours = sport === 'NFL' || sport === 'NCAAF' ? 4 : sport === 'SOCCER' ? 2.5 : 3;
    return start + hours * 3600000;
  }

  function slateGames(day) {
    return visibleGames().filter((game) => {
      if (gameDay(game) !== day) return false;
      const map = heat.maps.get(game.key);
      return map && !map.error;
    });
  }

  function diamondDay() {
    const today = slateDate(Date.now());
    const yesterday = slateDate(Date.now() - 24 * 3600000);
    const games = slateGames(yesterday);
    if (!games.length) return today;
    const stillActive = games.some((game) => {
      if (gameFinal(game)) return false;
      const live = gameLive(game);
      if (live && live.state === 'in') return true;
      const end = finishMs(game);
      return Number.isFinite(end) && Date.now() < end + 2 * 3600000;
    });
    if (stillActive) return yesterday;
    const finishes = games.map(finishMs).filter(Number.isFinite);
    if (!finishes.length) return today;
    const doneAt = Math.max(...finishes);
    return Date.now() < doneAt + 2 * 3600000 ? yesterday : today;
  }

  function diamondSlateGames() {
    const day = diamondDay();
    return visibleGames().filter((game) => gameDay(game) === day);
  }

  function diamondRows() {
    return diamondSlateGames()
      .map(settledBooks)
      .filter((row) => row && row.handle > 0)
      .sort((a, b) => Math.abs(b.result) - Math.abs(a.result));
  }

  function diamondHtml() {
    const allRows = diamondRows();
    const rows = allRows.filter((row) => heat.diamondSport === 'all' || row.sport === heat.diamondSport);
    const result = rows.reduce((n, row) => n + row.result, 0);
    const worstLeft = diamondSlateGames()
      .filter((game) => heat.diamondSport === 'all' || sportKey(game.sport) === heat.diamondSport)
      .map(worstRemaining)
      .filter(Boolean)
      .sort((a, b) => a.pl - b.pl || a.label.localeCompare(b.label));
    const worst = worstLeft.length ? worstLeft.reduce((n, row) => n + row.pl, 0) : null;
    const bySport = [...new Set(allRows.map((row) => row.sport))].map((sport) => ({
      sport,
      result: allRows.filter((row) => row.sport === sport).reduce((n, row) => n + row.result, 0),
    })).sort((a, b) => b.result - a.result);
    const points = diamondPoints(rows);
    const pick = points.find((row) => row.key === heat.diamondPick) || null;
    const maxAbs = Math.max(0, ...rows.map((row) => Math.abs(row.result)));
    const maxBet = Math.max(0, ...rows.map((row) => row.handle));
    const markers = points.map((point) => {
      const tone = point.result < 0 ? 'var(--diamond-loss)' : 'var(--diamond-win)';
      const span = point.teams.length * point.size + (point.teams.length - 1) * 4;
      const badge = point.text.length * 15 + 26;
      const logos = point.teams.map((team, i) => team.logo
        ? `<image href="${esc(team.logo)}" x="${-span / 2 + i * (point.size + 4)}" y="${-point.size / 2}" width="${point.size}" height="${point.size}"></image>`
        : `<text x="${-span / 2 + i * (point.size + 4) + point.size / 2}" y="6" text-anchor="middle" font-size="18" font-weight="700" fill="var(--text)">${esc(team.abbr)}</text>`).join('');
      const lead = Math.hypot(point.cx - point.x, point.cy - point.y) < 14 ? '' : `<line x1="${point.x}" y1="${point.y}" x2="${point.cx}" y2="${point.cy}" stroke="var(--muted)" stroke-opacity="0.45" stroke-width="1.5"></line><circle cx="${point.x}" cy="${point.y}" r="4" fill="var(--muted)"></circle>`;
      return `${lead}<g class="diamond-point" data-diamond-pick="${esc(point.key)}" role="button" tabindex="0" transform="translate(${point.cx} ${point.cy})" aria-label="${esc(point.label)}: ${esc(point.text)}; ${esc(bookCash(point.handle))} wagered">
        <title>${esc(point.label)}: ${esc(point.text)} · ${esc(bookCash(point.handle))} bet</title>
        ${logos}
        <rect x="${-badge / 2}" y="${-point.size / 2 - 40}" width="${badge}" height="34" rx="8" fill="var(--card)" stroke="${heat.diamondPick === point.key ? 'var(--accent)' : tone}" stroke-width="${heat.diamondPick === point.key ? 4 : 2}"></rect>
        <text y="${-point.size / 2 - 15}" text-anchor="middle" font-size="24" font-weight="700" fill="${tone}">${esc(point.text)}</text>
      </g>`;
    }).join('');
    const detail = pick ? `<div class="diamond-detail">
      <div class="diamond-detail-head">
        <div><h4>${esc(pick.teams[0].name)} vs ${esc(pick.teams[1].name)}</h4><p>${esc(bookCash(pick.handle))} pregame wagered · Final ${pick.score.away}–${pick.score.home}</p></div>
        <button type="button" class="diamond-close" data-diamond-pick="">Close</button>
      </div>
      <div class="diamond-split">
        <div><span>Moneyline</span><b class="${pick.moneylineResult < 0 ? 'down' : 'up'}">${pick.moneylineResult == null ? '—' : bookMoney(pick.moneylineResult)}</b></div>
        <div><span>Spread</span><b class="${pick.spreadResult < 0 ? 'down' : 'up'}">${pick.spreadResult == null ? '—' : bookMoney(pick.spreadResult)}</b></div>
        <div><span>Total</span><b class="${pick.totalResult < 0 ? 'down' : 'up'}">${pick.totalResult == null ? '—' : bookMoney(pick.totalResult)}</b></div>
        <div><span>Book Results</span><b class="${pick.result < 0 ? 'down' : 'up'}">${bookMoney(pick.result)}</b></div>
      </div>
    </div>` : '';
    const pendingLists = `${ratingListHtml('DOG')}${ratingListHtml('FAV')}`;
    return `<section class="diamond-card">
      ${rows.length ? `<div class="diamond-stage">
        <div class="diamond-side diamond-side-left">
          <div class="diamond-summary">
            <button type="button" class="diamond-total ${result < 0 ? 'down' : 'up'}" data-diamond-sport="all" aria-label="Book results ${esc(bookMoney(result))}. Show all sports.">${bookMoney(result)}</button>
            ${worst == null ? '' : `<div class="diamond-worst-wrap">
              <button type="button" class="diamond-worst ${worst < 0 ? 'down' : 'up'}" aria-describedby="diamond-worst-tip">Worst case ${bookMoney(worst)}</button>
              <div class="diamond-worst-tip" id="diamond-worst-tip" role="tooltip">
                <p>Worst result for each unfinished game</p>
                <ul>${worstLeft.map((row) => `<li><span>${esc(row.label)}</span><b>${esc(row.scenario)}</b><strong class="${row.pl < 0 ? 'down' : 'up'}">${bookMoney(row.pl)}</strong></li>`).join('')}</ul>
              </div>
            </div>`}
          </div>
          ${ratingListHtml('DOG')}
        </div>
        <div class="diamond-side diamond-side-right">
          <ul class="diamond-sports-pl">${bySport.map((row) => `<li><button type="button" class="diamond-sport${heat.diamondSport === row.sport ? ' on' : ''}" data-diamond-sport="${esc(row.sport)}">${esc(sportName(row.sport))} <span class="${row.result < 0 ? 'down' : 'up'}">${bookMoney(row.result)}</span></button></li>`).join('')}</ul>
          ${ratingListHtml('FAV')}
        </div>
        <svg viewBox="0 -50 1000 1100" class="diamond-svg" role="group" aria-label="Finished games by money won or lost">
          <path d="M500 60L720 280L500 500L280 280Z" fill="var(--diamond-win)" fill-opacity="0.16"></path>
          <path d="M280 280L500 500L280 720L60 500Z" fill="var(--diamond-win)" fill-opacity="0.07"></path>
          <path d="M720 280L940 500L720 720L500 500Z" fill="var(--diamond-loss)" fill-opacity="0.16"></path>
          <path d="M500 500L720 720L500 940L280 720Z" fill="var(--diamond-loss)" fill-opacity="0.07"></path>
          <path d="M500 60L940 500L500 940L60 500Z" fill="none" stroke="var(--muted)" stroke-width="2"></path>
          <path d="M280 280L720 720M720 280L280 720" stroke="var(--line)" stroke-width="2" stroke-dasharray="8 8"></path>
          <g font-size="26" font-weight="700">
            <text x="500" y="-18" text-anchor="middle" fill="var(--diamond-win)">BIG WINS</text>
            <text x="12" y="640" fill="var(--diamond-win)">SMALL WINS</text>
            <text x="988" y="640" text-anchor="end" fill="var(--diamond-loss)">BIG LOSSES</text>
            <text x="500" y="990" text-anchor="middle" fill="var(--diamond-loss)">SMALL LOSSES</text>
          </g>
          <g font-size="18" fill="var(--muted)">
            <text x="500" y="6" text-anchor="middle">Book won · heavy money</text>
            <text x="12" y="664">up to +${esc(bookCash(maxAbs))}</text>
            <text x="988" y="664" text-anchor="end">up to ${esc(bookCash(maxBet))} bet</text>
            <text x="500" y="1014" text-anchor="middle">Book lost · lighter money</text>
          </g>
          <g font-size="22" font-weight="700" fill="var(--muted)" text-anchor="middle">
            <text transform="translate(236 790) rotate(45)">← Book won more</text>
            <text transform="translate(764 790) rotate(-45)">More money bet →</text>
          </g>
          ${markers}
        </svg>
      </div>
      ${detail}` : `${pendingLists ? `<div class="diamond-pending">${pendingLists}</div>` : ''}<p class="diamond-empty">No finished games have a final score yet.</p>`}
    </section>`;
  }

  function renderDiamond() {
    if (!diamond || !heatVisible()) return;
    const html = diamondHtml();
    if (html === lastDiamondHtml) return;
    const keepTip = !!(diamond.querySelector('.diamond-worst-wrap:focus-within'));
    diamond.innerHTML = html;
    lastDiamondHtml = html;
    if (keepTip) {
      const btn = diamond.querySelector('.diamond-worst');
      if (btn) btn.focus({ preventScroll: true });
    }
  }

  const cardCache = new Map();
  let cardTpl = null;
  let searchEmptyEl = null;

  function applySearchFilter() {
    const raw = String(heat.query || '').trim();
    const q = raw.toLowerCase();
    if (searchClear) searchClear.hidden = !raw;
    if (!grid || !grid.children) return;
    let shown = 0;
    let total = 0;
    for (let i = 0; i < grid.children.length; i += 1) {
      const el = grid.children[i];
      if (!el || el === searchEmptyEl) continue;
      if (!el.dataset || !el.dataset.search) continue;
      total += 1;
      const show = !q || el.dataset.search.includes(q);
      if (el.hidden !== !show) el.hidden = !show;
      if (show) shown += 1;
    }
    if (q && shown === 0 && total > 0 && typeof document.createElement === 'function') {
      if (!searchEmptyEl) {
        searchEmptyEl = document.createElement('div');
        searchEmptyEl.className = 'empty heat-search-empty';
      }
      searchEmptyEl.textContent = `No heat maps matching “${raw}”.`;
      searchEmptyEl.hidden = false;
      if (searchEmptyEl.parentNode !== grid && typeof grid.appendChild === 'function') {
        grid.appendChild(searchEmptyEl);
      }
    } else if (searchEmptyEl) {
      searchEmptyEl.hidden = true;
    }
  }

  function patchGrid(games, emptyHtml) {
    if (!games.length) {
      if (emptyHtml === lastGridHtml) {
        applySearchFilter();
        return;
      }
      lastGridHtml = emptyHtml;
      cardCache.clear();
      searchEmptyEl = null;
      grid.innerHTML = emptyHtml;
      applySearchFilter();
      return;
    }
    const entries = games.map((game) => ({ key: game.key, html: cardHtml(game) }));
    const full = entries.map((e) => e.html).join('');
    if (full === lastGridHtml) {
      applySearchFilter();
      return;
    }
    lastGridHtml = full;
    if (typeof document.createElement !== 'function' || !grid.children || typeof grid.insertBefore !== 'function') {
      grid.innerHTML = full;
      applySearchFilter();
      return;
    }
    if (!cardTpl) cardTpl = document.createElement('div');
    const keep = new Set(entries.map((e) => e.key));
    for (const [key, cached] of cardCache) {
      if (keep.has(key)) continue;
      if (cached.el && cached.el.parentNode === grid) grid.removeChild(cached.el);
      cardCache.delete(key);
    }
    if (grid.children.length === 1 && !grid.children[0].dataset.key && grid.children[0] !== searchEmptyEl) {
      grid.innerHTML = '';
    }
    let cursor = grid.firstChild;
    while (cursor && cursor === searchEmptyEl) cursor = cursor.nextSibling;
    for (const entry of entries) {
      let cached = cardCache.get(entry.key);
      if (!cached || cached.html !== entry.html) {
        cardTpl.innerHTML = entry.html;
        const nextEl = cardTpl.firstElementChild;
        if (!nextEl) continue;
        if (cached && cached.el && cached.el.parentNode === grid) {
          grid.replaceChild(nextEl, cached.el);
          if (cursor === cached.el) cursor = nextEl;
        }
        cached = { html: entry.html, el: nextEl };
        cardCache.set(entry.key, cached);
      }
      if (cursor !== cached.el) {
        grid.insertBefore(cached.el, cursor || searchEmptyEl || null);
      } else {
        cursor = cursor.nextSibling;
        while (cursor && cursor === searchEmptyEl) cursor = cursor.nextSibling;
      }
    }
    applySearchFilter();
  }

  function render(force) {
    if (!grid) return;
    renderBrain();
    if (!force && !heatVisible()) {
      if (note) note.textContent = heat.status;
      return;
    }
    if (!force && scrollHeld() && grid.childElementCount) {
      if (note) note.textContent = heat.status;
      queueRender();
      return;
    }
    if (note) note.textContent = heat.status;
    rateGames(heat.games.filter((game) => {
      if (!soccerSport(game.sport)) return true;
      return soccerQualifies(game);
    }));
    renderDiamond();
    renderHeatSports();
    const games = tileGames();
    if (window.LineMoves && typeof window.LineMoves.refresh === 'function') {
      const missing = games.filter((g) => !(cacheRow(g) && cacheRow(g).kalshiLines));
      if (missing.length) window.LineMoves.refresh(missing);
    }
    const aiEmptyLabel = heat.aiClose && heat.sort === 'aiFav'
      ? 'AI Fav '
      : (heat.aiClose && heat.sort === 'aiDog' ? 'AI Dog ' : '');
    const recEmptyLabel = heat.onlyRecs ? 'recommended ' : '';
    const emptyText = aiEmptyLabel || recEmptyLabel || heat.heatSport !== 'all'
      ? `No ${recEmptyLabel}${aiEmptyLabel}${heat.heatSport === 'all' ? '' : `${esc(heat.heatSport)} `}heat maps right now.`
      : 'No heat maps for today’s slate yet.';
    const emptyHtml = `<div class="empty">${emptyText}</div>`;
    patchGrid(games, emptyHtml);
  }

  async function refreshDigest() {
    await refreshSlate();
  }

  async function digestPayload() {
    const feed = window.OrderbookFeed;
    if (feed && feed.data && Date.now() - (feed.at || 0) < 10000) return feed.data;
    if (feed && typeof feed.load === 'function') {
      try {
        await feed.load();
        if (feed.data) return feed.data;
      } catch { /* fall through to a direct fetch */ }
    }
    return getJson(`${FEED}/digest?t=${Date.now()}`);
  }

  function rebuildChangedLines() {
    for (const game of heat.games) {
      const books = heat.gameBooks.get(game.key);
      if (!books || !books.length) continue;
      const prev = heat.maps.get(game.key);
      if (!prev || prev.error) continue;
      if (prev.lineSig === lineSignature(game)) continue;
      try {
        heat.maps.set(game.key, buildMap(game, books, prev.live));
        heat.pregameMaps.delete(game.key);
      } catch { /* keep the last good map */ }
    }
  }

  async function refreshSlate() {
    const data = await digestPayload();
    const digest = groupDigest(data.alerts);
    const games = heat.games.slice();
    for (const game of digest) {
      game.pregameLine = digestSpread(game);
      mergeGame(games, game);
    }
    const us = await fourcasterSlate();
    for (const game of us) mergeGame(games, game);
    const kalshiUs = await kalshiUsSlate();
    for (const game of kalshiUs) mergeGame(games, game);
    const soccer = [...await kalshiSoccer()];
    for (const game of soccer) mergeGame(games, game);
    heat.games = games.sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
    heat.slateAt = Date.now();
    heat.slateNote = `${us.length} US games from 4casters · ${kalshiUs.length} US games from Kalshi · uncapped soccer ±$60K+ pregame`;
    rebuildChangedLines();
  }

  function sameLiveStamp(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.state === b.state && a.away === b.away && a.home === b.home
      && String(a.clock || '') === String(b.clock || '')
      && String(a.detail || '') === String(b.detail || '');
  }

  function needsMap(game) {
    if (futureSlate(game) || !collegeGameOk(game)) return false;
    const day = gameDay(game);
    if (day && day < slateDate(Date.now() - 24 * 3600000) && gameFinal(game)) return false;
    return true;
  }

  async function paintFromCache() {
    const snap = await loadBookCache();
    const liveSnap = await loadLiveCache();
    loadPatternsCache().catch(() => { });
    loadAiCache().catch(() => { });
    loadLearningCache().catch(() => { });
    if (!snap) return false;
    const liveAt = (liveSnap && liveSnap.updatedAt) || '';
    if (heat.bookAt === snap.updatedAt && heat.primed.size) {
      if (heat.liveAt !== liveAt) {
        heat.liveAt = liveAt;
        for (const game of heat.games) {
          const books = heat.gameBooks.get(game.key);
          if (!books || !books.length || !needsMap(game)) continue;
          const live = rememberLive(game, cacheLive(game));
          const prev = heat.maps.get(game.key);
          if (prev && !prev.error && sameLiveStamp(prev.live, live)) continue;
          try { heat.maps.set(game.key, buildMap(game, books, live)); } catch { /* keep the last good map */ }
        }
        render();
      }
      return true;
    }
    heat.bookAt = snap.updatedAt || '';
    heat.liveAt = liveAt;
    for (const row of snap.games || []) {
      mergeGame(heat.games, {
        key: row.key,
        sport: row.sport,
        matchup: row.matchup,
        startMs: row.startMs,
        alerts: [],
        source: 'cache',
      });
    }
    let built = 0;
    for (const game of heat.games) {
      const books = cacheBooks(game);
      if (!books.length) {
        if (!snap.building && !heat.maps.get(game.key)) {
          heat.maps.set(game.key, { error: 'No Kalshi or Polymarket score markets matched' });
        }
        continue;
      }
      heat.gameBooks.set(game.key, books);
      if (!needsMap(game)) continue;
      try {
        const live = rememberLive(game, cacheLive(game));
        heat.maps.set(game.key, buildMap(game, books, live));
        heat.primed.add(game.key);
      } catch (err) {
        heat.maps.set(game.key, { error: err.message || 'Could not build this map' });
      }
      built += 1;
      if (built % 5 === 0) await idle();
    }
    heat.updatedAt = Date.now();
    const ready = listedGames().filter((game) => {
      const map = heat.maps.get(game.key);
      return map && !map.error;
    }).length;
    heat.status = snap.building && !snap.primed
      ? `Counting house books · ${snap.ready || 0}/${snap.total || 0} ready · stays open, no reload`
      : `Live house map · ${ready} games · Kalshi + Polymarket · updated ${new Date(heat.updatedAt).toLocaleTimeString()} · stays open, no reload`;
    render();
    if (!heat.scoredOnce) {
      heat.scoredOnce = true;
      refreshScores().catch(() => { });
    }
    let warmed = 0;
    for (const game of visibleGames()) {
      pregameMap(game);
      warmed += 1;
      if (warmed % 5 === 0) await idle();
    }
    if (heatVisible()) render();
    return true;
  }

  async function refreshMaps() {
    if (heat.loading) {
      heat.queued = true;
      return;
    }
    heat.loading = true;
    try {
      if (await paintFromCache()) return;
      const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
      if (!local) {
        heat.status = 'Waiting for the house book snapshot… stays open, no reload';
        render();
        return;
      }
      if (!heat.primed.size) heat.status = `Updating ${heat.games.length} games from Kalshi and Polymarket…`;
      render();
      const order = heat.games.slice().sort((a, b) => {
        const soon = (game) => {
          if (soccerSport(game.sport)) return 2;
          const delta = (game.startMs || 0) - Date.now();
          return delta >= -30 * 60000 && delta <= 3 * 3600000 ? 0 : 1;
        };
        return soon(a) - soon(b) || Math.abs((a.startMs || 0) - Date.now()) - Math.abs((b.startMs || 0) - Date.now());
      });
      await pool(order, 1, async (game) => {
        try { await loadGame(game); } catch (err) {
          const prev = heat.maps.get(game.key);
          if (!prev || prev.error) heat.maps.set(game.key, { error: err.message });
        }
        heat.updatedAt = Date.now();
        heat.status = `Live house map · ${heat.games.length} games · updated ${new Date(heat.updatedAt).toLocaleTimeString()} · stays open, no reload`;
        render();
      });
      heat.updatedAt = Date.now();
      const kalshiMode = heat.kalshiLive ? 'Kalshi live' : (heat.snapshot ? `Kalshi snapshot ${new Date(heat.snapshot.updatedAt || heat.updatedAt).toLocaleTimeString()}` : 'Kalshi waiting');
      heat.status = `Live house map · ${listedGames().length} games · ${heat.slateNote || 'slate'} · ${kalshiMode} · updated ${new Date(heat.updatedAt).toLocaleTimeString()} · stays open, no reload`;
      render();
    } finally {
      heat.loading = false;
      if (heat.queued) {
        heat.queued = false;
        refreshMaps();
      }
    }
  }

  async function refreshScores() {
    if (!heat.games.length || heat.scoring) return;
    heat.scoring = true;
    try {
      await loadLiveCache();
      const jobs = [];
      for (const game of heat.games) {
        if (!C.BOARDS[game.sport]) continue;
        const listed = Number.isFinite(game.startMs) ? game.startMs : tickerStartMs(game.key);
        const dates = new Set(C.datesFor(Number.isFinite(listed) ? listed : Date.now()));
        dates.add(C.etDate(Date.now()));
        if (!Number.isFinite(listed)) {
          dates.add(C.etDate(Date.now() - 86400000));
          dates.add(C.etDate(Date.now() + 86400000));
        }
        for (const date of dates) jobs.push(loadScoreboard(game.sport, date));
      }
      await Promise.all(jobs);
      const order = heat.games.slice().sort((a, b) => {
        const rank = (game) => {
          const live = heat.scores.get(game.key);
          return live && live.state === 'in' ? 0 : 1;
        };
        return rank(a) - rank(b);
      });
      let built = 0;
      for (const game of order) {
        const books = heat.gameBooks.get(game.key);
        if (!books || !books.length) continue;
        if (!needsMap(game)) continue;
        try {
          const live = await espnLive(game) || rememberLive(game, cacheLive(game));
          const prev = heat.maps.get(game.key);
          const sig = lineSignature(game);
          if (prev && !prev.error && sameLiveStamp(prev.live, live) && prev.lineSig === sig) continue;
          heat.maps.set(game.key, buildMap(game, books, live));
          if (prev && prev.lineSig !== sig) heat.pregameMaps.delete(game.key);
        } catch { /* keep the last good map */ }
        if (built++ % 5 === 0) await idle();
      }
      render();
    } finally {
      heat.scoring = false;
    }
  }

  async function refreshDigestGames() {
    const data = await digestPayload();
    for (const game of groupDigest(data.alerts)) {
      game.pregameLine = digestSpread(game);
      mergeGame(heat.games, game);
    }
    heat.games.sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
    rebuildChangedLines();
  }

  async function boot() {
    try {
      heat.status = 'Loading house heat maps…';
      render();
      await refreshMaps();
      await refreshDigestGames();
      render();
      refreshSlate().then(() => render()).catch(() => { });
    } catch (err) {
      heat.status = `Could not load the heat map (${err.message})`;
      render();
    }
  }

  if (diamond) {
    diamond.addEventListener('click', (event) => {
      const sport = event.target.closest('[data-diamond-sport]');
      if (sport) {
        const next = sport.dataset.diamondSport;
        heat.diamondSport = heat.diamondSport === next && next !== 'all' ? 'all' : next;
        heat.diamondPick = '';
        renderDiamond();
        return;
      }
      const pick = event.target.closest('[data-diamond-pick]');
      if (!pick) return;
      heat.diamondPick = pick.dataset.diamondPick === heat.diamondPick ? '' : pick.dataset.diamondPick;
      renderDiamond();
    });
  }

  if (sortBar) {
    sortBar.addEventListener('click', (event) => {
      const sport = event.target.closest('[data-heat-sport]');
      if (sport) {
        const next = sport.dataset.heatSport;
        heat.heatSport = heat.heatSport === next ? 'all' : next;
        render(true);
        return;
      }
      const recBtn = event.target.closest('[data-heat-recs]');
      if (recBtn) {
        heat.onlyRecs = !heat.onlyRecs;
        recBtn.classList.toggle('on', heat.onlyRecs);
        recBtn.setAttribute('aria-pressed', heat.onlyRecs ? 'true' : 'false');
        render(true);
        return;
      }
      const btn = event.target.closest('[data-sort]');
      if (!btn) return;
      const key = btn.dataset.sort;
      const isAi = (k) => k === 'aiFav' || k === 'aiDog';
      if (key === 'close' && isAi(heat.sort)) {
        heat.aiClose = !heat.aiClose;
      } else if (isAi(key)) {
        if (heat.sort === key && heat.aiClose) {
          heat.sort = 'close';
          heat.aiClose = false;
        } else if (isAi(heat.sort) && heat.sort !== key) {
          heat.sort = key;
        } else {
          heat.sort = key;
          heat.aiClose = false;
        }
      } else {
        heat.sort = key;
        heat.aiClose = false;
      }
      for (const chip of sortBar.querySelectorAll('[data-sort]')) chip.classList.toggle('on', sortButtonActive(chip.dataset.sort));
      render(true);
    });
  }

  ensureSortButtons();
  ensureHeatSearch();

  if (grid) {
    grid.addEventListener('click', (event) => {
      const pill = event.target.closest('.intel-pill');
      if (pill) {
        const id = pill.dataset.intel;
        if (id) {
          if (heat.intelOpen.has(id)) heat.intelOpen.delete(id);
          else heat.intelOpen.add(id);
          render(true);
        }
        return;
      }
      const btn = event.target.closest('.heat-more');
      if (!btn) return;
      const key = btn.closest('.heat-card').dataset.key;
      if (heat.expanded.has(key)) heat.expanded.delete(key);
      else heat.expanded.add(key);
      render(true);
    });
  }

  async function pulse() {
    if (heat.loading) {
      heat.queued = true;
      return;
    }
    try {
      await refreshMaps();
      refreshSlate().then(() => refreshMaps()).catch(() => { });
    } catch (err) {
      heat.status = `Heat map refresh failed (${err.message})`;
      render();
    }
    if (heat.queued) {
      heat.queued = false;
      pulse();
    }
  }

  function wake() {
    if (document.hidden || !heat.started) return;
    pulse();
    refreshScores().catch(() => { });
  }

  function connectHeatStream() {
    if (heat.es || typeof EventSource !== 'function') return;
    try {
      const es = new EventSource(`${FEED}/events`);
      heat.es = es;
      let streamBusy = false;
      let streamQueued = false;
      const onUpdate = () => {
        heat.versionAt = 0;
        if (streamBusy) {
          streamQueued = true;
          return;
        }
        streamBusy = true;
        paintFromCache()
          .catch(() => { })
          .finally(() => {
            streamBusy = false;
            if (streamQueued) {
              streamQueued = false;
              onUpdate();
            }
          });
      };
      es.addEventListener('heat', onUpdate);
      es.addEventListener('live', onUpdate);
    } catch { /* EventSource optional; intervals remain as safety net */ }
  }

  function startHeat() {
    if (heat.started) return;
    heat.started = true;
    boot();
    connectHeatStream();
  }

  window.heatTab = {
    show() {
      startHeat();
      render(true);
    },
    wake,
  };

  setInterval(() => {
    if (document.hidden || !heat.started) return;
    refreshMaps().catch(() => { });
  }, TRADE_MS);
  setInterval(() => {
    if (document.hidden || !heat.started) return;
    refreshScores().catch(() => { });
  }, SCORE_MS);
  setInterval(() => {
    if (document.hidden || !heat.started) return;
    refreshSlate().then(render).catch(() => { });
  }, DIGEST_MS);
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('pageshow', wake);
  window.addEventListener('online', wake);
  window.addEventListener('lines:ready', () => {
    if (heatVisible()) queueRender();
  });
  window.addEventListener('scroll', holdScroll, { passive: true });
  window.addEventListener('touchstart', holdScroll, { passive: true });
  window.addEventListener('touchmove', holdScroll, { passive: true });
  window.addEventListener('wheel', holdScroll, { passive: true });

  if (location.hash === '#heat') startHeat();
  else if (typeof requestIdleCallback === 'function') requestIdleCallback(() => startHeat(), { timeout: 1400 });
  else setTimeout(startHeat, 500);
})();

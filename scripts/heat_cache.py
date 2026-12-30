"""Count Kalshi and Polymarket house books once, then serve a compact cache."""
from __future__ import annotations

import gc
import gzip
import json
import math
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
HEAT_DATA_DIR = os.environ.get("HEAT_DATA_DIR", "").strip()
_BASE_DIR = HEAT_DATA_DIR if HEAT_DATA_DIR else os.path.join(ROOT, "heat")
OUT = os.path.join(_BASE_DIR, "books.json")
STATE = os.path.join(_BASE_DIR, "state.json")
LIVE = os.path.join(_BASE_DIR, "live.json")
HEAT_API_URL = os.environ.get("HEAT_API_URL", "").strip().rstrip("/")
HEAT_WRITE_TOKEN = os.environ.get("HEAT_WRITE_TOKEN", "").strip()
HEAT_NOTIFY_URL = os.environ.get("HEAT_NOTIFY_URL", "").strip()
KALSHI = "https://api.elections.kalshi.com/trade-api/v2"
GAMMA = "https://gamma-api.polymarket.com"
POLY = "https://data-api.polymarket.com/v2"

US = [
    ("NFL", "KXNFLGAME", "KXNFLSPREAD", "KXNFLTOTAL"),
    ("NCAAF", "KXNCAAFGAME", "KXNCAAFSPREAD", "KXNCAAFTOTAL"),
    ("NBA", "KXNBAGAME", "KXNBASPREAD", "KXNBATOTAL"),
    ("NCAAB", "KXNCAAMBGAME", "KXNCAAMBSPREAD", "KXNCAAMBTOTAL"),
    ("NHL", "KXNHLGAME", "KXNHLSPREAD", "KXNHLTOTAL"),
    ("MLB", "KXMLBGAME", "KXMLBSPREAD", "KXMLBTOTAL"),
]
SOCCER = [
    "KXEPLGAME",
    "KXEFLCHAMPIONSHIPGAME",
    "KXLALIGAGAME",
    "KXSERIEAGAME",
    "KXBUNDESLIGAGAME",
    "KXLIGUE1GAME",
    "KXEREDIVISIEGAME",
    "KXLIGAPORTUGALGAME",
    "KXBELGIANPLGAME",
    "KXSCOTTISHPREMGAME",
    "KXSUPERLIGGAME",
    "KXSWISSLEAGUEGAME",
    "KXAUTBUNDESGAME",
    "KXDENSUPERLIGAGAME",
    "KXALLSVENSKANGAME",
    "KXELITESERIENGAME",
    "KXMLSGAME",
    "KXLIGAMXGAME",
    "KXBRASILEIROGAME",
    "KXARGPREMDIVGAME",
    "KXSAUDIPLGAME",
    "KXJLEAGUEGAME",
    "KXKLEAGUEGAME",
    "KXUCLGAME",
    "KXUELGAME",
]
CORE_SOCCER = set(SOCCER)
SOCCER_MINOR_VOL = 10000.0
BOARDS = {
    "NFL": ("football/nfl", ""),
    "NCAAF": ("football/college-football", "&groups=80&limit=400"),
    "NBA": ("basketball/nba", ""),
    "NCAAB": ("basketball/mens-college-basketball", "&groups=50&limit=400"),
    "NHL": ("hockey/nhl", ""),
    "MLB": ("baseball/mlb", ""),
    "SOCCER": ("soccer/all", "&limit=400"),
    "MLS": ("soccer/all", "&limit=400"),
}
STATE_RANK = {"pre": 0, "in": 1, "post": 2}

_lock = threading.Lock()
_publish_lock = threading.Lock()
_kalshi_rl_lock = threading.Lock()
_kalshi_next_at = 0.0
_kalshi_gap = 0.12
_kalshi_last_429_log = 0.0


def _parse_float_hdr(headers, name):
    if not headers:
        return None
    val = headers.get(name)
    if val is None:
        return None
    try:
        return float(val)
    except Exception:
        return None


def _kalshi_pace():
    global _kalshi_next_at
    with _kalshi_rl_lock:
        now = time.monotonic()
        wait = max(0.0, _kalshi_next_at - now)
        _kalshi_next_at = max(now, _kalshi_next_at) + _kalshi_gap
    if wait > 0:
        time.sleep(wait)


def _kalshi_note_headers(headers):
    global _kalshi_next_at
    rem = _parse_float_hdr(headers, "x-ratelimit-remaining")
    if rem is not None and rem < 120:
        reset = _parse_float_hdr(headers, "x-ratelimit-reset")
        reset_s = min(5.0, max(0.25, reset if reset is not None else 0.6))
        with _kalshi_rl_lock:
            _kalshi_next_at = max(_kalshi_next_at, time.monotonic() + reset_s)


def _kalshi_note_ok():
    global _kalshi_gap
    with _kalshi_rl_lock:
        _kalshi_gap = max(0.10, _kalshi_gap - 0.001)


def _kalshi_note_429(wait):
    global _kalshi_next_at, _kalshi_gap, _kalshi_last_429_log
    now = time.monotonic()
    should_log = False
    with _kalshi_rl_lock:
        _kalshi_next_at = max(_kalshi_next_at, now + wait)
        _kalshi_gap = min(0.50, _kalshi_gap + 0.04)
        gap_now = _kalshi_gap
        if now - _kalshi_last_429_log >= 15.0:
            _kalshi_last_429_log = now
            should_log = True
    if should_log:
        print(f"[heat] kalshi 429 (wait={wait:.1f}s, gap={gap_now:.2f}s)", flush=True)
_state = {"updatedAt": None, "building": True, "primed": False, "ready": 0, "total": 0, "games": []}
_books = {}
_game_books = {}
_kalshi_open = {}
_game_lines = {}
_poly_events = {}
_poly_slugs = {}
_archived_horizons = {}
_last_state_upload = 0.0
_soccer_scan = {"day": "", "at": 0.0, "hot": [], "cursor": 0}
_soccer_all_series = set()
_started = False
_ready_once = False

ARCHIVE_HORIZONS = (
    ("T-24h", 1440, 1080),
    ("T-6h", 360, 240),
    ("T-2h", 120, 75),
    ("T-1h", 60, 30),
    ("T-15m", 15, 2),
    ("T-0", 2, -15),
)


def r2_enabled():
    return bool(HEAT_API_URL and HEAT_WRITE_TOKEN)


def r2_put(key, raw_bytes, compress=True, extra_headers=None, content_type="application/json; charset=utf-8"):
    if not r2_enabled():
        return False
    body = gzip.compress(raw_bytes, compresslevel=6) if compress else raw_bytes
    url = f"{HEAT_API_URL}/upload/{urllib.parse.quote(key, safe='/')}"
    headers = {
        "Authorization": f"Bearer {HEAT_WRITE_TOKEN}",
        "Content-Type": content_type,
        "User-Agent": "orderbook-heat-cache",
    }
    if compress:
        headers["Content-Encoding"] = "gzip"
    if extra_headers:
        for k, v in extra_headers.items():
            if v is not None:
                headers[str(k)] = str(v)
    for attempt in range(2):
        try:
            req = urllib.request.Request(url, data=body, headers=headers, method="PUT")
            with urllib.request.urlopen(req, timeout=20) as res:
                res.read()
                return 200 <= res.status < 300
        except Exception as err:
            if attempt == 1:
                print(f"[heat] r2_put {key} failed: {err}", flush=True)
                return False
            time.sleep(1.0)
    return False


def r2_get(key):
    if not r2_enabled():
        return None
    url = f"{HEAT_API_URL}/{key.lstrip('/')}"
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {HEAT_WRITE_TOKEN}",
            "User-Agent": "orderbook-heat-cache",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
            if res.status == 200:
                return res.read()
    except urllib.error.HTTPError as err:
        if err.code != 404:
            print(f"[heat] r2_get {key} failed: HTTP {err.code}", flush=True)
    except Exception as err:
        print(f"[heat] r2_get {key} failed: {err}", flush=True)
    return None


def notify_local(kind, meta=None):
    if not HEAT_NOTIFY_URL:
        return
    try:
        payload = {"kind": kind}
        if isinstance(meta, dict):
            payload.update(meta)
        data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        req = urllib.request.Request(
            HEAT_NOTIFY_URL,
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=2) as res:
            res.read()
    except Exception:
        pass


def snapshot():
    with _lock:
        return json.loads(json.dumps(_state))


def snapshot_bytes():
    return json.dumps(snapshot(), separators=(",", ":")).encode("utf-8")


def get(url, tries=6):
    is_kalshi = str(url).startswith(KALSHI)
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "orderbook-heat-cache"})
    last = None
    for attempt in range(tries):
        if is_kalshi:
            _kalshi_pace()
        try:
            with urllib.request.urlopen(req, timeout=40) as res:
                data = json.loads(res.read().decode())
                if is_kalshi:
                    _kalshi_note_headers(res.headers)
                    _kalshi_note_ok()
                return data
        except urllib.error.HTTPError as err:
            last = err
            if err.code in (400, 403, 404) or attempt == tries - 1:
                raise
            if err.code == 429:
                wait = _parse_float_hdr(err.headers, "x-ratelimit-reset")
                if wait is None:
                    wait = _parse_float_hdr(err.headers, "Retry-After")
                if wait is not None:
                    wait = min(8.0, max(0.5, wait))
                else:
                    wait = min(6.0, 1.5 * (attempt + 1))
                if is_kalshi:
                    _kalshi_note_429(wait)
            else:
                wait = 1.4 * (attempt + 1)
            time.sleep(wait)
        except Exception as err:
            last = err
            if attempt == tries - 1:
                raise
            time.sleep(1.4 * (attempt + 1))
    raise last


def stamp(days=0):
    # December is Eastern Standard Time.
    return (datetime.now(timezone.utc) - timedelta(hours=5) + timedelta(days=days)).strftime("%y%b%d").upper()


def on_board(ticker):
    text = str(ticker or "")
    return any(stamp(delta) in text for delta in (-1, 0))


def recent_game(row):
    yesterday = (datetime.now(timezone.utc) - timedelta(hours=5) - timedelta(days=1)).date()
    start = (row or {}).get("startMs")
    if start:
        try:
            day = (datetime.fromtimestamp(float(start) / 1000.0, tz=timezone.utc) - timedelta(hours=5)).date()
            return day >= yesterday
        except Exception:
            pass
    parsed = ticker_day((row or {}).get("event") or (row or {}).get("key"))
    if parsed:
        return parsed.date() >= yesterday
    return True


def halves(matchup):
    parts = re.split(r"\s+vs\.?\s+", str(matchup or ""), flags=re.I)
    return (parts[0].strip(), parts[1].strip()) if len(parts) == 2 else None


def tokens(name):
    stop = {"fc", "afc", "cf", "the", "united", "city", "town"}
    words = [w for w in re.sub(r"[^a-z0-9]+", " ", str(name or "").lower()).split() if len(w) > 1]
    kept = [w for w in words if w not in stop]
    return kept or words


ALIASES = (
    (re.compile(r"\bul monroe\b"), "louisiana monroe"),
    (re.compile(r"\bnc wilmington\b"), "unc wilmington"),
    (re.compile(r"\busc upstate\b"), "south carolina upstate"),
    (re.compile(r"\bfdu\b"), "fairleigh dickinson"),
    (re.compile(r"\bmadeira\b"), "maritimo"),
    (re.compile(r"^st\b"), "saint"),
)


def alias_name(name):
    text = re.sub(r"[^a-z0-9]+", " ", str(name or "").lower()).strip()
    for pattern, repl in ALIASES:
        text = pattern.sub(repl, text)
    return text


def side_match(a, b):
    left, right = tokens(alias_name(a)), tokens(alias_name(b))
    if not left or not right:
        return 0.0
    hit = sum(1 for t in left if any(u == t or u.startswith(t) or t.startswith(u) for u in right))
    base = hit / min(len(left), len(right))
    if base >= 0.66:
        return base
    distinctive = [t for t in left if len(t) >= 5 and t in right]
    if distinctive and any(t in right for t in left):
        return max(base, 0.66)
    return base


def board_side_match(name, event, side):
    return max(
        side_match(name, event.get(side) or ""),
        side_match(name, event.get(f"{side}Short") or ""),
        side_match(name, event.get(f"{side}Abbr") or ""),
    )


def et_dates():
    now = datetime.now(timezone.utc) - timedelta(hours=5)
    return [(now + timedelta(days=delta)).strftime("%Y%m%d") for delta in (-1, 0, 1)]


def parse_espn_events(payload):
    rows = []
    for event in (payload or {}).get("events") or []:
        comp = ((event.get("competitions") or [{}])[0]) or {}
        sides = comp.get("competitors") or []
        home = next((row for row in sides if row.get("homeAway") == "home"), sides[0] if sides else {})
        away = next((row for row in sides if row.get("homeAway") == "away"), sides[1] if len(sides) > 1 else {})
        status = ((comp.get("status") or {}).get("type") or (event.get("status") or {}).get("type") or {})
        team = lambda row: (row or {}).get("team") or {}
        score = lambda row: None if row is None or row.get("score") in (None, "") else int(float(row.get("score")))
        rows.append({
            "date": event.get("date") or comp.get("date"),
            "state": status.get("state") or "pre",
            "detail": status.get("detail") or status.get("shortDetail") or "",
            "period": int(((comp.get("status") or {}).get("period") or (event.get("status") or {}).get("period") or 0) or 0),
            "clock": ((comp.get("status") or {}).get("displayClock") or (event.get("status") or {}).get("displayClock") or ""),
            "away": team(away).get("displayName") or "",
            "home": team(home).get("displayName") or "",
            "awayShort": team(away).get("shortDisplayName") or team(away).get("abbreviation") or "",
            "homeShort": team(home).get("shortDisplayName") or team(home).get("abbreviation") or "",
            "awayAbbr": team(away).get("abbreviation") or "",
            "homeAbbr": team(home).get("abbreviation") or "",
            "awayLogo": team(away).get("logo") or "",
            "homeLogo": team(home).get("logo") or "",
            "awayActive": team(away).get("isActive"),
            "homeActive": team(home).get("isActive"),
            "awayScore": score(away),
            "homeScore": score(home),
        })
    return rows


def load_scoreboards():
    boards = {}
    for sport, (route, extra) in BOARDS.items():
        if sport in boards:
            continue
        events = []
        for date in et_dates():
            url = f"https://site.api.espn.com/apis/site/v2/sports/{route}/scoreboard?dates={date}{extra}"
            try:
                events.extend(parse_espn_events(get(url, tries=3)))
            except Exception:
                continue
        boards[sport] = events
        if sport == "SOCCER":
            boards["MLS"] = events
    return boards


def match_live(game, boards):
    names = halves(game.get("matchup"))
    if not names:
        return None
    sport = "SOCCER" if game.get("sport") in ("SOCCER", "MLS") else game.get("sport")
    best = None
    for event in boards.get(sport) or []:
        straight = min(board_side_match(names[0], event, "away"), board_side_match(names[1], event, "home"))
        flipped_score = min(board_side_match(names[0], event, "home"), board_side_match(names[1], event, "away"))
        flipped = flipped_score > straight
        pair = flipped_score if flipped else straight
        if pair < 0.66:
            continue
        start_ms = None
        try:
            start_ms = int(datetime.fromisoformat(str(event["date"]).replace("Z", "+00:00")).timestamp() * 1000)
        except Exception:
            start_ms = None
        rank = pair
        if best is None or rank > best[0]:
            best = (rank, event, flipped, start_ms)
    if not best:
        return None
    _rank, event, flipped, start_ms = best
    live = {
        "state": event["state"] or "pre",
        "detail": event["detail"],
        "period": event["period"],
        "clock": event["clock"],
        "away": event["homeScore"] if flipped else event["awayScore"],
        "home": event["awayScore"] if flipped else event["homeScore"],
        "half": bool(re.search(r"half|^ht\b", f"{event['detail']} {event['clock']}", re.I)),
        "awayAbbr": event["homeAbbr"] if flipped else event["awayAbbr"],
        "homeAbbr": event["awayAbbr"] if flipped else event["homeAbbr"],
        "awayLogo": event["homeLogo"] if flipped else event["awayLogo"],
        "homeLogo": event["awayLogo"] if flipped else event["homeLogo"],
        "awayName": event["home"] if flipped else event["away"],
        "homeName": event["away"] if flipped else event["home"],
        "awayActive": event["homeActive"] if flipped else event["awayActive"],
        "homeActive": event["awayActive"] if flipped else event["homeActive"],
    }
    if start_ms:
        live["startMs"] = start_ms
    return live


def live_points(live):
    try:
        return int(live.get("away") or 0) + int(live.get("home") or 0)
    except Exception:
        return 0


def keep_live(previous, current):
    if previous and previous.get("synthetic") and current and not current.get("synthetic"):
        return current
    if previous and not previous.get("synthetic") and current and current.get("synthetic"):
        return previous
    prev_rank = STATE_RANK.get((previous or {}).get("state"), -1)
    next_rank = STATE_RANK.get((current or {}).get("state"), -1)
    if previous and prev_rank > next_rank:
        return previous
    if previous and current and prev_rank == next_rank:
        if previous.get("away") is None and current.get("away") is not None:
            return current
        if previous.get("away") is not None and current.get("away") is None:
            return previous
        if live_points(previous) > live_points(current):
            return previous
    return current or previous


def apply_live(row, boards, previous=None, fallback_live=None):
    current = match_live(row, boards) or fallback_live
    base = keep_live((previous or {}).get("live"), row.get("live"))
    live = keep_live(base, current)
    if live:
        row["live"] = live
        if live.get("startMs"):
            row["startMs"] = live["startMs"]
    elif previous and previous.get("startMs") and not row.get("startMs"):
        row["startMs"] = previous.get("startMs")
    return row


PREGAME_KEYS = (
    "ticker", "source", "kind", "side", "strike", "label", "slug", "yesOutcome",
    "last", "houseYes", "houseNo", "dollars", "contracts", "trades",
)


def compact_pregame(books):
    return [{key: book.get(key) for key in PREGAME_KEYS} for book in books or []]


def game_started(row):
    state = ((row or {}).get("live") or {}).get("state")
    if state in ("in", "post"):
        return True
    try:
        start = float((row or {}).get("startMs") or 0)
    except (TypeError, ValueError):
        start = 0
    if start > 0 and start <= time.time() * 1000:
        return True
    return False


def attach_pregame(row, previous=None):
    previous = previous or {}
    kept = [
        book for book in (previous.get("pregameBooks") or row.get("pregameBooks") or [])
        if book.get("source") != "Polymarket" or poly_book_fits(row, book.get("label") or "", book.get("slug"))
    ]
    if game_started(row):
        if kept:
            row["pregameBooks"] = kept
        else:
            prev_state = (previous.get("live") or {}).get("state")
            try:
                prev_start = float(previous.get("startMs") or 0)
            except (TypeError, ValueError):
                prev_start = 0.0
            prev_was_pre = (prev_state == "pre") or (prev_state not in ("in", "post") and prev_start > 0 and prev_start > time.time() * 1000)
            if previous.get("books") and prev_was_pre:
                row["pregameBooks"] = compact_pregame(previous.get("books"))
        if isinstance(previous.get("kalshiLines"), dict):
            frozen_lines = dict(previous["kalshiLines"])
            frozen_lines["frozen"] = True
            row["kalshiLines"] = frozen_lines
        return row
    row.pop("pregameBooks", None)
    return row


POLY_SPORT = {
    "nfl": "NFL", "cfb": "NCAAF", "nba": "NBA", "cbb": "NCAAB", "nhl": "NHL", "mlb": "MLB", "wnba": "WNBA",
    "mls": "SOCCER", "epl": "SOCCER", "ucl": "SOCCER", "efl": "SOCCER", "elc": "SOCCER", "lal": "SOCCER",
    "laliga": "SOCCER", "sea": "SOCCER", "seriea": "SOCCER", "bun": "SOCCER", "bund": "SOCCER", "fl1": "SOCCER",
    "bel": "SOCCER", "bel1": "SOCCER", "ere": "SOCCER", "por": "SOCCER", "scop": "SOCCER", "uel": "SOCCER",
    "bra": "SOCCER", "arg": "SOCCER", "spl": "SOCCER",
}

NHL_NICK = {
    "anaheim": "ducks", "boston": "bruins", "buffalo": "sabres", "calgary": "flames", "carolina": "hurricanes",
    "chicago": "blackhawks", "colorado": "avalanche", "columbus": "blue jackets", "dallas": "stars",
    "detroit": "red wings", "edmonton": "oilers", "florida": "panthers", "los angeles": "kings",
    "minnesota": "wild", "montreal": "canadiens", "nashville": "predators", "new jersey": "devils",
    "new york i": "islanders", "new york r": "rangers", "ottawa": "senators", "philadelphia": "flyers",
    "pittsburgh": "penguins", "san jose": "sharks", "seattle": "kraken", "st louis": "blues",
    "tampa bay": "lightning", "toronto": "maple leafs", "utah": "mammoth", "vancouver": "canucks",
    "vegas": "golden knights", "washington": "capitals", "winnipeg": "jets",
}


def nick_key(name):
    return re.sub(r"\s+", " ", str(name or "").lower().replace(".", "")).strip()


PRO_NAMES = {
    "NFL": {
        "arizona": "Arizona Cardinals", "atlanta": "Atlanta Falcons", "baltimore": "Baltimore Ravens", "buffalo": "Buffalo Bills",
        "carolina": "Carolina Panthers", "chicago": "Chicago Bears", "cincinnati": "Cincinnati Bengals", "cleveland": "Cleveland Browns",
        "dallas": "Dallas Cowboys", "denver": "Denver Broncos", "detroit": "Detroit Lions", "green bay": "Green Bay Packers",
        "houston": "Houston Texans", "indianapolis": "Indianapolis Colts", "jacksonville": "Jacksonville Jaguars", "kansas city": "Kansas City Chiefs",
        "las vegas": "Las Vegas Raiders", "los angeles c": "Los Angeles Chargers", "los angeles r": "Los Angeles Rams",
        "miami": "Miami Dolphins", "minnesota": "Minnesota Vikings", "new england": "New England Patriots", "new orleans": "New Orleans Saints",
        "new york g": "New York Giants", "new york j": "New York Jets", "philadelphia": "Philadelphia Eagles", "pittsburgh": "Pittsburgh Steelers",
        "san francisco": "San Francisco 49ers", "seattle": "Seattle Seahawks", "tampa bay": "Tampa Bay Buccaneers",
        "tennessee": "Tennessee Titans", "washington": "Washington Commanders",
    },
    "NBA": {
        "atlanta": "Atlanta Hawks", "boston": "Boston Celtics", "brooklyn": "Brooklyn Nets", "charlotte": "Charlotte Hornets",
        "chicago": "Chicago Bulls", "cleveland": "Cleveland Cavaliers", "dallas": "Dallas Mavericks", "denver": "Denver Nuggets",
        "detroit": "Detroit Pistons", "golden state": "Golden State Warriors", "houston": "Houston Rockets", "indiana": "Indiana Pacers",
        "los angeles c": "Los Angeles Clippers", "los angeles l": "Los Angeles Lakers", "memphis": "Memphis Grizzlies", "miami": "Miami Heat",
        "milwaukee": "Milwaukee Bucks", "minnesota": "Minnesota Timberwolves", "new orleans": "New Orleans Pelicans", "new york": "New York Knicks",
        "oklahoma city": "Oklahoma City Thunder", "orlando": "Orlando Magic", "philadelphia": "Philadelphia 76ers", "phoenix": "Phoenix Suns",
        "portland": "Portland Trail Blazers", "sacramento": "Sacramento Kings", "san antonio": "San Antonio Spurs", "toronto": "Toronto Raptors",
        "utah": "Utah Jazz", "washington": "Washington Wizards",
    },
    "NHL": {
        "anaheim": "Anaheim Ducks", "boston": "Boston Bruins", "buffalo": "Buffalo Sabres", "calgary": "Calgary Flames",
        "carolina": "Carolina Hurricanes", "chicago": "Chicago Blackhawks", "colorado": "Colorado Avalanche", "columbus": "Columbus Blue Jackets",
        "dallas": "Dallas Stars", "detroit": "Detroit Red Wings", "edmonton": "Edmonton Oilers", "florida": "Florida Panthers",
        "los angeles": "Los Angeles Kings", "minnesota": "Minnesota Wild", "montreal": "Montreal Canadiens", "nashville": "Nashville Predators",
        "new jersey": "New Jersey Devils", "new york i": "New York Islanders", "new york r": "New York Rangers", "ottawa": "Ottawa Senators",
        "philadelphia": "Philadelphia Flyers", "pittsburgh": "Pittsburgh Penguins", "san jose": "San Jose Sharks", "seattle": "Seattle Kraken",
        "st louis": "St. Louis Blues", "tampa bay": "Tampa Bay Lightning", "toronto": "Toronto Maple Leafs", "utah": "Utah Mammoth",
        "vancouver": "Vancouver Canucks", "vegas": "Vegas Golden Knights", "washington": "Washington Capitals", "winnipeg": "Winnipeg Jets",
    },
    "MLB": {
        "arizona": "Arizona Diamondbacks", "atlanta": "Atlanta Braves", "baltimore": "Baltimore Orioles", "boston": "Boston Red Sox",
        "chicago c": "Chicago Cubs", "chicago w": "Chicago White Sox", "cincinnati": "Cincinnati Reds", "cleveland": "Cleveland Guardians",
        "colorado": "Colorado Rockies", "detroit": "Detroit Tigers", "houston": "Houston Astros", "kansas city": "Kansas City Royals",
        "los angeles a": "Los Angeles Angels", "los angeles d": "Los Angeles Dodgers", "miami": "Miami Marlins", "milwaukee": "Milwaukee Brewers",
        "minnesota": "Minnesota Twins", "new york m": "New York Mets", "new york y": "New York Yankees", "athletics": "Athletics",
        "philadelphia": "Philadelphia Phillies", "pittsburgh": "Pittsburgh Pirates", "san diego": "San Diego Padres",
        "san francisco": "San Francisco Giants", "seattle": "Seattle Mariners", "st louis": "St. Louis Cardinals",
        "tampa bay": "Tampa Bay Rays", "texas": "Texas Rangers", "toronto": "Toronto Blue Jays", "washington": "Washington Nationals",
    },
}

CLUB_NICKS = (
    "cardinals", "falcons", "ravens", "bills", "panthers", "bears", "bengals", "browns", "cowboys", "broncos", "lions", "packers",
    "texans", "colts", "jaguars", "chiefs", "raiders", "chargers", "rams", "dolphins", "vikings", "patriots", "saints", "giants",
    "jets", "eagles", "steelers", "49ers", "seahawks", "buccaneers", "titans", "commanders",
    "hawks", "celtics", "nets", "hornets", "bulls", "cavaliers", "mavericks", "nuggets", "pistons", "warriors", "rockets", "pacers",
    "clippers", "lakers", "grizzlies", "heat", "bucks", "timberwolves", "pelicans", "knicks", "thunder", "magic", "76ers", "suns",
    "trail blazers", "kings", "spurs", "raptors", "jazz", "wizards",
    "ducks", "bruins", "sabres", "flames", "hurricanes", "blackhawks", "avalanche", "blue jackets", "stars", "red wings", "oilers",
    "wild", "canadiens", "predators", "devils", "islanders", "rangers", "senators", "flyers", "penguins", "sharks", "kraken",
    "blues", "lightning", "maple leafs", "mammoth", "canucks", "golden knights", "capitals",
    "diamondbacks", "braves", "orioles", "red sox", "cubs", "white sox", "reds", "guardians", "rockies", "tigers", "astros", "royals",
    "angels", "dodgers", "marlins", "brewers", "twins", "mets", "yankees", "phillies", "pirates", "padres", "mariners", "rays",
    "blue jays", "nationals",
)


def official_name(name, sport):
    table = PRO_NAMES.get("SOCCER" if sport == "MLS" else sport) or PRO_NAMES.get(sport) or {}
    return table.get(nick_key(name), name)


def club_nick(name):
    text = nick_key(name)
    for nick in ("blue jackets", "red wings", "maple leafs", "golden knights", "trail blazers", "red sox", "white sox", "blue jays"):
        if text.endswith(nick):
            return nick
    parts = [part for part in text.split(" ") if part]
    return parts[-1] if parts else ""


def label_names_other_club(game, label):
    names = halves((game or {}).get("matchup"))
    if not names:
        return False
    sport = (game or {}).get("sport")
    mine = set()
    for name in names:
        official = official_name(name, sport)
        mine.add(club_nick(official))
        mine.add(nick_key(official))
    text = str(label or "")
    for nick in CLUB_NICKS:
        if not re.search(r"\b" + re.escape(nick).replace(r"\ ", r"\s+") + r"\b", text, re.I):
            continue
        if nick in mine or any(nick in own for own in mine):
            continue
        return True
    return False


def team_nick(name, sport):
    return NHL_NICK.get(nick_key(name), "") if sport == "NHL" else ""


def team_score(name, text, sport):
    base = side_match(name, text)
    nick = team_nick(name, sport)
    if nick and re.search(r"\b" + re.escape(nick).replace(r"\ ", r"\s+") + r"\b", str(text or ""), re.I):
        return max(base, 0.92)
    return base


def poly_sport_of(slug, title):
    head = str(slug or "").lower().split("-")[0]
    if head in POLY_SPORT:
        return POLY_SPORT[head]
    text = f"{slug or ''} {title or ''}"
    if re.search(r"\b(mlb|yankees|phillies|cubs|innings?)\b", text, re.I):
        return "MLB"
    if re.search(r"\b(wnba|aces|lynx)\b", text, re.I):
        return "WNBA"
    if re.search(r"\b(mls|galaxy|courage)\b", text, re.I) or re.search(r"\bcf\b", text, re.I):
        return "SOCCER"
    if re.search(r"\bnfl\b", text, re.I):
        return "NFL"
    if re.search(r"\bnhl\b", text, re.I):
        return "NHL"
    if re.search(r"\bnba\b", text, re.I):
        return "NBA"
    return ""


def game_start_ms(game, start_ms=None):
    if start_ms:
        return start_ms
    if game and game.get("startMs"):
        return game.get("startMs")
    day = ticker_day((game or {}).get("event") or (game or {}).get("key"))
    if not day:
        return None
    return datetime(day.year, day.month, day.day, 17, tzinfo=timezone.utc).timestamp() * 1000


def label_has_club_nick(game, label):
    names = halves((game or {}).get("matchup"))
    if not names:
        return False
    sport = (game or {}).get("sport")
    text = str(label or "")
    for name in names:
        official = official_name(name, sport)
        nick = team_nick(name, sport) or club_nick(official)
        if nick and nick != nick_key(name) and re.search(r"\b" + re.escape(nick).replace(r"\ ", r"\s+") + r"\b", text, re.I):
            return True
    return False


def poly_book_fits(game, label, slug=None):
    sport = (game or {}).get("sport") or ""
    if sport == "MLS":
        sport = "SOCCER"
    found = poly_sport_of(slug or "", label)
    if found and found != sport:
        return False
    want = SLUG_PREFIX.get(sport)
    head = str(slug or "").lower().split("-")[0]
    if want and slug and head != want:
        return False
    if want and not slug and sport in PRO_NAMES and not label_has_club_nick(game, label):
        return False
    if sport == "NHL" and re.search(r"\b(cardinals|phillies|cubs|yankees|innings?|aces|lynx|galaxy|courage|bulls)\b", str(label or ""), re.I):
        return False
    if label_names_other_club(game, label):
        return False
    dated = re.search(r"(20\d{2}-\d{2}-\d{2})", str(label or ""))
    start = game_start_ms(game)
    if dated and start:
        when = datetime.fromisoformat(dated.group(1)).replace(hour=12, tzinfo=timezone.utc).timestamp() * 1000
        if abs(when - start) > 48 * 3600000:
            return False
    return True


def poly_event_fits(game, event, start_ms=None):
    title = (event or {}).get("title") or ""
    slug = (event or {}).get("slug") or ""
    if not poly_book_fits(game, f"{slug} {title}", slug):
        return False
    sport = (game or {}).get("sport") or ""
    if sport == "MLS":
        sport = "SOCCER"
    want = SLUG_PREFIX.get(sport)
    head = str(slug or "").lower().split("-")[0]
    if want and head != want:
        return False
    if sport == "SOCCER" and POLY_SPORT.get(head) and POLY_SPORT.get(head) != "SOCCER":
        return False
    start = game_start_ms(game, start_ms)
    when = (event or {}).get("startTime") or (event or {}).get("eventDate") or (event or {}).get("endDate")
    if start and when:
        try:
            hours = abs(datetime.fromisoformat(str(when).replace("Z", "+00:00")).timestamp() * 1000 - start) / 3600000
        except Exception:
            hours = 0
        if hours > 36:
            return False
    slug_day = re.search(r"(20\d{2}-\d{2}-\d{2})", str(slug))
    if slug_day and start:
        day = datetime.fromisoformat(slug_day.group(1)).replace(hour=12, tzinfo=timezone.utc).timestamp() * 1000
        if abs(day - start) > 36 * 3600000:
            return False
    return True


def match_title(matchup, title, sport=None):
    names = halves(matchup)
    parts = re.split(r"\s+vs\.?\s+", str(title or "").split(":")[0], flags=re.I)
    if not names or len(parts) != 2:
        return 0.0
    straight = min(team_score(names[0], parts[0], sport), team_score(names[1], parts[1], sport))
    flipped = min(team_score(names[0], parts[1], sport), team_score(names[1], parts[0], sport))
    return max(straight, flipped)


def skip_market(text):
    if re.search(r"\b(champion|relegat(?:e|ed|ion)|outright|golden boot|top[\s-]?4|to qualify|make the playoffs|league winner|season winner)\b", text, re.I):
        return True
    if re.search(r"\bchampionship\b", text, re.I) and re.search(r"\b(win|winner|champion)\b", text, re.I):
        return True
    if re.search(r"\bwin the\b.+\b(league|cup|title|championship|premier|series|division|conference)\b", text, re.I):
        return True
    if re.search(r"\b(1h|2h|1q|2q|3q|4q|1p|2p|3p|first half|1st half|second half|2nd half|team total|both teams|touchdown|player|anytime|exact margin)\b", text, re.I):
        return True
    if re.search(r":\s*o/u\b", text, re.I):
        return False
    return bool(re.search(r"\bo/u\b", text, re.I))


def game_moneyline(text, names):
    home = side_match(names[1], text) >= 0.5
    away = side_match(names[0], text) >= 0.5
    if re.search(r"\b(champion|championship|premier league|la liga|serie a|bundesliga|ligue 1)\b", text, re.I) and not re.search(r"\bvs\.?\b", text, re.I) and not (home and away):
        return False
    if re.search(r"\bwin on\b", text, re.I) and (home or away):
        return True
    if re.search(r"\b(draw|tie)\b", text, re.I) and (home or away or re.search(r"\bvs\.?\b", text, re.I)):
        return True
    return home and away


def empty_book(meta):
    return {
        **meta,
        "houseYes": 0.0,
        "houseNo": 0.0,
        "dollars": 0.0,
        "contracts": 0.0,
        "trades": 0,
        "lastTs": 0,
        "lastVol": None,
        "seen": set(),
        "primed": False,
    }


def apply_house(book, contracts, price, buy_yes):
    book["trades"] += 1
    book["contracts"] += contracts
    book["dollars"] += contracts * price
    if buy_yes:
        book["houseYes"] -= contracts * (1 - price)
        book["houseNo"] += contracts * price
    else:
        book["houseNo"] -= contracts * (1 - price)
        book["houseYes"] += contracts * price


def public_book(book):
    return {
        "ticker": book["ticker"],
        "source": book["source"],
        "kind": book["kind"],
        "side": book["side"],
        "strike": book.get("strike"),
        "label": book.get("label"),
        "slug": book.get("slug"),
        "yesOutcome": book.get("yesOutcome"),
        "last": book.get("last") or 0,
        "houseYes": book["houseYes"],
        "houseNo": book["houseNo"],
        "dollars": book["dollars"],
        "contracts": book["contracts"],
        "trades": book["trades"],
    }


def kalshi_events(series, status="open"):
    rows, cursor = [], ""
    for _ in range(6):
        q = {"series_ticker": series, "limit": 200, "status": status}
        if cursor:
            q["cursor"] = cursor
        data = get(f"{KALSHI}/events?{urllib.parse.urlencode(q)}")
        rows.extend(data.get("events") or [])
        cursor = data.get("cursor") or ""
        time.sleep(0.12)
        if not cursor:
            break
    return rows


def todays_events(series):
    rows, seen = [], set()
    for status in ("open", "settled", "closed"):
        try:
            events = kalshi_events(series, status)
        except Exception:
            events = []
        for event in events:
            ticker = str(event.get("event_ticker") or "")
            if not ticker or ticker in seen:
                continue
            seen.add(ticker)
            rows.append(event)
    return rows


def parse_kalshi(kind, market, names):
    title = market.get("yes_sub_title") or market.get("title") or ""
    last = float(market.get("last_price_dollars") or 0)
    if kind == "ml":
        tie = bool(re.search(r"tie|draw", title, re.I))
        side = "tie" if tie else ("away" if side_match(names[0], title) > side_match(names[1], title) else "home")
        return {"kind": "ml", "side": side, "strike": None, "label": title, "last": last}
    if kind == "spread":
        side = "away" if side_match(names[0], market.get("title") or title) > side_match(names[1], market.get("title") or title) else "home"
        return {"kind": "spread", "side": side, "strike": float(market.get("floor_strike") or 0), "label": market.get("title") or title, "last": last}
    return {"kind": "total", "side": "over", "strike": float(market.get("floor_strike") or 0), "label": market.get("title") or title, "last": last}


def load_kalshi_trades(book):
    cursor = ""
    incremental = book["primed"]
    min_ts = max(0, int(book["lastTs"]) - 3) if incremental and book["lastTs"] else 0
    for _ in range(200):
        q = {"ticker": book["ticker"], "limit": 1000}
        if cursor:
            q["cursor"] = cursor
        if min_ts:
            q["min_ts"] = str(min_ts)
        data = get(f"{KALSHI}/markets/trades?{urllib.parse.urlencode(q)}")
        batch = data.get("trades") or []
        fresh = 0
        for trade in batch:
            tid = trade.get("trade_id")
            if not tid or tid in book["seen"]:
                continue
            book["seen"].add(tid)
            contracts = float(trade.get("count_fp") or 0)
            yes = float(trade.get("yes_price_dollars") or 0)
            no = float(trade.get("no_price_dollars") or (1 - yes))
            side = str(trade.get("taker_outcome_side") or trade.get("taker_side") or "").lower()
            ts = trade.get("created_time")
            if ts:
                try:
                    book["lastTs"] = max(book["lastTs"], int(datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()))
                except Exception:
                    pass
            if side == "yes":
                apply_house(book, contracts, yes, True)
            elif side == "no":
                apply_house(book, contracts, no, False)
            else:
                continue
            fresh += 1
        cursor = data.get("cursor") or ""
        time.sleep(0.05)
        if not cursor or not batch:
            break
        if incremental and fresh == 0:
            break
    book["primed"] = True


def parse_json_list(value):
    if isinstance(value, list):
        return value
    try:
        return json.loads(value or "[]")
    except Exception:
        return []


def classify_poly(market, names):
    question = str(market.get("question") or "")
    group = str(market.get("groupItemTitle") or "")
    text = f"{question} {group}"
    if skip_market(text):
        return None
    outcomes = parse_json_list(market.get("outcomes"))
    prices = [float(x or 0) for x in parse_json_list(market.get("outcomePrices"))]
    if re.search(r"spread", text, re.I):
        hit = re.search(r"\(([+-]?\d+(?:\.\d+)?)\)", text) or re.search(r"wins by over\s+(\d+(?:\.\d+)?)", text, re.I)
        if not hit:
            return None
        strike = abs(float(hit.group(1)))
        team = outcomes[0] if outcomes else question
        side = "away" if side_match(names[0], team) > side_match(names[1], team) else "home"
        return {"kind": "spread", "side": side, "strike": strike, "label": question, "yesOutcome": outcomes[0] if outcomes else "", "last": prices[0] if prices else 0}
    if re.search(r"o/u|over/under|total", text, re.I) and re.search(r"o/u|over", text, re.I):
        hit = re.search(r"(\d+(?:\.\d+)?)", text)
        strike = float(hit.group(1)) if hit else 0
        return {"kind": "total", "side": "over", "strike": strike, "label": question, "yesOutcome": outcomes[0] if outcomes else "Over", "last": prices[0] if prices else 0}
    if re.search(r"draw|tie", text, re.I):
        if not game_moneyline(text, names):
            return None
        return {"kind": "ml", "side": "tie", "strike": None, "label": question, "yesOutcome": outcomes[0] if outcomes else "Yes", "last": prices[0] if prices else 0}
    if re.search(r"will .+ win", question, re.I) or len(outcomes) == 2:
        if not game_moneyline(f"{question} {group}", names):
            return None
        won = re.search(r"will (.+) win", question, re.I)
        team = won.group(1) if won else (outcomes[0] if outcomes else question)
        home_hit = side_match(names[1], team)
        away_hit = side_match(names[0], team)
        if max(home_hit, away_hit) < 0.5 and not re.search(r"vs", question, re.I):
            return None
        side = "away" if away_hit > home_hit else "home"
        if won:
            yes_outcome = outcomes[0] if outcomes else "Yes"
            last = prices[0] if prices else 0
        else:
            want = names[0] if side == "away" else names[1]
            yes_outcome = next((o for o in outcomes if side_match(want, o) >= 0.5), outcomes[0] if outcomes else "")
            last = prices[1] if yes_outcome == (outcomes[1] if len(outcomes) > 1 else None) and len(prices) > 1 else (prices[0] if prices else 0)
        return {"kind": "ml", "side": side, "strike": None, "label": question, "yesOutcome": yes_outcome, "last": last}
    return None


def load_poly_trades(book):
    cursor = ""
    incremental = book["primed"]
    for _ in range(3 if incremental else 80):
        q = {"condition": book["conditionId"], "limit": 500}
        if cursor:
            q["cursor"] = cursor
        data = get(f"{POLY}/trades?{urllib.parse.urlencode(q)}")
        batch = data.get("data") or []
        fresh = 0
        for trade in batch:
            tid = f"{trade.get('transaction_hash') or ''}|{trade.get('timestamp')}|{trade.get('token_id')}|{trade.get('size')}|{trade.get('price')}|{trade.get('side')}|{trade.get('outcome')}"
            if tid in book["seen"]:
                continue
            ts = int(trade.get("timestamp") or 0)
            if incremental and book["lastTs"] and ts and ts < book["lastTs"] - 3:
                continue
            book["seen"].add(tid)
            size = float(trade.get("size") or 0)
            price = float(trade.get("price") or 0)
            outcome = str(trade.get("outcome") or "")
            side = str(trade.get("side") or "").upper()
            buy_yes = (side == "BUY" and outcome == book.get("yesOutcome")) or (side == "SELL" and outcome != book.get("yesOutcome"))
            if ts:
                book["lastTs"] = max(book["lastTs"], ts)
            apply_house(book, size, price, buy_yes)
            fresh += 1
        cursor = (data.get("pagination") or {}).get("next_cursor") or ""
        time.sleep(0.03)
        if not cursor or not batch:
            break
        if incremental and fresh == 0:
            break
        if incremental and book["lastTs"] and batch:
            oldest = min(int(trade.get("timestamp") or 0) for trade in batch)
            if oldest and oldest < book["lastTs"] - 3:
                break
    book["primed"] = True


SLUG_PREFIX = {"NFL": "nfl", "NCAAF": "cfb", "NBA": "nba", "NCAAB": "cbb", "NHL": "nhl", "MLB": "mlb"}


def ticker_day(ticker):
    hit = re.search(r"(\d{2})([A-Z]{3})(\d{2})", str(ticker or ""))
    if not hit:
        return None
    months = {"JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6, "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12}
    month = months.get(hit.group(2))
    if not month:
        return None
    return datetime(2000 + int(hit.group(1)), month, int(hit.group(3)))


def slug_candidates(game):
    prefix = SLUG_PREFIX.get(game.get("sport"))
    sub = str(game.get("sub") or "").split("(")[0]
    parts = re.split(r"\s+vs\.?\s+", sub, flags=re.I)
    day = ticker_day(game.get("event") or game.get("key"))
    if not prefix or len(parts) != 2 or not day:
        return []
    codes = [re.sub(r"[^a-z0-9]", "", part.lower()) for part in parts]
    if not all(codes):
        return []
    out = []
    for delta in (0, 1, -1):
        stamp_day = (day + timedelta(days=delta)).strftime("%Y-%m-%d")
        out.append(f"{prefix}-{codes[0]}-{codes[1]}-{stamp_day}")
        out.append(f"{prefix}-{codes[1]}-{codes[0]}-{stamp_day}")
    return out


def poly_flipped(game, event, names, poly_names):
    slug = str(event.get("slug") or "")
    sub = str(game.get("sub") or "").split("(")[0]
    parts = re.split(r"\s+vs\.?\s+", sub, flags=re.I)
    if len(parts) == 2:
        away = re.sub(r"[^a-z0-9]", "", parts[0].lower())
        home = re.sub(r"[^a-z0-9]", "", parts[1].lower())
        if away and home and f"-{home}-{away}-" in slug:
            return True
        if away and home and f"-{away}-{home}-" in slug:
            return False
    if not poly_names:
        return False
    straight = side_match(names[0], poly_names[0]) + side_match(names[1], poly_names[1])
    flipped = side_match(names[0], poly_names[1]) + side_match(names[1], poly_names[0])
    return flipped > straight + 0.2


def find_poly(matchup, names, start_ms, game=None):
    cache_key = (game or {}).get("key") or matchup
    with _lock:
        hit = _poly_events.get(cache_key)
    if hit and time.time() - hit[0] < 180:
        return hit[1]
    found = find_poly_uncached(matchup, names, start_ms, game)
    with _lock:
        _poly_events[cache_key] = (time.time(), found)
    return found


def find_poly_uncached(matchup, names, start_ms, game=None):
    sport = (game or {}).get("sport") or ""
    game_key = (game or {}).get("key")
    start_ms = game_start_ms(game, start_ms)

    def load_with_more(slug, first_event=None):
        out = []
        if first_event is not None:
            out.append(first_event)
            extras = (f"{slug}-more-markets",)
        else:
            extras = (slug, f"{slug}-more-markets")
        for event_slug in extras:
            try:
                rows = get(f"{GAMMA}/events?slug={urllib.parse.quote(event_slug)}", tries=2)
            except Exception:
                continue
            if rows:
                out.append(rows[0])
        return out

    if game_key:
        with _lock:
            cached_slug = _poly_slugs.get(game_key)
        if cached_slug:
            out = load_with_more(cached_slug)
            if out and poly_event_fits(game, out[0], start_ms):
                return out
            with _lock:
                _poly_slugs.pop(game_key, None)

    for slug in slug_candidates(game or {}):
        try:
            rows = get(f"{GAMMA}/events?slug={urllib.parse.quote(slug)}", tries=2)
        except Exception:
            rows = []
        if rows and poly_event_fits(game, rows[0], start_ms):
            matched_slug = rows[0].get("slug") or slug
            if game_key:
                with _lock:
                    _poly_slugs[game_key] = matched_slug
            return load_with_more(matched_slug, first_event=rows[0])

    queries = [f"{sport} {names[0]} {names[1]}", f"{names[0]} {names[1]}", f"{tokens(names[0])[-1]} {tokens(names[1])[-1]}"]
    if game and game.get("sub"):
        queries.append(str(game["sub"]).split("(")[0])
    nicks = [team_nick(names[0], sport), team_nick(names[1], sport)]
    if all(nicks):
        queries.append(f"{sport} {' '.join(nicks)}")
        queries.append(" ".join(nicks))
    events, seen = [], set()
    for query in queries:
        try:
            data = get(f"{GAMMA}/public-search?q={urllib.parse.quote(query)}", tries=3)
        except Exception:
            continue
        for event in data.get("events") or []:
            key = event.get("slug") or event.get("id")
            if not key or key in seen:
                continue
            seen.add(key)
            events.append(event)
    ranked = []
    for event in events:
        if skip_market(event.get("title") or "") or not poly_event_fits(game, event, start_ms):
            continue
        rank = match_title(matchup, event.get("title") or "", (game or {}).get("sport"))
        if rank < 0.66:
            continue
        when = event.get("startTime") or event.get("eventDate") or event.get("endDate")
        hours = 12
        if when and start_ms:
            try:
                hours = abs(datetime.fromisoformat(str(when).replace("Z", "+00:00")).timestamp() * 1000 - start_ms) / 3600000
            except Exception:
                hours = 12
        if hours > 36:
            continue
        ranked.append((rank - hours / 100, event))
    if not ranked:
        return []
    ranked.sort(key=lambda row: row[0], reverse=True)
    slug = ranked[0][1].get("slug")
    if not slug:
        return []
    if game_key:
        with _lock:
            _poly_slugs[game_key] = slug
    return load_with_more(slug)


def _kalshi_prob(value):
    if value is None or value == "":
        return None
    try:
        x = float(value)
    except Exception:
        return None
    if x > 1.0:
        x = x / 100.0
    if x < 0.0 or x > 1.0:
        return None
    return x


def kalshi_market_mid(market):
    if not isinstance(market, dict):
        return None
    bid = _kalshi_prob(market.get("yes_bid_dollars") if market.get("yes_bid_dollars") is not None else market.get("yes_bid"))
    ask = _kalshi_prob(market.get("yes_ask_dollars") if market.get("yes_ask_dollars") is not None else market.get("yes_ask"))
    if bid is not None and ask is not None and bid > 0.01 and ask < 0.99 and (ask - bid) <= 0.12:
        return (bid + ask) / 2.0
    last = _kalshi_prob(market.get("last_price_dollars") if market.get("last_price_dollars") is not None else market.get("last_price"))
    if last is not None and 0.01 < last < 0.99:
        return last
    return None


def kalshi_candle_open(series_ticker, market_ticker, days=4):
    with _lock:
        if market_ticker in _kalshi_open:
            return _kalshi_open[market_ticker]
    now_ts = int(time.time())
    q = urllib.parse.urlencode({
        "start_ts": now_ts - days * 86400,
        "end_ts": now_ts,
        "period_interval": 60,
    })
    try:
        data = get(f"{KALSHI}/series/{urllib.parse.quote(series_ticker)}/markets/{urllib.parse.quote(market_ticker)}/candlesticks?{q}", tries=2)
    except Exception:
        return None
    time.sleep(0.05)
    candles = (data or {}).get("candlesticks") or []
    tight_open = None
    trade_open = None
    loose_open = None
    for c in candles:
        yb = c.get("yes_bid") or {}
        ya = c.get("yes_ask") or {}
        pr = c.get("price") or {}
        bo = _kalshi_prob(yb.get("open_dollars") if yb.get("open_dollars") is not None else yb.get("open"))
        ao = _kalshi_prob(ya.get("open_dollars") if ya.get("open_dollars") is not None else ya.get("open"))
        po = _kalshi_prob(pr.get("open_dollars") if pr.get("open_dollars") is not None else pr.get("open"))
        if tight_open is None and bo is not None and ao is not None and 0.01 < bo and ao < 0.99 and (ao - bo) <= 0.08:
            tight_open = (bo + ao) / 2.0
            break
        if trade_open is None and po is not None and 0.01 < po < 0.99:
            trade_open = po
        if loose_open is None and bo is not None and ao is not None and 0.01 < bo and ao < 0.99 and (ao - bo) <= 0.16:
            loose_open = (bo + ao) / 2.0
    opener = tight_open if tight_open is not None else (trade_open if trade_open is not None else loose_open)
    if opener is not None or len(candles) >= 2:
        with _lock:
            _kalshi_open[market_ticker] = opener
    return opener


def _interp_half(pairs):
    clean = sorted([(float(x), float(p)) for x, p in pairs if x is not None and p is not None], key=lambda item: item[0])
    if not clean:
        return None
    for i in range(len(clean) - 1):
        x1, p1 = clean[i]
        x2, p2 = clean[i + 1]
        if (p1 >= 0.5 >= p2) or (p1 <= 0.5 <= p2):
            if abs(p1 - p2) < 1e-6:
                return round(x1 * 2) / 2.0
            t = (0.5 - p1) / (p2 - p1)
            return round((x1 + t * (x2 - x1)) * 2) / 2.0
    best_x = min(clean, key=lambda item: abs(item[1] - 0.5))[0]
    return round(best_x * 2) / 2.0


def build_kalshi_lines(game, raw_by_kind, names, prev_lines=None, market_workers=3):
    prev = prev_lines if isinstance(prev_lines, dict) else {}
    days = 7 if game.get("sport") in ("NFL", "NCAAF") else 4
    ml_markets = list(raw_by_kind.get("ml") or [])

    sp_scored = []
    for m in raw_by_kind.get("spread") or []:
        try:
            strike = float(m.get("floor_strike") or 0)
        except Exception:
            continue
        if strike <= 0:
            continue
        side = parse_kalshi("spread", m, names)["side"]
        mid = kalshi_market_mid(m)
        sp_scored.append((abs((mid if mid is not None else 0.0) - 0.5), mid is not None, side, strike, m))
    sp_scored.sort(key=lambda item: (not item[1], item[0]))
    fav_side = sp_scored[0][2] if sp_scored else None
    sp_selected = []
    fav_cnt = 0
    opp_cnt = 0
    for item in sp_scored:
        if item[2] == fav_side and fav_cnt < 4:
            sp_selected.append(item)
            fav_cnt += 1
        elif item[2] != fav_side and opp_cnt < 2:
            sp_selected.append(item)
            opp_cnt += 1
        if fav_cnt >= 4 and opp_cnt >= 2:
            break

    tot_scored = []
    for m in raw_by_kind.get("total") or []:
        try:
            strike = float(m.get("floor_strike") or 0)
        except Exception:
            continue
        if strike <= 0:
            continue
        mid = kalshi_market_mid(m)
        tot_scored.append((abs((mid if mid is not None else 0.0) - 0.5), mid is not None, strike, m))
    tot_scored.sort(key=lambda item: (not item[1], item[0]))
    tot_selected = tot_scored[:5]

    all_tickers = []
    for m in ml_markets:
        if m.get("ticker"):
            all_tickers.append(m["ticker"])
    for item in sp_selected:
        if item[4].get("ticker"):
            all_tickers.append(item[4]["ticker"])
    for item in tot_selected:
        if item[3].get("ticker"):
            all_tickers.append(item[3]["ticker"])
    all_tickers = list(dict.fromkeys(all_tickers))

    open_map = {}
    to_fetch = []
    with _lock:
        for t in all_tickers:
            if t in _kalshi_open:
                open_map[t] = _kalshi_open[t]
            else:
                to_fetch.append(t)

    if to_fetch:
        for ticker in to_fetch:
            series = ticker.split("-")[0]
            open_map[ticker] = kalshi_candle_open(series, ticker, days=days)

    out = {}

    ml_out = {}
    prev_ml = prev.get("ml") if isinstance(prev.get("ml"), dict) else {}
    for m in ml_markets:
        ticker = m.get("ticker")
        if not ticker:
            continue
        side = parse_kalshi("ml", m, names)["side"]
        op = open_map.get(ticker)
        nw = kalshi_market_mid(m)
        if op is not None:
            ml_out[f"{side}Open"] = round(op, 4)
        if nw is not None:
            ml_out[f"{side}Now"] = round(nw, 4)
    if game.get("sport") != "SOCCER":
        if "awayOpen" not in ml_out and "homeOpen" in ml_out:
            ml_out["awayOpen"] = round(1.0 - ml_out["homeOpen"], 4)
        elif "homeOpen" not in ml_out and "awayOpen" in ml_out:
            ml_out["homeOpen"] = round(1.0 - ml_out["awayOpen"], 4)
        if "awayNow" not in ml_out and "homeNow" in ml_out:
            ml_out["awayNow"] = round(1.0 - ml_out["homeNow"], 4)
        elif "homeNow" not in ml_out and "awayNow" in ml_out:
            ml_out["homeNow"] = round(1.0 - ml_out["awayNow"], 4)
    for k, v in prev_ml.items():
        if k not in ml_out and v is not None:
            ml_out[k] = v
    if ml_out:
        out["ml"] = ml_out

    sp_open_pairs = []
    sp_now_pairs = []
    sp_main = None
    for dist, has_mid, side, strike, m in sp_selected:
        ticker = m.get("ticker")
        op = open_map.get(ticker) if ticker else None
        nw = kalshi_market_mid(m)
        x = strike if side == "home" else -strike
        if op is not None:
            sp_open_pairs.append((x, op if side == "home" else (1.0 - op)))
        if nw is not None:
            sp_now_pairs.append((x, nw if side == "home" else (1.0 - nw)))
        if sp_main is None and (has_mid or op is not None):
            sp_main = {
                "mainSide": side,
                "mainStrike": strike,
                "mainOpenProb": round(op, 4) if op is not None else None,
                "mainNowProb": round(nw, 4) if nw is not None else None,
            }
    sp_out = {}
    prev_sp = prev.get("spread") if isinstance(prev.get("spread"), dict) else {}
    h_open = _interp_half(sp_open_pairs)
    h_now = _interp_half(sp_now_pairs)
    if h_open is not None:
        sp_out["homeOpen"] = -h_open if h_open != 0 else 0.0
    if h_now is not None:
        sp_out["homeNow"] = -h_now if h_now != 0 else 0.0
    if sp_main:
        for k, v in sp_main.items():
            if v is not None:
                sp_out[k] = v
    if "homeOpen" not in sp_out and prev_sp.get("homeOpen") is not None:
        sp_out["homeOpen"] = prev_sp["homeOpen"]
    if "homeNow" not in sp_out and prev_sp.get("homeNow") is not None:
        sp_out["homeNow"] = prev_sp["homeNow"]
    if "mainOpenProb" not in sp_out and prev_sp.get("mainSide") == sp_out.get("mainSide") and prev_sp.get("mainStrike") == sp_out.get("mainStrike") and prev_sp.get("mainOpenProb") is not None:
        sp_out["mainOpenProb"] = prev_sp["mainOpenProb"]
    if not sp_out and prev_sp:
        sp_out = dict(prev_sp)
    if sp_out:
        out["spread"] = sp_out

    tot_open_pairs = []
    tot_now_pairs = []
    tot_main = None
    for dist, has_mid, strike, m in tot_selected:
        ticker = m.get("ticker")
        op = open_map.get(ticker) if ticker else None
        nw = kalshi_market_mid(m)
        if op is not None:
            tot_open_pairs.append((strike, op))
        if nw is not None:
            tot_now_pairs.append((strike, nw))
        if tot_main is None and (has_mid or op is not None):
            tot_main = {
                "mainStrike": strike,
                "mainOpenProb": round(op, 4) if op is not None else None,
                "mainNowProb": round(nw, 4) if nw is not None else None,
            }
    tot_out = {}
    prev_tot = prev.get("total") if isinstance(prev.get("total"), dict) else {}
    t_open = _interp_half(tot_open_pairs)
    t_now = _interp_half(tot_now_pairs)
    if t_open is not None:
        tot_out["openLine"] = t_open
    if t_now is not None:
        tot_out["nowLine"] = t_now
    if tot_main:
        for k, v in tot_main.items():
            if v is not None:
                tot_out[k] = v
    if "openLine" not in tot_out and prev_tot.get("openLine") is not None:
        tot_out["openLine"] = prev_tot["openLine"]
    if "nowLine" not in tot_out and prev_tot.get("nowLine") is not None:
        tot_out["nowLine"] = prev_tot["nowLine"]
    if "mainOpenProb" not in tot_out and prev_tot.get("mainStrike") == tot_out.get("mainStrike") and prev_tot.get("mainOpenProb") is not None:
        tot_out["mainOpenProb"] = prev_tot["mainOpenProb"]
    if not tot_out and prev_tot:
        tot_out = dict(prev_tot)
    if tot_out:
        out["total"] = tot_out

    if out:
        out["updatedAt"] = datetime.now(timezone.utc).isoformat()
    return out


def kalshi_settled_score(raw_by_kind, names, start_ms=None):
    settled_states = {"closed", "settled", "finalized", "determined"}
    ml_markets = (raw_by_kind or {}).get("ml") or []
    if not ml_markets:
        return None
    statuses = {str((m or {}).get("status") or "").lower() for m in ml_markets if m}
    if not statuses or not statuses.issubset(settled_states):
        return None
    winner = None
    for m in ml_markets:
        if str((m or {}).get("result") or "").lower() == "yes":
            meta = parse_kalshi("ml", m, names)
            if meta.get("side") in ("home", "away", "tie"):
                winner = meta["side"]
                break
    if not winner:
        return None

    tot_res = {}
    for m in (raw_by_kind or {}).get("total") or []:
        res = str((m or {}).get("result") or "").lower()
        if res not in ("yes", "no"):
            continue
        meta = parse_kalshi("total", m, names)
        st = meta.get("strike")
        if st is None:
            continue
        try:
            k = int(math.floor(float(st)) + 1)
        except (TypeError, ValueError):
            continue
        tot_res[k] = (res == "yes")
    total = None
    if tot_res.get(1) is False:
        total = 0
    else:
        yes_ks = [k for k, v in tot_res.items() if v]
        if yes_ks:
            cand = max(yes_ks)
            if tot_res.get(cand + 1) is False:
                total = cand

    margin = None
    if winner == "tie":
        margin = 0
    else:
        sp_res = {}
        for m in (raw_by_kind or {}).get("spread") or []:
            res = str((m or {}).get("result") or "").lower()
            if res not in ("yes", "no"):
                continue
            meta = parse_kalshi("spread", m, names)
            if meta.get("side") != winner or meta.get("strike") is None:
                continue
            try:
                m_req = int(math.floor(float(meta["strike"])) + 1)
            except (TypeError, ValueError):
                continue
            sp_res[m_req] = (res == "yes")
        if sp_res.get(2) is False:
            margin = 1
        else:
            yes_ms = [k for k, v in sp_res.items() if v]
            if yes_ms:
                cand = max(yes_ms)
                if sp_res.get(cand + 1) is False:
                    margin = cand

    live = {"state": "post", "detail": "Final", "synthetic": True}
    if start_ms:
        live["startMs"] = start_ms
    if total is not None and margin is not None and total >= margin >= 0 and (total + margin) % 2 == 0:
        if winner == "tie":
            live["away"], live["home"] = total // 2, total // 2
        else:
            win_g = (total + margin) // 2
            lose_g = (total - margin) // 2
            if winner == "home":
                live["away"], live["home"] = lose_g, win_g
            else:
                live["away"], live["home"] = win_g, lose_g
    return live


def kalshi_books(game, market_workers=3, started=False):
    names = halves(game["matchup"])
    books = []
    raw_by_kind = {"ml": [], "spread": [], "total": []}
    suffix = "-".join(game["event"].split("-")[1:])
    family = re.sub(r"GAME$", "", game["event"].split("-")[0])
    for kind, ticker in (("ml", f"{family}GAME-{suffix}"), ("spread", f"{family}SPREAD-{suffix}"), ("total", f"{family}TOTAL-{suffix}")):
        if kind != "ml" and game.get("sport") == "SOCCER" and _soccer_all_series:
            series_prefix = ticker.split("-")[0]
            if series_prefix not in _soccer_all_series:
                continue
        try:
            markets = get(f"{KALSHI}/events/{urllib.parse.quote(ticker)}").get("markets") or []
        except Exception:
            continue
        time.sleep(0.08)
        jobs = []
        for market in markets:
            title = f"{market.get('title') or ''} {market.get('yes_sub_title') or ''}"
            if skip_market(title):
                continue
            raw_by_kind[kind].append(market)
            vol = float(market.get("volume_fp") or 0)
            if vol <= 0:
                continue
            key = market["ticker"]
            last_price = float(market.get("last_price_dollars") or 0)
            skip = False
            with _lock:
                if key not in _books:
                    meta = parse_kalshi(kind, market, names)
                    _books[key] = empty_book({**meta, "ticker": key, "source": "Kalshi"})
                else:
                    if last_price > 0:
                        _books[key]["last"] = last_price
                    prev_vol = _books[key].get("lastVol")
                    if _books[key]["primed"] and prev_vol is not None and abs(vol - prev_vol) < 1e-6:
                        books.append(public_book(_books[key]))
                        skip = True
            if not skip:
                jobs.append((key, vol))
        def pull(item):
            key, vol = item
            with _lock:
                book = _books[key]
            try:
                load_kalshi_trades(book)
            except Exception:
                return None
            if not book["primed"]:
                return None
            book["lastVol"] = vol
            return public_book(book)
        if jobs:
            with ThreadPoolExecutor(max_workers=market_workers) as pool:
                for book in pool.map(pull, jobs):
                    if book:
                        books.append(book)
    settled_live = kalshi_settled_score(raw_by_kind, names, start_ms=game.get("startMs"))
    if settled_live:
        game["kalshiLive"] = keep_live(game.get("kalshiLive"), settled_live)
    with _lock:
        _game_books[game["key"]] = [book["ticker"] for book in books]
        prev_lines = _game_lines.get(game["key"])
    is_started = bool(started) or game_started(game)
    if is_started and prev_lines:
        frozen_lines = dict(prev_lines)
        frozen_lines["frozen"] = True
        with _lock:
            _game_lines[game["key"]] = frozen_lines
    else:
        try:
            lines = build_kalshi_lines(game, raw_by_kind, names, prev_lines=prev_lines, market_workers=market_workers)
        except Exception:
            lines = None
        if lines:
            with _lock:
                _game_lines[game["key"]] = lines
    return books


def poly_books(game, market_workers=3):
    names = halves(game["matchup"])
    books = []
    jobs = []
    for event in find_poly(game["matchup"], names, game.get("startMs"), game):
        poly_names = halves(event.get("title") or "") or names
        flipped = poly_flipped(game, event, names, poly_names)
        for market in event.get("markets") or []:
            vol = float(market.get("volume") or 0)
            if not market.get("conditionId") or vol <= 0:
                continue
            meta = classify_poly(market, poly_names)
            if not meta or not poly_book_fits(game, meta.get("label") or market.get("question") or "", event.get("slug")):
                continue
            if flipped and meta.get("side") in ("home", "away"):
                meta["side"] = "away" if meta["side"] == "home" else "home"
            key = f"poly:{market['conditionId']}"
            skip = False
            with _lock:
                if key not in _books:
                    _books[key] = empty_book({**meta, "ticker": key, "conditionId": market["conditionId"], "source": "Polymarket", "slug": event.get("slug")})
                else:
                    if meta.get("last"):
                        _books[key]["last"] = meta["last"]
                    prev_vol = _books[key].get("lastVol")
                    if _books[key]["primed"] and prev_vol is not None and abs(vol - prev_vol) < 0.01:
                        books.append(public_book(_books[key]))
                        skip = True
            if not skip:
                jobs.append((key, vol))
    def pull(item):
        key, vol = item
        with _lock:
            book = _books[key]
        try:
            load_poly_trades(book)
        except Exception:
            return None
        if not book["primed"]:
            return None
        book["lastVol"] = vol
        return public_book(book)
    if jobs:
        with ThreadPoolExecutor(max_workers=market_workers) as pool:
            for book in pool.map(pull, jobs):
                if book:
                    books.append(book)
    with _lock:
        known = _game_books.get(game["key"]) or []
        _game_books[game["key"]] = list(dict.fromkeys(known + [book["ticker"] for book in books]))
    return books


def all_soccer_series():
    try:
        data = get(f"{KALSHI}/series?category=Sports&tags=Soccer", tries=3)
    except Exception:
        return list(SOCCER)
    tickers = {
        str(item.get("ticker") or "")
        for item in (data.get("series") or [])
        if item and item.get("ticker")
    }
    if tickers:
        with _lock:
            _soccer_all_series.update(tickers)
    return sorted({t for t in tickers if t.endswith("GAME")} | CORE_SOCCER)


def kalshi_soccer_timing(markets):
    if not isinstance(markets, list) or not markets:
        return None, None
    start_ms = None
    for m in markets:
        exp = (m or {}).get("expected_expiration_time")
        if exp:
            try:
                exp_ms = int(datetime.fromisoformat(str(exp).replace("Z", "+00:00")).timestamp() * 1000)
                start_ms = exp_ms - 3 * 3600000
                break
            except Exception:
                pass
    statuses = {str((m or {}).get("status") or "").lower() for m in markets if m}
    if statuses and statuses.issubset({"closed", "settled", "finalized"}):
        live = {"state": "post", "detail": "Final", "synthetic": True}
        if start_ms:
            live["startMs"] = start_ms
        return start_ms, live
    if start_ms:
        state = "in" if int(time.time() * 1000) >= start_ms else "pre"
        return start_ms, {"state": state, "detail": "Live" if state == "in" else "", "startMs": start_ms, "synthetic": True}
    return None, None


def discover_soccer(previous_keys=None):
    today = stamp(0)
    hot_stamps = [stamp(delta) for delta in (-1, 0, 1)]
    prev_keys = set(previous_keys or ())
    if not _soccer_all_series:
        all_soccer_series()
    with _lock:
        scan_day = _soccer_scan.get("day") or ""
        scan_at = float(_soccer_scan.get("at") or 0.0)
        cached_hot = list(_soccer_scan.get("hot") or [])
        cursor = int(_soccer_scan.get("cursor") or 0)
    need_full = (scan_day != today) or (time.time() - scan_at >= 3600) or not cached_hot
    us_series = {row[1] for row in US}
    prev_series = {
        k.split("-")[0]
        for k in prev_keys
        if k and k.split("-")[0].endswith("GAME") and k.split("-")[0] not in us_series
    }
    minor = []
    minor_slice = []
    if need_full:
        all_list = all_soccer_series()
        minor = [s for s in all_list if s not in CORE_SOCCER]
        if cursor >= len(minor):
            cursor = 0
        minor_slice = minor[cursor:cursor + 20]
        base_hot = set(cached_hot) if scan_day == today else set()
        series_list = sorted(CORE_SOCCER | base_hot | prev_series | set(minor_slice))
    else:
        series_list = sorted(set(cached_hot) | prev_series)

    def scan_series(series):
        q = urllib.parse.urlencode({"series_ticker": series, "limit": 50, "with_nested_markets": "true"})
        try:
            data = get(f"{KALSHI}/events?{q}", tries=4)
        except Exception:
            return series, series in CORE_SOCCER, []
        events = (data or {}).get("events") or []
        is_hot = False
        board = []
        for event in events:
            ticker = str(event.get("event_ticker") or "")
            if any(s in ticker for s in hot_stamps):
                is_hot = True
            if on_board(ticker):
                board.append((series, event))
        return series, is_hot, board

    new_hot = set()
    collected = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        for series, is_hot, board in pool.map(scan_series, series_list):
            if is_hot:
                new_hot.add(series)
            collected.extend(board)

    with _lock:
        existing_hot = set(_soccer_scan.get("hot") or []) if scan_day == today else set()
        merged_hot = sorted(existing_hot | new_hot)
        if need_full:
            next_cursor = cursor + len(minor_slice)
            if not minor or next_cursor >= len(minor):
                _soccer_scan["cursor"] = 0
                _soccer_scan["day"] = today
                _soccer_scan["at"] = time.time()
            else:
                _soccer_scan["cursor"] = next_cursor
                _soccer_scan["day"] = today
            _soccer_scan["hot"] = merged_hot
        elif new_hot:
            _soccer_scan["hot"] = merged_hot

    games = []
    seen = set()
    for series, event in collected:
        ticker = str(event.get("event_ticker") or "")
        if not ticker or ticker in seen:
            continue
        title = str(event.get("title") or "").split(":")[0]
        parts = re.split(r"\s+vs\.?\s+", title, flags=re.I)
        if len(parts) != 2:
            continue
        mkts = event.get("markets")
        k_start, k_live = kalshi_soccer_timing(mkts)
        if series not in CORE_SOCCER and ticker not in prev_keys:
            if isinstance(mkts, list):
                vol_fp = sum(float(m.get("volume_fp") or 0) for m in mkts)
                if vol_fp < SOCCER_MINOR_VOL:
                    continue
            if k_live and k_live.get("state") in ("in", "post"):
                continue
        seen.add(ticker)
        row_game = {
            "key": ticker,
            "sport": "SOCCER",
            "matchup": f"{parts[1].strip()} VS {parts[0].strip()}",
            "event": ticker,
            "sub": event.get("sub_title") or "",
            "startMs": k_start,
        }
        if k_live:
            row_game["kalshiLive"] = k_live
        games.append(row_game)
    return games


def discover(previous_keys=None):
    games = []
    for sport, game_series, _spread, _total in US:
        try:
            events = todays_events(game_series)
        except Exception:
            events = []
        for event in events:
            ticker = str(event.get("event_ticker") or "")
            if not on_board(ticker):
                continue
            title = str(event.get("title") or "").split(":")[0]
            parts = re.split(r"\s+vs\.?\s+", title, flags=re.I)
            if len(parts) != 2:
                continue
            games.append({
                "key": ticker,
                "sport": sport,
                "matchup": f"{parts[0].strip()} VS {parts[1].strip()}",
                "event": ticker,
                "sub": event.get("sub_title") or "",
                "startMs": None,
            })
    games.extend(discover_soccer(previous_keys=previous_keys))
    return games


def restore_book(raw):
    book = empty_book({
        "ticker": raw.get("ticker"),
        "source": raw.get("source"),
        "kind": raw.get("kind"),
        "side": raw.get("side"),
        "strike": raw.get("strike"),
        "label": raw.get("label"),
        "slug": raw.get("slug"),
        "yesOutcome": raw.get("yesOutcome"),
        "last": raw.get("last") or 0,
        "conditionId": raw.get("conditionId"),
    })
    book["houseYes"] = float(raw.get("houseYes") or 0)
    book["houseNo"] = float(raw.get("houseNo") or 0)
    book["dollars"] = float(raw.get("dollars") or 0)
    book["contracts"] = float(raw.get("contracts") or 0)
    book["trades"] = int(raw.get("trades") or 0)
    book["lastTs"] = int(raw.get("lastTs") or 0)
    raw_vol = raw.get("lastVol")
    book["lastVol"] = float(raw_vol) if raw_vol is not None else None
    book["seen"] = set(raw.get("seen") or [])
    book["primed"] = bool(raw.get("primed"))
    return book


def restore_state():
    global _ready_once
    saved = None
    if os.path.exists(STATE):
        try:
            with open(STATE, encoding="utf-8") as fh:
                saved = json.load(fh)
        except Exception:
            saved = None
    elif r2_enabled():
        raw_gz = r2_get("state/heat_state.json.gz")
        if raw_gz:
            try:
                raw_json = gzip.decompress(raw_gz)
                saved = json.loads(raw_json.decode("utf-8"))
                os.makedirs(os.path.dirname(STATE), exist_ok=True)
                with open(STATE, "wb") as fh:
                    fh.write(raw_json)
                print(f"[heat] restored state from R2 ({len(raw_json)//1024}KB)", flush=True)
            except Exception as err:
                print(f"[heat] failed to restore R2 state: {err}", flush=True)
                saved = None
    if not isinstance(saved, dict):
        return
    for key, raw in (saved.get("books") or {}).items():
        if key and raw:
            _books[key] = restore_book(raw)
    _game_books.update(saved.get("games") or {})
    for ticker, val in (saved.get("kalshiOpen") or {}).items():
        if not ticker:
            continue
        if val is None:
            _kalshi_open[ticker] = None
        else:
            p = _kalshi_prob(val)
            if p is not None:
                _kalshi_open[ticker] = p
    for gkey, ldata in (saved.get("gameLines") or {}).items():
        if gkey and isinstance(ldata, dict):
            _game_lines[gkey] = ldata
    _poly_slugs.update(saved.get("polySlugs") or {})
    raw_arch = saved.get("archivedHorizons")
    if isinstance(raw_arch, dict):
        for gkey, items in raw_arch.items():
            if gkey and isinstance(items, list):
                _archived_horizons[gkey] = {str(x) for x in items if x}
    saved_scan = saved.get("soccerScan")
    if isinstance(saved_scan, dict):
        _soccer_scan["day"] = str(saved_scan.get("day") or "")
        _soccer_scan["at"] = float(saved_scan.get("at") or 0.0)
        _soccer_scan["hot"] = [str(s) for s in (saved_scan.get("hot") or []) if s]
        _soccer_scan["cursor"] = int(saved_scan.get("cursor") or 0)
    _ready_once = bool(saved.get("primed"))


def save_state(force_upload=False):
    global _last_state_upload
    with _lock:
        payload = {
            "primed": _ready_once,
            "books": {
                key: {
                    **public_book(book),
                    "conditionId": book.get("conditionId"),
                    "lastTs": book.get("lastTs") or 0,
                    "lastVol": book.get("lastVol"),
                    "primed": bool(book.get("primed")),
                    "seen": list(book.get("seen") or []),
                }
                for key, book in _books.items()
            },
            "games": dict(_game_books),
            "kalshiOpen": dict(_kalshi_open),
            "gameLines": dict(_game_lines),
            "polySlugs": dict(_poly_slugs),
            "archivedHorizons": {k: sorted(v) for k, v in _archived_horizons.items()},
            "soccerScan": dict(_soccer_scan),
        }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + ".tmp"
    with open(tmp, "wb") as fh:
        fh.write(raw)
    os.replace(tmp, STATE)
    if r2_enabled() and (force_upload or (time.time() - _last_state_upload >= 600)):
        if r2_put("state/heat_state.json.gz", raw, compress=True, content_type="application/gzip"):
            _last_state_upload = time.time()
            print(f"[heat] uploaded state/heat_state.json.gz ({len(raw)//1024}KB raw)", flush=True)


def archive_horizons(games):
    if not r2_enabled() or not games:
        return 0
    now_dt = datetime.now(timezone.utc)
    now_ms = int(now_dt.timestamp() * 1000)
    now_iso = now_dt.isoformat()
    uploaded = 0
    max_per_cycle = 40
    for row in games:
        if uploaded >= max_per_cycle:
            break
        key = row.get("key")
        if not key:
            continue
        books = row.get("books") or []
        if not books:
            continue
        start_ms = row.get("startMs")
        live = row.get("live") or {}
        lstate = str(live.get("state") or "")
        to_capture = []
        with _lock:
            done_set = set(_archived_horizons.get(key) or ())
        if lstate == "post" and "post" not in done_set:
            to_capture.append("post")
        elif start_ms:
            try:
                mins_to_start = (float(start_ms) - now_ms) / 60000.0
            except Exception:
                mins_to_start = None
            if mins_to_start is not None:
                for label, hi_min, lo_min in ARCHIVE_HORIZONS:
                    if label in done_set:
                        continue
                    if lo_min <= mins_to_start <= hi_min:
                        to_capture.append(label)
        if not to_capture:
            continue
        if start_ms:
            try:
                et_date = (datetime.fromtimestamp(float(start_ms) / 1000.0, tz=timezone.utc) - timedelta(hours=5)).strftime("%Y-%m-%d")
            except Exception:
                et_date = (now_dt - timedelta(hours=5)).strftime("%Y-%m-%d")
        else:
            et_date = (now_dt - timedelta(hours=5)).strftime("%Y-%m-%d")
        safe_key = re.sub(r"[^A-Za-z0-9_-]+", "_", str(key))
        for label in to_capture:
            if uploaded >= max_per_cycle:
                break
            snap = {
                "key": key,
                "sport": row.get("sport"),
                "matchup": row.get("matchup"),
                "startMs": start_ms,
                "horizon": label,
                "capturedAt": now_iso,
                "live": live or None,
                "kalshiLines": row.get("kalshiLines"),
                "books": books,
                "pregameBooks": row.get("pregameBooks") or [],
            }
            raw = json.dumps(snap, separators=(",", ":")).encode("utf-8")
            obj_key = f"archive/{et_date}/{safe_key}_{label}.json.gz"
            if r2_put(obj_key, raw, compress=True, extra_headers={"X-Updated-At": now_iso}):
                with _lock:
                    _archived_horizons.setdefault(key, set()).add(label)
                uploaded += 1
    if uploaded:
        print(f"[heat] archived {uploaded} horizon snapshots to R2", flush=True)
    return uploaded


def refresh_known(game):
    keys = _game_books.get(game["key"]) or []
    if not keys or any(not (_books.get(key) or {}).get("primed") for key in keys):
        return None
    books = []
    for key in keys:
        book = _books[key]
        try:
            if book.get("source") == "Kalshi":
                load_kalshi_trades(book)
            else:
                load_poly_trades(book)
        except Exception:
            pass
        if book.get("primed"):
            books.append(public_book(book))
    return books


def publish(games, building, upload_books=True):
    payload = {
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "building": building,
        "primed": _ready_once and not building,
        "ready": len(games),
        "total": _state.get("total") or len(games),
        "games": games,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    with _publish_lock:
        os.makedirs(os.path.dirname(OUT), exist_ok=True)
        tmp = OUT + ".tmp"
        with open(tmp, "wb") as fh:
            fh.write(raw)
        os.replace(tmp, OUT)
    with _lock:
        _state.clear()
        _state.update(payload)
    if upload_books and not building and r2_enabled():
        if r2_put(
            "live/books.json.gz",
            raw,
            compress=True,
            extra_headers={"X-Updated-At": payload["updatedAt"], "X-Games-Count": str(len(games))},
        ):
            notify_local("heat", {"updatedAt": payload["updatedAt"], "games": len(games)})
            print(f"[heat] uploaded live/books.json.gz ({len(games)} games, {len(raw)//1024}KB raw)", flush=True)


def write_live(games, boards):
    stamp = datetime.now(timezone.utc).isoformat()
    lives = {}
    for row in games or []:
        live = match_live(row, boards) or row.get("live")
        if not live:
            continue
        item = dict(live)
        item["updatedAt"] = stamp
        lives[row["key"]] = item
    payload = {"updatedAt": stamp, "games": lives}
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    with _publish_lock:
        os.makedirs(os.path.dirname(LIVE), exist_ok=True)
        tmp = LIVE + ".tmp"
        with open(tmp, "wb") as fh:
            fh.write(raw)
        os.replace(tmp, LIVE)
    if r2_enabled():
        if r2_put(
            "live/live.json.gz",
            raw,
            compress=True,
            extra_headers={"X-Updated-At": stamp, "X-Games-Count": str(len(lives))},
        ):
            notify_local("live", {"updatedAt": stamp, "games": len(lives)})
    return payload


def publish_lives():
    boards = load_scoreboards()
    with _lock:
        snapshot_games = [dict(row) for row in (_state.get("games") or [])]
        building = bool(_state.get("building"))
    games = []
    for row in snapshot_games:
        games.append(attach_pregame(apply_live(row, boards, row), row))
    if games:
        publish(games, building, upload_books=False)
        write_live(games, boards)
    return boards


def prune_state(games):
    keep_games = {row["key"] for row in games or [] if row.get("key")}
    keep_suffixes = {k.split("-", 1)[1] for k in keep_games if "-" in k}
    keep_books = set()
    for row in games or []:
        for book in (row.get("books") or []):
            if book.get("ticker"):
                keep_books.add(book["ticker"])
        for book in (row.get("pregameBooks") or []):
            if book.get("ticker"):
                keep_books.add(book["ticker"])
    with _lock:
        for key in list(_game_books.keys()):
            if key not in keep_games:
                _game_books.pop(key, None)
        for key in list(_game_lines.keys()):
            if key not in keep_games:
                _game_lines.pop(key, None)
        for ticker in list(_kalshi_open.keys()):
            parts = str(ticker).split("-")
            suf = parts[1] if len(parts) >= 2 else ticker
            if suf not in keep_suffixes:
                _kalshi_open.pop(ticker, None)
        for key in list(_poly_slugs.keys()):
            if key not in keep_games:
                _poly_slugs.pop(key, None)
        for key in list(_archived_horizons.keys()):
            if key not in keep_games:
                _archived_horizons.pop(key, None)
        for key in list(_books.keys()):
            if key not in keep_books:
                _books.pop(key, None)


def cycle(batch=False, game_workers=4, quiet=False):
    global _ready_once
    boards = load_scoreboards() if batch else publish_lives()
    all_previous = {row["key"]: row for row in (_state.get("games") or [])}
    t_disc = time.time()
    found = discover(previous_keys=all_previous.keys())
    refreshing = _ready_once and bool(_state.get("games"))
    previous = {key: row for key, row in all_previous.items() if recent_game(row)}
    seen = {game["key"] for game in found}
    for key, row in previous.items():
        if key in seen:
            continue
        found.append({
            "key": key,
            "sport": row.get("sport"),
            "matchup": row.get("matchup"),
            "event": key,
            "sub": row.get("sub") or "",
            "startMs": row.get("startMs"),
        })
    found = [game for game in found if recent_game(all_previous.get(game["key"]) or game)]
    print(f"[heat] discovered {len(found)} games in {time.time() - t_disc:.1f}s (refreshing={refreshing})", flush=True)
    if not refreshing and r2_enabled():
        save_state(force_upload=True)
    kalshi_live_map = {g["key"]: g.get("kalshiLive") for g in found if g.get("kalshiLive")}
    with _lock:
        _state["total"] = len(found)
        if not refreshing:
            _state["building"] = True
            _state["ready"] = 0

    market_workers = 2 if batch else 3

    def fetch_game(game):
        prev = all_previous.get(game["key"]) or {}
        row = {
            "key": game["key"],
            "sport": game["sport"],
            "matchup": game["matchup"],
            "startMs": game.get("startMs") or prev.get("startMs"),
            "books": [],
        }
        apply_live(row, boards, prev, fallback_live=game.get("kalshiLive"))
        game["startMs"] = row.get("startMs") or game.get("startMs")
        started = game_started(row)
        prev_lines = prev.get("kalshiLines") if isinstance(prev.get("kalshiLines"), dict) else None
        if (row.get("live") or {}).get("state") == "post" and prev.get("books") and not ((row.get("live") or {}).get("synthetic") and (row.get("live") or {}).get("away") is None):
            row["books"] = [
                book for book in prev["books"]
                if book.get("source") != "Polymarket" or poly_book_fits(game, book.get("label") or "", book.get("slug"))
            ]
            if prev_lines:
                frozen_lines = dict(prev_lines)
                frozen_lines["frozen"] = True
                row["kalshiLines"] = frozen_lines
            attach_pregame(row, prev)
            return row, True
        books = []
        try:
            books.extend(kalshi_books(game, market_workers=market_workers, started=started))
        except Exception:
            pass
        if game.get("kalshiLive"):
            with _lock:
                kalshi_live_map[game["key"]] = keep_live(kalshi_live_map.get(game["key"]), game["kalshiLive"])
        try:
            books.extend(poly_books(game, market_workers=market_workers))
        except Exception:
            pass
        row["books"] = books
        apply_live(row, boards, prev, fallback_live=game.get("kalshiLive"))
        if game_started(row) and prev_lines:
            frozen_lines = dict(prev_lines)
            frozen_lines["frozen"] = True
            row["kalshiLines"] = frozen_lines
            with _lock:
                _game_lines[game["key"]] = frozen_lines
        else:
            with _lock:
                lines = _game_lines.get(game["key"])
            if not lines and prev_lines:
                lines = prev_lines
            if lines:
                row["kalshiLines"] = lines
        attach_pregame(row, prev)
        return row, False

    done = []
    if batch:
        with ThreadPoolExecutor(max_workers=game_workers) as pool:
            futures = [pool.submit(fetch_game, game) for game in found]
            for fut in as_completed(futures):
                row, kept = fut.result()
                done.append(row)
                tag = "keep" if kept else ("refresh" if refreshing else "count")
                if not quiet or len(done) in (1, len(found)) or len(done) % 10 == 0:
                    print(f"heat cache {tag} {len(done)}/{len(found)} {row['matchup']} books {len(row['books'])}", flush=True)
                if not refreshing and r2_enabled() and len(done) % 25 == 0:
                    save_state(force_upload=True)
    else:
        for game in found:
            row, kept = fetch_game(game)
            done.append(row)
            if refreshing:
                merged = []
                seen_keys = set()
                for item in done:
                    merged.append(item)
                    seen_keys.add(item["key"])
                for key, item in previous.items():
                    if key not in seen_keys:
                        merged.append(apply_live(dict(item), boards, item))
                publish(merged, False)
            else:
                publish(done, True)
            save_state()
            tag = "keep" if kept else ("refresh" if refreshing else "count")
            print(f"heat cache {tag} {len(done)}/{len(found)} {row['matchup']} books {len(row['books'])}", flush=True)
    _ready_once = True
    boards = load_scoreboards()
    done = [attach_pregame(apply_live(dict(row), boards, all_previous.get(row["key"]) or row, fallback_live=kalshi_live_map.get(row["key"])), all_previous.get(row["key"]) or row) for row in done]
    done = [row for row in done if recent_game(row)]
    publish(done, False)
    write_live(done, boards)
    archive_horizons(done)
    prune_state(done)
    save_state(force_upload=not refreshing)


def _fly_live_loop():
    while True:
        time.sleep(20)
        try:
            publish_lives()
        except Exception as err:
            print(f"[heat] live loop error: {err}", flush=True)


def run_fly():
    print(f"[heat] starting fly daemon (data={_BASE_DIR}, r2={'on' if r2_enabled() else 'off'}, notify={'on' if HEAT_NOTIFY_URL else 'off'})", flush=True)
    restore_state()
    if os.path.exists(OUT):
        try:
            with open(OUT, encoding="utf-8") as fh:
                saved = json.load(fh)
            with _lock:
                _state.update(saved)
        except Exception:
            pass
    live_thread = threading.Thread(target=_fly_live_loop, name="heat-live", daemon=True)
    live_thread.start()
    while True:
        t0 = time.time()
        try:
            cycle(batch=True, game_workers=2, quiet=True)
            snap = snapshot()
            print(f"[heat] cycle finished in {time.time() - t0:.1f}s ({len(snap.get('games') or [])} games)", flush=True)
        except Exception as err:
            print(f"[heat] cycle error: {err}", flush=True)
        gc.collect()
        time.sleep(45)


def loop():
    while True:
        try:
            cycle()
        except Exception as err:
            print(f"heat cache error: {err}", flush=True)
        time.sleep(20)


if __name__ == "__main__":
    if "--fly" in sys.argv[1:]:
        run_fly()
    else:
        restore_state()
        if os.path.exists(OUT):
            try:
                with open(OUT, encoding="utf-8") as fh:
                    saved = json.load(fh)
                with _lock:
                    _state.update(saved)
            except Exception:
                pass
        cycle(batch=True)
        save_state(force_upload=True)
        snap = snapshot()
        if snap.get("building") or not snap.get("games"):
            raise SystemExit("heat cache did not finish")
        print(f"wrote {OUT} games {len(snap['games'])}", flush=True)


def start_cache():
    global _started, _ready_once
    if _started:
        return
    _started = True
    restore_state()
    if os.path.exists(OUT):
        try:
            with open(OUT, encoding="utf-8") as fh:
                saved = json.load(fh)
            with _lock:
                _state.update(saved)
            if saved.get("games") and not saved.get("building"):
                _ready_once = _ready_once or bool(_books)
        except Exception:
            pass
    try:
        publish_lives()
    except Exception as err:
        print(f"heat cache live error: {err}", flush=True)
    thread = threading.Thread(target=loop, name="heat-cache", daemon=True)
    thread.start()

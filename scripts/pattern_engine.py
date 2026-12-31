"""Phase 4 Historical Pattern Engine: DuckDB + k-NN analog matching over ROI history + R2 archive snapshots."""
from __future__ import annotations

import gzip
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

try:
    import duckdb
except ImportError:
    duckdb = None

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
ROI_PATH = os.path.join(ROOT, "roi", "games.json")
LOCAL_BOOKS = os.path.join(ROOT, "heat", "books.json")
FEED_DIGEST = os.environ.get("PING_DIGEST_URL", "https://orderbook-pings.fly.dev/digest").strip()
HEAT_API_URL = os.environ.get("HEAT_API_URL", "").strip().rstrip("/")
HEAT_WRITE_TOKEN = os.environ.get("HEAT_WRITE_TOKEN", "").strip()
UA = "orderbook-pattern-engine/1.0"

PRE_HORIZON_RANK = {"T-0": 0, "T-15m": 1, "T-1h": 2, "T-2h": 3, "T-6h": 4, "T-24h": 5}
ARCHIVE_CAP_PER_RUN = 150
K_NEIGHBORS = 25


def r2_enabled():
    return bool(HEAT_API_URL and HEAT_WRITE_TOKEN)


def http_get_bytes(url, auth=False, timeout=25):
    headers = {"User-Agent": UA, "Accept": "*/*"}
    if auth and HEAT_WRITE_TOKEN:
        headers["Authorization"] = f"Bearer {HEAT_WRITE_TOKEN}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read(), res.headers


def r2_get_json_gz(path, auth=False):
    url = f"{HEAT_API_URL}/{path.lstrip('/')}"
    try:
        raw, _ = http_get_bytes(url, auth=auth, timeout=25)
    except urllib.error.HTTPError as err:
        if err.code == 404:
            return None
        print(f"[patterns] GET {path} HTTP {err.code}", flush=True)
        return None
    except Exception as err:
        print(f"[patterns] GET {path} failed: {err}", flush=True)
        return None
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return json.loads(raw.decode("utf-8"))


def r2_put(key, obj, games_count=None):
    if not r2_enabled():
        return False
    raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    body = gzip.compress(raw, compresslevel=6)
    url = f"{HEAT_API_URL}/upload/{urllib.parse.quote(key, safe='/')}"
    headers = {
        "Authorization": f"Bearer {HEAT_WRITE_TOKEN}",
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        "User-Agent": UA,
        "X-Updated-At": datetime.now(timezone.utc).isoformat(),
    }
    if games_count is not None:
        headers["X-Games-Count"] = str(games_count)
    req = urllib.request.Request(url, data=body, headers=headers, method="PUT")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            res.read()
            ok = 200 <= res.status < 300
            if ok:
                print(f"[patterns] uploaded {key} ({len(body)//1024}KB gz, {len(raw)//1024}KB raw)", flush=True)
            return ok
    except Exception as err:
        print(f"[patterns] PUT {key} failed: {err}", flush=True)
        return False


def clamp(v, lo=-1.0, hi=1.0):
    return max(lo, min(hi, float(v)))


def norm_sport(s):
    u = str(s or "").upper().strip()
    if u == "MLS":
        return "SOCCER"
    if u == "NCAAM":
        return "NCAAB"
    if u == "CFB":
        return "NCAAF"
    return u or "OTHER"


def halves(matchup):
    parts = re.split(r"\s+vs\.?\s+", str(matchup or ""), flags=re.I)
    if len(parts) == 2:
        return parts[0].strip(), parts[1].strip()
    return "", ""


STOP_WORDS = {"fc", "afc", "cf", "sc", "the", "city", "united", "st", "saint", "u", "ul", "univ", "university", "state"}


def tokens(name):
    cleaned = re.sub(r"[^a-z0-9]+", " ", str(name or "").lower()).split()
    kept = [w for w in cleaned if len(w) >= 2 and w not in STOP_WORDS]
    return set(kept or [w for w in cleaned if len(w) >= 2])


def name_score(a, b):
    ta, tb = tokens(a), tokens(b)
    if not ta or not tb:
        return 0.0
    hits = 0
    for x in ta:
        if any(x == y or (len(x) >= 4 and len(y) >= 4 and (x.startswith(y) or y.startswith(x))) for y in tb):
            hits += 1
    return hits / min(len(ta), len(tb))


def match_pair(away_a, home_a, away_b, home_b):
    d1, d2 = name_score(away_a, away_b), name_score(home_a, home_b)
    w1, w2 = name_score(away_a, home_b), name_score(home_a, away_b)
    d_ok = min(d1, d2) >= 0.65 or (max(d1, d2) >= 0.95 and min(d1, d2) >= 0.45)
    w_ok = min(w1, w2) >= 0.65 or (max(w1, w2) >= 0.95 and min(w1, w2) >= 0.45)
    d_avg = (d1 + d2) / 2.0
    w_avg = (w1 + w2) / 2.0
    if d_ok and (not w_ok or d_avg >= w_avg):
        return d_avg, False
    if w_ok:
        return w_avg, True
    return 0.0, False


def american_to_prob(odds):
    try:
        o = float(odds)
    except Exception:
        return None
    if o == 0:
        return None
    if o < 0:
        return (-o) / (-o + 100.0)
    return 100.0 / (o + 100.0)


def parse_book_exposure(books):
    dollars = 0.0
    fills = 0
    away_pl = 0.0
    home_pl = 0.0
    best_fav_prob = None
    best_fav_side = None
    spread_home = None
    for b in books or []:
        d = float(b.get("dollars") or 0)
        dollars += d
        fills += int(b.get("trades") or 0)
        kind = str(b.get("kind") or "")
        side = str(b.get("side") or "")
        hy = float(b.get("houseYes") or 0)
        hn = float(b.get("houseNo") or 0)
        if kind in ("ml", "spread"):
            if side == "away":
                away_pl += hy
                home_pl += hn
            elif side == "home":
                home_pl += hy
                away_pl += hn
        if kind == "ml" and side in ("away", "home"):
            last = float(b.get("last") or 0)
            if 0.02 < last < 0.98:
                hp = last if side == "home" else (1.0 - last)
                if best_fav_prob is None:
                    best_fav_prob = max(hp, 1.0 - hp)
                    best_fav_side = "home" if hp >= 0.5 else "away"
        if kind == "spread" and side in ("away", "home") and b.get("strike") is not None:
            last = float(b.get("last") or 0)
            if 0.35 <= last <= 0.65:
                st = float(b.get("strike") or 0)
                if spread_home is None:
                    spread_home = -st if side == "home" else st
    if dollars > 0:
        # Positive skew => house prefers HOME; negative => house prefers AWAY
        net_home_pref = clamp((home_pl - away_pl) / dollars, -1.0, 1.0)
    else:
        net_home_pref = 0.0
    return {
        "dollars": round(dollars, 2),
        "fills": fills,
        "awayPl": away_pl,
        "homePl": home_pl,
        "netHomePref": net_home_pref,
        "favSide": best_fav_side,
        "favProb": best_fav_prob,
        "spreadHome": spread_home,
    }


def eval_pl_at_margin(books, margin_home):
    pl = 0.0
    for b in books or []:
        kind = b.get("kind")
        side = b.get("side")
        hy = float(b.get("houseYes") or 0)
        hn = float(b.get("houseNo") or 0)
        if kind == "ml":
            if side == "home":
                pl += hy if margin_home > 0 else hn
            elif side == "away":
                pl += hy if margin_home < 0 else hn
            elif side == "tie":
                pl += hy if margin_home == 0 else hn
        elif kind == "spread":
            st = b.get("strike")
            if st is None:
                continue
            st = float(st)
            if side == "home":
                pl += hy if margin_home > st else hn
            elif side == "away":
                pl += hy if (-margin_home) > st else hn
    return pl


def compute_heat_rating(books, sport, kalshi_lines):
    if not books:
        return {"heatSide": "", "heatScore": 0, "aligned": False, "beyond": 0, "close": None, "dog": 0}
    is_soccer = norm_sport(sport) == "SOCCER"
    kl = kalshi_lines if isinstance(kalshi_lines, dict) else {}
    sp = kl.get("spread") if isinstance(kl.get("spread"), dict) else {}
    ml = kl.get("ml") if isinstance(kl.get("ml"), dict) else {}
    home_sp = sp.get("homeNow")
    fav_side = None
    if home_sp is not None and float(home_sp) != 0:
        fav_side = "home" if float(home_sp) < 0 else "away"
        line = abs(float(home_sp))
    else:
        hp = ml.get("homeNow")
        ap = ml.get("awayNow")
        if hp is not None and ap is not None:
            fav_side = "home" if float(hp) >= float(ap) else "away"
        else:
            ml_h = [float(b.get("last") or 0) for b in books if b.get("kind") == "ml" and b.get("side") == "home" and float(b.get("last") or 0) > 0]
            ml_a = [float(b.get("last") or 0) for b in books if b.get("kind") == "ml" and b.get("side") == "away" and float(b.get("last") or 0) > 0]
            avg_h = (sum(ml_h) / len(ml_h)) if ml_h else 0.5
            avg_a = (sum(ml_a) / len(ml_a)) if ml_a else 0.5
            fav_side = "home" if avg_h >= avg_a else "away"
        line = 0.0
    sign = 1 if fav_side == "home" else -1

    if is_soccer:
        beyond = eval_pl_at_margin(books, sign * 2) * 0.4 + eval_pl_at_margin(books, sign * 1) * 0.6
        close = eval_pl_at_margin(books, 0)
        dog = eval_pl_at_margin(books, -sign * 1)
        fav = beyond
        row_pls = [beyond, close, dog]
    else:
        cover_m = int(math.floor(line)) + 1
        beyond = sum(eval_pl_at_margin(books, sign * (cover_m + k)) for k in (0, 2, 5)) / 3.0
        if line >= 1:
            hi_c = max(1, int(math.floor(line)))
            ms = [1, max(1, hi_c // 2), hi_c]
            close = sum(eval_pl_at_margin(books, sign * m) for m in ms) / len(ms)
        else:
            close = None
        dog = sum(eval_pl_at_margin(books, -sign * m) for m in (1, 3, 7)) / 3.0
        fav = beyond * 0.75 + (close if close is not None else beyond) * 0.25
        row_pls = [beyond, close if close is not None else beyond, dog]

    span = abs(dog) + abs(fav)
    if span <= 0 or dog == fav:
        return {"heatSide": "", "heatScore": 0, "aligned": False, "beyond": round(beyond), "close": round(close) if close is not None else None, "dog": round(dog)}
    peak = max(abs(x) for x in row_pls if x is not None) or 1.0
    if dog > fav:
        side = "DOG"
        steep = (close is not None) and (dog > close) and (close > beyond)
        if not steep:
            raw = min(0.6, (dog - fav) / span)
        else:
            lift = min(1.0, (dog - close) / peak)
            st = min(1.0, (close - beyond) / peak / 0.18)
            raw = min(1.0, 0.4 * lift + 0.6 * st)
    else:
        side = "FAV"
        steep = (close is not None) and (beyond > close) and (close > dog)
        if steep:
            cov = min(1.0, (beyond - close) / peak / 0.35)
            dg = min(1.0, (close - dog) / peak / 0.5)
            raw = min(1.0, 0.6 * cov + 0.4 * dg)
        elif (close is not None) and (beyond > 0) and (close < 0) and (dog < 0):
            cover_gap = min(1.0, (beyond - max(close, dog)) / peak / 0.85)
            both_red = min(1.0, min(abs(close), abs(dog)) / peak / 0.45)
            raw = min(0.8, 0.5 * cover_gap + 0.3 * both_red)
        else:
            raw = min(0.5, (fav - dog) / span)
    score = max(0, min(10, round(raw * 10)))
    best_pl = max(row_pls)
    worst_pl = min(row_pls)
    best_r = row_pls.index(best_pl)
    worst_r = row_pls.index(worst_pl)
    aligned = (best_pl > 0 and worst_pl < 0) and (
        (side == "FAV" and best_r == 0 and worst_r == 2)
        or (side == "DOG" and worst_r == 0 and best_r == 2)
    )
    fav_cover_aligned = (
        side == "FAV"
        and best_pl > 0
        and worst_pl < 0
        and best_r == 0
        and worst_r > 0
        and (close is not None)
        and beyond > 0
        and close < 0
        and dog < 0
    )
    if not aligned:
        score = min(score, 8 if fav_cover_aligned else 6)
    return {
        "heatSide": side,
        "heatScore": int(score),
        "aligned": aligned,
        "beyond": round(beyond),
        "close": round(close) if close is not None else None,
        "dog": round(dog),
    }


def extract_line_info(kalshi_lines, exp):
    kl = kalshi_lines if isinstance(kalshi_lines, dict) else {}
    sp = kl.get("spread") if isinstance(kl.get("spread"), dict) else {}
    ml = kl.get("ml") if isinstance(kl.get("ml"), dict) else {}

    home_open = sp.get("homeOpen")
    home_now = sp.get("homeNow")
    spread_home = None
    line_move_pts = 0.0
    if home_now is not None:
        spread_home = float(home_now)
    elif exp.get("spreadHome") is not None:
        spread_home = float(exp["spreadHome"])

    if home_open is not None and home_now is not None:
        line_move_pts = float(home_now) - float(home_open)  # negative => moved toward home

    fav_side = None
    if spread_home is not None and abs(spread_home) > 0:
        fav_side = "home" if spread_home < 0 else "away"
    elif ml.get("homeNow") is not None and ml.get("awayNow") is not None:
        fav_side = "home" if float(ml["homeNow"]) >= float(ml["awayNow"]) else "away"
    elif ml.get("homeNow") is not None:
        fav_side = "home" if float(ml["homeNow"]) >= 0.5 else "away"
    elif exp.get("favSide"):
        fav_side = exp["favSide"]
    else:
        fav_side = "home"

    # Line move relative to FAV (positive => moved toward FAV / fav got more expensive)
    line_move_fav = 0.0
    line_move_cents = 0.0
    if fav_side == "home" and ml.get("homeOpen") is not None and ml.get("homeNow") is not None:
        line_move_cents = (float(ml["homeNow"]) - float(ml["homeOpen"])) * 100.0
    elif fav_side == "away" and ml.get("awayOpen") is not None and ml.get("awayNow") is not None:
        line_move_cents = (float(ml["awayNow"]) - float(ml["awayOpen"])) * 100.0
    elif ml.get("homeOpen") is not None and ml.get("homeNow") is not None:
        line_move_cents = -(float(ml["homeNow"]) - float(ml["homeOpen"])) * 100.0

    if home_open is not None and home_now is not None and abs(float(home_now) - float(home_open)) > 1e-6:
        # home_now - home_open < 0 means home got stronger
        home_shift = -(float(home_now) - float(home_open))
        line_move_fav = home_shift if fav_side == "home" else -home_shift
    elif abs(line_move_cents) > 1e-6:
        line_move_fav = line_move_cents / 4.0  # ~4c ML ~ 1 pt spread scaling

    if fav_side == "home":
        fav_prob = float(ml["homeNow"]) if ml.get("homeNow") is not None else exp.get("favProb")
    else:
        fav_prob = float(ml["awayNow"]) if ml.get("awayNow") is not None else exp.get("favProb")

    return {
        "favSide": fav_side,
        "spreadHome": spread_home,
        "spreadAbs": abs(spread_home) if spread_home is not None else 0.0,
        "favProb": fav_prob,
        "lineMovePts": round(line_move_pts, 2),
        "lineMoveCents": round(line_move_cents, 1),
        "lineMoveFav": round(line_move_fav, 2),
    }


def load_roi_history():
    if not os.path.exists(ROI_PATH):
        return []
    try:
        with open(ROI_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        return []
    rows = []
    for g in data.get("games") or []:
        if g.get("status") != "final":
            continue
        score = g.get("score") or {}
        sa, sh = score.get("away"), score.get("home")
        if sa is None or sh is None:
            continue
        try:
            sa, sh = float(sa), float(sh)
        except Exception:
            continue
        sport = norm_sport(g.get("sport"))
        market = str(g.get("market") or "").lower()
        away_line = g.get("awayLine")
        odds = g.get("odds") or {}
        counts = g.get("counts") or {}
        pre = g.get("pre") or {}
        ca, ch = int(counts.get("away") or 0), int(counts.get("home") or 0)
        pa, ph = int(pre.get("away") or 0), int(pre.get("home") or 0)
        ping_total = ca + ch
        if ping_total <= 0:
            continue

        fav_side = None
        spread_abs = 0.0
        dog_covered = None
        line_str = ""
        if market == "spread" and away_line is not None:
            al = float(away_line)
            spread_abs = abs(al)
            fav_side = "away" if al < 0 else "home"
            diff = (sa + al) - sh
            if abs(diff) < 1e-9:
                continue  # push
            away_covered = diff > 0
            dog_covered = away_covered if fav_side == "home" else (not away_covered)
            line_str = f"away {al:+g}"
        else:
            oa, oh = odds.get("away"), odds.get("home")
            p_a = american_to_prob(oa)
            p_h = american_to_prob(oh)
            if p_a is not None and p_h is not None:
                fav_side = "away" if p_a >= p_h else "home"
            else:
                fav_side = "home"
            if abs(sa - sh) < 1e-9:
                continue
            away_won = sa > sh
            dog_covered = away_won if fav_side == "home" else (not away_won)
            line_str = f"ML {oa}/{oh}" if oa is not None and oh is not None else "ML"

        dog_side = "away" if fav_side == "home" else "home"
        fav_pings = ca if fav_side == "away" else ch
        dog_pings = ca if dog_side == "away" else ch
        ping_side = "DOG" if dog_pings >= fav_pings else "FAV"
        ping_share = max(ca, ch) / float(ping_total)
        pre_total = pa + ph
        pre_share = (max(pa, ph) / float(pre_total)) if pre_total > 0 else ping_share

        # Signed ping lean from DOG perspective (-1..+1): positive => DOG pings
        ping_dog_bias = (dog_pings - fav_pings) / float(ping_total)

        start_s = str(g.get("start") or "")[:10]
        rows.append({
            "id": f"roi:{g.get('key')}",
            "source": "roi",
            "date": start_s,
            "sport": sport,
            "matchup": str(g.get("matchup") or f"{g.get('away','')} VS {g.get('home','')}"),
            "line": line_str,
            "spread_abs": round(spread_abs, 2),
            "ping_total": ping_total,
            "ping_share": round(ping_share, 4),
            "pre_share": round(pre_share, 4),
            "ping_side": ping_side,
            "house_skew": 0.0,
            "agreement": 1.0 if ping_dog_bias > 0.1 else (-1.0 if ping_dog_bias < -0.1 else 0.0),
            "line_move": 0.0,
            "log_dollars": 0.0,
            "dog_covered": 1 if dog_covered else 0,
        })
    return rows


def grade_archive_pair(key, pre_snap, post_snap):
    live = (post_snap or {}).get("live") or {}
    sa = live.get("away") if live.get("away") is not None else live.get("awayScore")
    sh = live.get("home") if live.get("home") is not None else live.get("homeScore")
    if sa is None or sh is None:
        return None
    try:
        sa, sh = float(sa), float(sh)
    except Exception:
        return None
    base = pre_snap or post_snap
    books = base.get("pregameBooks") or base.get("books") or []
    exp = parse_book_exposure(books)
    if exp["dollars"] <= 0:
        return None
    li = extract_line_info(base.get("kalshiLines") or (post_snap or {}).get("kalshiLines"), exp)
    fav_side = li["favSide"]
    dog_side = "away" if fav_side == "home" else "home"

    if li["spreadHome"] is not None and abs(li["spreadHome"]) > 0:
        diff = (sh + li["spreadHome"]) - sa
        if abs(diff) < 1e-9:
            return None
        home_covered = diff > 0
        dog_covered = home_covered if fav_side == "away" else (not home_covered)
        line_str = f"home {li['spreadHome']:+g}"
    else:
        if abs(sa - sh) < 1e-9:
            return None
        home_won = sh > sa
        dog_covered = home_won if fav_side == "away" else (not home_won)
        line_str = "ML"

    # Skew relative to DOG: positive => house wants DOG
    house_dog_skew = exp["netHomePref"] if dog_side == "home" else -exp["netHomePref"]
    start_ms = base.get("startMs") or (post_snap or {}).get("startMs")
    if start_ms:
        date_s = (datetime.fromtimestamp(float(start_ms) / 1000.0, tz=timezone.utc) - timedelta(hours=5)).strftime("%Y-%m-%d")
    else:
        date_s = str(base.get("capturedAt") or "")[:10]

    return {
        "id": f"arch:{key}",
        "source": "archive",
        "date": date_s,
        "sport": norm_sport(base.get("sport")),
        "matchup": str(base.get("matchup") or key),
        "line": line_str,
        "spread_abs": round(li["spreadAbs"], 2),
        "ping_total": 0,
        "ping_share": 0.5,
        "pre_share": 0.5,
        "ping_side": "DOG" if house_dog_skew >= 0 else "FAV",
        "house_skew": round(house_dog_skew, 4),
        "agreement": 1.0 if house_dog_skew > 0.05 else (-1.0 if house_dog_skew < -0.05 else 0.0),
        "line_move": round(li["lineMoveFav"], 2),
        "log_dollars": round(math.log10(max(exp["dollars"], 1.0)), 3),
        "dog_covered": 1 if dog_covered else 0,
    }


def load_archive_history():
    if not r2_enabled():
        return []
    state = r2_get_json_gz("state/history_features.json.gz", auth=True)
    if not isinstance(state, dict):
        state = {"seenArchives": [], "archiveGames": {}}
    seen = set(state.get("seenArchives") or [])
    arch_games = dict(state.get("archiveGames") or {})

    # List archive keys
    keys = []
    cursor = None
    for _ in range(10):
        q = {"limit": 1000}
        if cursor:
            q["cursor"] = cursor
        url = f"{HEAT_API_URL}/archive/list?{urllib.parse.urlencode(q)}"
        try:
            raw, _ = http_get_bytes(url, auth=True, timeout=20)
            resp = json.loads(raw.decode("utf-8"))
        except Exception as err:
            print(f"[patterns] archive/list failed: {err}", flush=True)
            break
        for item in resp.get("keys") or []:
            k = item.get("key")
            if k:
                keys.append(k)
        if not resp.get("truncated") or not resp.get("cursor"):
            break
        cursor = resp["cursor"]

    new_keys = [k for k in keys if k not in seen]
    # Group new keys by game key
    by_game = {}
    for k in new_keys[:ARCHIVE_CAP_PER_RUN]:
        fname = k.rsplit("/", 1)[-1]
        m = re.match(r"^(.+)_(T-24h|T-6h|T-2h|T-1h|T-15m|T-0|post)\.json\.gz$", fname)
        if not m:
            seen.add(k)
            continue
        gkey, horizon = m.group(1), m.group(2)
        by_game.setdefault(gkey, []).append((horizon, k))

    downloaded = 0
    changed = False
    for gkey, items in by_game.items():
        # Only pull best pregame + post for each game in this batch
        entry = arch_games.get(gkey) or {}
        for horizon, full_key in sorted(items, key=lambda x: PRE_HORIZON_RANK.get(x[0], 99)):
            try:
                raw, _ = http_get_bytes(f"{HEAT_API_URL}/archive/get/{urllib.parse.quote(full_key, safe='/')}", auth=True, timeout=25)
                if raw[:2] == b"\x1f\x8b":
                    raw = gzip.decompress(raw)
                snap = json.loads(raw.decode("utf-8"))
                downloaded += 1
                seen.add(full_key)
                changed = True
                if horizon == "post":
                    entry["post"] = snap
                else:
                    cur_h = entry.get("preHorizon")
                    if cur_h is None or PRE_HORIZON_RANK.get(horizon, 99) < PRE_HORIZON_RANK.get(cur_h, 99):
                        entry["preHorizon"] = horizon
                        entry["pre"] = snap
            except Exception as err:
                print(f"[patterns] archive get {full_key} failed: {err}", flush=True)
        if entry.get("post"):
            graded = grade_archive_pair(gkey, entry.get("pre"), entry.get("post"))
            if graded:
                entry["graded"] = graded
                # Drop bulky raw snapshots once graded to keep state file tiny
                entry.pop("pre", None)
                entry.pop("post", None)
        arch_games[gkey] = entry

    if changed:
        state["seenArchives"] = sorted(seen)
        state["archiveGames"] = arch_games
        r2_put("state/history_features.json.gz", state)
        print(f"[patterns] processed {downloaded} new archive snapshots ({len(arch_games)} tracked games)", flush=True)

    return [v["graded"] for v in arch_games.values() if isinstance(v, dict) and v.get("graded")]


def load_live_books():
    if HEAT_API_URL:
        data = r2_get_json_gz("books.json", auth=False)
        if data and data.get("games"):
            return data
    if os.path.exists(LOCAL_BOOKS):
        with open(LOCAL_BOOKS, encoding="utf-8") as fh:
            return json.load(fh)
    return {"games": []}


def load_live_pings():
    if not FEED_DIGEST:
        return []
    for attempt in range(2):
        try:
            raw, _ = http_get_bytes(FEED_DIGEST, auth=False, timeout=25)
            data = json.loads(raw.decode("utf-8"))
            return data.get("alerts") or []
        except Exception as err:
            if attempt == 0:
                time.sleep(2)
                continue
            print(f"[patterns] digest fetch failed: {err}", flush=True)
    return []


def _is_pre1h_alert(alert):
    t = str(alert.get("timeText") or "").strip().lower()
    if not t:
        return False
    if "live" in t or "started" in t or "about to tip" in t:
        return False
    if re.search(r"\d+\s*d", t) or re.search(r"\d+\s*h", t):
        m_h = re.search(r"(\d+)\s*h", t)
        m_m = re.search(r"(\d+)\s*m", t)
        if not re.search(r"\d+\s*d", t) and m_h:
            mins = int(m_h.group(1)) * 60 + (int(m_m.group(1)) if m_m else 0)
            return mins <= 60
        return False
    m_m = re.search(r"(\d+)\s*m", t)
    return bool(m_m and int(m_m.group(1)) <= 60)


def group_pings(alerts):
    groups = {}
    for a in alerts or []:
        if not a or a.get("kind") == "total":
            continue
        sport = norm_sport(a.get("sport") or a.get("league"))
        matchup = str(a.get("matchup") or "")
        away, home = halves(matchup)
        if not away or not home:
            continue
        gk = a.get("gameId") or f"{sport}|{matchup.upper()}"
        grp = groups.setdefault(gk, {
            "sport": sport, "away": away, "home": home,
            "awayCount": 0, "homeCount": 0,
            "pre1hAway": 0, "pre1hHome": 0,
            "firstPing": None,
        })
        team = str(a.get("team") or "")
        is_away = name_score(team, away) >= name_score(team, home)
        if is_away:
            grp["awayCount"] += 1
            if _is_pre1h_alert(a):
                grp["pre1hAway"] += 1
        else:
            grp["homeCount"] += 1
            if _is_pre1h_alert(a):
                grp["pre1hHome"] += 1
        ts = str(a.get("ts") or "")
        if ts and (grp["firstPing"] is None or ts < grp["firstPing"]["ts"]):
            grp["firstPing"] = {"team": team, "take": str(a.get("take") or team), "ts": ts}
    return list(groups.values())


def match_pings_for_game(game, ping_groups):
    sport = norm_sport(game.get("sport"))
    away, home = halves(game.get("matchup"))
    empty = (0, 0, 0, 0, None)
    if not away or not home:
        return empty
    best = (0.0, *empty)
    for grp in ping_groups:
        if grp["sport"] and sport and grp["sport"] != sport:
            continue
        sc, swapped = match_pair(away, home, grp["away"], grp["home"])
        if sc > best[0]:
            if swapped:
                best = (sc, grp["homeCount"], grp["awayCount"], grp["pre1hHome"], grp["pre1hAway"], grp["firstPing"])
            else:
                best = (sc, grp["awayCount"], grp["homeCount"], grp["pre1hAway"], grp["pre1hHome"], grp["firstPing"])
    return best[1:]


def classify_archetype(dollars, house_skew_dog, ping_total, ping_share, agreement, line_move_fav):
    if ping_total >= 3 and agreement > 0 and (abs(line_move_fav) >= 0.5 or abs(house_skew_dog) >= 0.08):
        return "SHARP CONFLUENCE"
    if dollars >= 75000 and abs(house_skew_dog) >= 0.12:
        return "BOOK TRAP"
    if abs(line_move_fav) >= 1.5:
        return "REVERSE STEAM"
    if ping_total >= 6 and ping_share >= 0.72:
        return "PING SURGE"
    if house_skew_dog >= 0.08:
        return "DOG HEAT SKEW"
    if house_skew_dog <= -0.08:
        return "FAV HEAT SKEW"
    return "BALANCED"


def run_knn(history, target, scope_sport):
    same_sport = [r for r in history if r["sport"] == scope_sport]
    if len(same_sport) >= 15:
        pool = same_sport
        scope = scope_sport
    else:
        pool = history
        scope = "ALL"

    if not pool:
        return {
            "scope": scope,
            "sample": 0,
            "dogWins": 0,
            "dogLosses": 0,
            "dogWinPct": 50.0,
            "analogs": [],
        }

    def vec(r):
        return (
            float(r["spread_abs"]) / 15.0,
            float(r["ping_share"]),
            min(float(r["ping_total"]), 30.0) / 30.0,
            float(r["house_skew"]),
            float(r["agreement"]),
            clamp(float(r["line_move"]) / 5.0, -2.0, 2.0),
        )

    tv = vec(target)
    scored = []
    for r in pool:
        rv = vec(r)
        dist = math.sqrt(sum((a - b) ** 2 for a, b in zip(tv, rv)))
        scored.append((dist, r))
    scored.sort(key=lambda x: x[0])
    top = scored[: min(K_NEIGHBORS, len(scored))]

    dog_wins = sum(1 for _, r in top if r["dog_covered"] == 1)
    dog_losses = len(top) - dog_wins
    dog_win_pct = round(100.0 * dog_wins / max(len(top), 1), 1)
    analogs = []
    for dist, r in top[:3]:
        sim = round(100.0 * max(0.0, 1.0 - dist / 3.0))
        analogs.append({
            "date": r["date"],
            "sport": r["sport"],
            "matchup": r["matchup"],
            "line": r["line"],
            "side": r["ping_side"],
            "won": bool(r["dog_covered"] == 1),
            "sim": sim,
        })
    return {
        "scope": scope,
        "sample": len(top),
        "dogWins": dog_wins,
        "dogLosses": dog_losses,
        "dogWinPct": dog_win_pct,
        "analogs": analogs,
    }


def load_into_duckdb(history):
    if duckdb is None or not history:
        return history
    con = duckdb.connect(":memory:")
    con.execute("""
        CREATE TABLE history_games (
            id VARCHAR, source VARCHAR, date VARCHAR, sport VARCHAR, matchup VARCHAR,
            line VARCHAR, spread_abs DOUBLE, ping_total INTEGER, ping_share DOUBLE,
            pre_share DOUBLE, ping_side VARCHAR, house_skew DOUBLE, agreement DOUBLE,
            line_move DOUBLE, log_dollars DOUBLE, dog_covered INTEGER
        )
    """)
    con.executemany(
        "INSERT INTO history_games VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                r["id"], r["source"], r["date"], r["sport"], r["matchup"], r["line"],
                float(r["spread_abs"]), int(r["ping_total"]), float(r["ping_share"]),
                float(r["pre_share"]), r["ping_side"], float(r["house_skew"]),
                float(r["agreement"]), float(r["line_move"]), float(r["log_dollars"]),
                int(r["dog_covered"]),
            )
            for r in history
        ],
    )
    summary = con.execute("SELECT COUNT(*), SUM(dog_covered) FROM history_games").fetchone()
    print(f"[patterns] DuckDB loaded {summary[0]} graded games (dog cover base: {100.0 * (summary[1] or 0) / max(summary[0], 1):.1f}%)", flush=True)
    rows = con.execute("SELECT * FROM history_games").fetchall()
    cols = [d[0] for d in con.description]
    con.close()
    return [dict(zip(cols, row)) for row in rows]


def load_ledger_history(existing_arch_ids):
    if not r2_enabled():
        return []
    ledger = r2_get_json_gz("state/ai_ledger.json.gz", auth=True)
    if not isinstance(ledger, dict):
        return []
    rows = []
    for key, h in (ledger.get("heatGraded") or {}).items():
        if not isinstance(h, dict):
            continue
        if f"arch:{key}" in existing_arch_ids:
            continue
        if h.get("dogCovered") is None:
            continue
        skew = float(h.get("houseSkewPct") or 0.0)
        spread_h = h.get("spreadHome")
        line_str = f"home {float(spread_h):+g}" if spread_h is not None and abs(float(spread_h)) > 0 else "ML"
        rows.append({
            "id": f"heat:{key}",
            "source": "ledger",
            "date": str(h.get("date") or ""),
            "sport": norm_sport(h.get("sport")),
            "matchup": str(h.get("matchup") or key),
            "line": line_str,
            "spread_abs": round(float(h.get("spreadAbs") or 0.0), 2),
            "ping_total": int(h.get("pingTotal") or 0),
            "ping_share": 0.5,
            "pre_share": 0.5,
            "ping_side": str(h.get("pingSide") or h.get("houseNeed") or "DOG"),
            "house_skew": round(skew, 4),
            "agreement": 1.0 if skew > 0.05 else (-1.0 if skew < -0.05 else 0.0),
            "line_move": round(float(h.get("lineMoveFav") or 0.0), 2),
            "log_dollars": round(math.log10(max(float(h.get("dollars") or 1.0), 1.0)), 3),
            "dog_covered": 1 if h.get("dogCovered") == 1 else 0,
        })
    return rows


def main():
    roi_hist = load_roi_history()
    arch_hist = load_archive_history()
    arch_ids = {r["id"] for r in arch_hist}
    ledger_hist = load_ledger_history(arch_ids)
    history = load_into_duckdb(roi_hist + arch_hist + ledger_hist)
    history_total = len(history)
    print(f"[patterns] history pool: {len(roi_hist)} roi + {len(arch_hist)} archive + {len(ledger_hist)} heat-ledger = {history_total} graded", flush=True)

    books_data = load_live_books()
    games = books_data.get("games") or []
    ping_groups = group_pings(load_live_pings())
    print(f"[patterns] scoring {len(games)} live games ({len(ping_groups)} ping groups)", flush=True)

    out_games = {}
    for g in games:
        key = g.get("key")
        if not key:
            continue
        sport = norm_sport(g.get("sport"))
        away, home = halves(g.get("matchup"))
        raw_books = g.get("pregameBooks") or g.get("books") or []
        exp = parse_book_exposure(raw_books)
        li = extract_line_info(g.get("kalshiLines"), exp)
        fav_side = li["favSide"]
        dog_side = "away" if fav_side == "home" else "home"

        pa, ph, pre1h_a, pre1h_h, first_ping = match_pings_for_game(g, ping_groups)
        ping_total = pa + ph
        fav_pings = pa if fav_side == "away" else ph
        dog_pings = pa if dog_side == "away" else ph
        if ping_total > 0:
            ping_side = "DOG" if dog_pings >= fav_pings else "FAV"
            ping_share = max(pa, ph) / float(ping_total)
        else:
            ping_side = "NONE"
            ping_share = 0.5

        # House skew relative to DOG (positive => house wants DOG)
        house_skew_dog = exp["netHomePref"] if dog_side == "home" else -exp["netHomePref"]
        house_need_side = "DOG" if house_skew_dog >= 0 else "FAV"

        if ping_total > 0 and exp["dollars"] > 0 and abs(house_skew_dog) >= 0.03:
            agreement = 1.0 if ping_side == house_need_side else -1.0
        elif ping_total > 0:
            agreement = 1.0 if ping_side == "DOG" else -1.0
        elif abs(house_skew_dog) >= 0.05:
            agreement = 1.0 if house_need_side == "DOG" else -1.0
        else:
            agreement = 0.0

        archetype = classify_archetype(
            exp["dollars"], house_skew_dog, ping_total, ping_share, agreement, li["lineMoveFav"]
        )

        target = {
            "spread_abs": li["spreadAbs"],
            "ping_share": ping_share,
            "ping_total": ping_total,
            "house_skew": house_skew_dog,
            "agreement": agreement,
            "line_move": li["lineMoveFav"],
        }
        knn = run_knn(history, target, sport)
        dog_pct = knn["dogWinPct"]
        if knn["sample"] >= 5 and dog_pct >= 54.0:
            lean = "DOG"
            win_pct = dog_pct
            record = f"{knn['dogWins']}-{knn['dogLosses']}"
        elif knn["sample"] >= 5 and dog_pct <= 46.0:
            lean = "FAV"
            win_pct = round(100.0 - dog_pct, 1)
            record = f"{knn['dogLosses']}-{knn['dogWins']}"
        else:
            lean = "PASS"
            win_pct = dog_pct if dog_pct >= 50.0 else round(100.0 - dog_pct, 1)
            record = f"{knn['dogWins']}-{knn['dogLosses']}"

        # Est. flat -110 ROI %: p * (100/110) - (1-p)
        p = win_pct / 100.0
        edge_pct = round((p * (100.0 / 110.0) - (1.0 - p)) * 100.0, 1)

        dog_team = home if dog_side == "home" else away
        fav_team = home if fav_side == "home" else away
        lean_team = dog_team if lean == "DOG" else (fav_team if lean == "FAV" else "No edge")

        parts = []
        if exp["dollars"] > 0:
            parts.append(f"House wants {house_need_side} ({abs(house_skew_dog)*100:.0f}% skew on ${exp['dollars']/1000:.0f}K)")
        if ping_total > 0:
            parts.append(f"Pings {ping_side} {max(pa,ph)}/{ping_total}")
        if abs(li["lineMovePts"]) >= 0.5:
            parts.append(f"Spread {li['lineMovePts']:+.1f}pt")
        elif abs(li["lineMoveCents"]) >= 2.0:
            parts.append(f"ML {li['lineMoveCents']:+.0f}c")
        signal = " · ".join(parts) if parts else "Thin book / waiting for flow"

        kl_sp = ((g.get("kalshiLines") or {}).get("spread") or {})
        hr = compute_heat_rating(raw_books, g.get("sport"), g.get("kalshiLines"))
        out_games[key] = {
            "archetype": archetype,
            "lean": lean,
            "leanTeam": lean_team,
            "winPct": win_pct,
            "record": record,
            "edgePct": edge_pct,
            "sample": knn["sample"],
            "historyTotal": history_total,
            "scope": knn["scope"],
            "dollars": round(exp["dollars"]),
            "houseSkewPct": round(house_skew_dog, 3),
            "houseNeed": house_need_side,
            "heatSide": hr["heatSide"],
            "heatScore": hr["heatScore"],
            "houseAwayPl": round(exp["awayPl"]),
            "houseHomePl": round(exp["homePl"]),
            "awayTeam": away,
            "homeTeam": home,
            "dogTeam": dog_team,
            "favTeam": fav_team,
            "awayPings": pa,
            "homePings": ph,
            "pre1hAway": pre1h_a,
            "pre1hHome": pre1h_h,
            "firstPing": first_ping,
            "spreadHomeOpen": kl_sp.get("homeOpen"),
            "spreadHomeNow": kl_sp.get("homeNow"),
            "pingTotal": ping_total,
            "pingSide": ping_side,
            "agreement": int(agreement),
            "signal": signal,
            "analogs": knn["analogs"],
        }

    payload = {
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "engine": "duckdb" if duckdb is not None else "python",
        "historyTotal": history_total,
        "roiCount": len(roi_hist),
        "archiveCount": len(arch_hist),
        "games": out_games,
    }
    if r2_enabled():
        r2_put("live/patterns.json.gz", payload, games_count=len(out_games))
    else:
        out_path = os.path.join(ROOT, "heat", "patterns.json")
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, separators=(",", ":"))
        print(f"[patterns] wrote local {out_path} ({len(out_games)} games)", flush=True)


if __name__ == "__main__":
    main()

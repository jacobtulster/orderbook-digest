"""Phase 3 Event-Driven 3-Role AI Analyst (Signal Hunter -> Skeptic -> Verdict) via Gemini API."""
from __future__ import annotations

import gzip
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from pattern_engine import compute_heat_rating, group_pings, halves, load_live_pings, match_pings_for_game

HEAT_API_URL = os.environ.get("HEAT_API_URL", "").strip().rstrip("/")
HEAT_WRITE_TOKEN = os.environ.get("HEAT_WRITE_TOKEN", "").strip()
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite").strip() or "gemini-3.5-flash-lite"
FEED_DIGEST = os.environ.get("PING_DIGEST_URL", "https://orderbook-pings.fly.dev/digest").strip()
FORCE_REANALYZE = os.environ.get("FORCE_REANALYZE", "").strip() in ("1", "true", "yes")
DOCTRINE_PATH = os.path.join(os.path.dirname(__file__), "ai_doctrine.json")
UA = "orderbook-ai-analyst/1.0"

BATCH_SIZE = 12
COOLDOWN_SEC = 900  # 15 min per game between event-driven re-runs

SYSTEM_INSTRUCTION = (
    "You are a 3-role sharp sports-betting trading desk analyzing orderbook heat maps, "
    "Kalshi opening-to-current line movement, orderbook ping imbalances, and historical k-NN analogs. "
    "For each game, produce concise, numbers-grounded analysis with three roles:\n"
    "- hunter: 1 punchy sentence arguing the strongest directional edge (pings + heat-map P/L/skew).\n"
    "- skeptic: 1 punchy sentence identifying the biggest risk (especially line movement against the dog, trap, or thin book).\n"
    "- verdict: 1 punchy sentence final call synthesizing both (take side or Pass).\n"
    "Be decisive when Pings AND Heat Map strongly align on the same side (7-10/10 confidence per doctrine). "
    "Signal priority order: #1 Orderbook Pings > #2 Open-to-Close Line Movement > #3 Heat Map exposure. "
    "Pass only when heat maps are balanced with no line edge, pings actively oppose the lean, or large-sample evidence is negative — never Pass solely due to small early handle in NCAAB/soccer. "
    "All analysis is strictly PREGAME ONLY (opening-to-current pregame lines before tipoff). Never reference live scores or in-game live line drops. "
    "Read `pingsSummary` and `lineMoveSummary` verbatim—NEVER swap which team owns the pings. Shorter American odds (+182→+160 or -125→-141) mean positive steam TOWARD that team; longer odds (+153→+174) mean drifting AGAINST. When #1 Pings AND #2 Line Movement both align on Team A while #3 Heat Map favors Team B, #1 + #2 outrank #3: back Team A (6-8/10) and have Skeptic flag the opposing heat-map exposure. "
    "Follow `heatMapSummary` and `pillarScoreboard` verbatim—NEVER contradict which team the house/heat map wants, and NEVER pick a side that opposes BOTH strong #1 Pings AND #3 Heat Map. When #1 Strong Pings + #3 Strong Heat Map align on Team A while #2 Line Move mildly favors Team B, back Team A at 8/10 (Skeptic flags the mild steam headwind). When #1 Strong Pings + #2 Line Move align on Team A while #3 Heat Map opposes, back Team A at 6-7/10 (Skeptic flags the opposing heat map). "
    "Your `pick` and `side` MUST match the exact team recommended in your `verdict`—never output one team in `pick` and the opposite team in `verdict`. "
    "Use the exact `heatMapRating` (matching the card's Heat map FAV/DOG X/10 chip) and `formulaGuide` (Open→Close + Heat map X/10 + Pings boost) as your scoring anchor; you may adjust by at most ±1 based on k-NN/Playbook context."
)

RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "games": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "key": {"type": "string"},
                    "hunter": {"type": "string"},
                    "skeptic": {"type": "string"},
                    "verdict": {"type": "string"},
                    "side": {"type": "string", "enum": ["away", "home", "pass"]},
                    "pick": {"type": "string"},
                    "confidence": {"type": "integer", "minimum": 1, "maximum": 10},
                },
                "required": ["key", "hunter", "skeptic", "verdict", "side", "pick", "confidence"],
            },
        }
    },
    "required": ["games"],
}


def r2_get_json(path):
    url = f"{HEAT_API_URL}/{path.lstrip('/')}"
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
            raw = res.read()
            if raw[:2] == b"\x1f\x8b":
                raw = gzip.decompress(raw)
            return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as err:
        if err.code == 404:
            return None
        print(f"[ai] GET {path} HTTP {err.code}", flush=True)
        return None
    except Exception as err:
        print(f"[ai] GET {path} failed: {err}", flush=True)
        return None


def r2_put(key, obj, games_count=None):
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
    with urllib.request.urlopen(req, timeout=30) as res:
        res.read()
        print(f"[ai] uploaded {key} ({len(body)//1024}KB gz, {games_count} games)", flush=True)
        return 200 <= res.status < 300


def is_pregame(game, now_ms, live_override=None):
    for lv in (live_override, (game or {}).get("live")):
        if isinstance(lv, dict) and str(lv.get("state") or "").lower() in ("in", "post"):
            return False
    start_ms = (game or {}).get("startMs")
    if start_ms is not None:
        try:
            if float(start_ms) <= float(now_ms):
                return False
        except (TypeError, ValueError):
            pass
    return True


def time_bucket(game):
    live = game.get("live") or {}
    if live.get("state") == "in":
        return "live"
    start_ms = game.get("startMs")
    if not start_ms:
        return "unknown"
    mins = (float(start_ms) - time.time() * 1000.0) / 60000.0
    if mins <= 0:
        return "live"
    if mins <= 30:
        return "<30m"
    if mins <= 120:
        return "<2h"
    if mins <= 360:
        return "2-6h"
    return ">6h"


def prob_to_american(p):
    if p is None:
        return None
    try:
        v = float(p)
    except (TypeError, ValueError):
        return None
    if v <= 0 or v >= 1:
        return None
    v = max(0.02, min(0.98, v))
    odds = -round((100.0 * v) / (1.0 - v)) if v >= 0.5 else round((100.0 * (1.0 - v)) / v)
    return f"+{odds}" if odds > 0 else str(odds)


def overlay_live_pings(game, pat, ping_groups):
    eff = dict(pat) if isinstance(pat, dict) else {}
    away_t, home_t = halves(game.get("matchup") or "")
    if not eff.get("awayTeam") and away_t:
        eff["awayTeam"] = away_t
    if not eff.get("homeTeam") and home_t:
        eff["homeTeam"] = home_t
    if not ping_groups:
        return eff if eff else None
    ap, hp, pre_a, pre_h, first_ping = match_pings_for_game(game, ping_groups)
    eff["awayPings"] = int(ap)
    eff["homePings"] = int(hp)
    eff["pre1hAway"] = int(pre_a)
    eff["pre1hHome"] = int(pre_h)
    eff["firstPing"] = first_ping
    total = int(ap) + int(hp)
    eff["pingTotal"] = total

    fav_side = None
    if eff.get("favTeam") and eff.get("awayTeam") and eff.get("homeTeam"):
        if eff["favTeam"] == eff["awayTeam"]:
            fav_side = "away"
        elif eff["favTeam"] == eff["homeTeam"]:
            fav_side = "home"
    if not fav_side:
        kl = game.get("kalshiLines") or {}
        sp = kl.get("spread") or {}
        ml = kl.get("ml") or {}
        if sp.get("homeNow") is not None and float(sp["homeNow"]) != 0:
            fav_side = "home" if float(sp["homeNow"]) < 0 else "away"
        elif ml.get("homeNow") is not None and ml.get("awayNow") is not None:
            fav_side = "home" if float(ml["homeNow"]) >= float(ml["awayNow"]) else "away"
        else:
            fav_side = "home"

    fav_p = int(ap) if fav_side == "away" else int(hp)
    dog_p = int(hp) if fav_side == "away" else int(ap)
    if total == 0:
        eff["pingSide"] = "NONE"
    elif fav_p > dog_p:
        eff["pingSide"] = "FAV"
    elif dog_p > fav_p:
        eff["pingSide"] = "DOG"
    else:
        eff["pingSide"] = "SPLIT"

    sig = str(eff.get("signal") or "").strip()
    if sig:
        parts = [p.strip() for p in sig.split("·") if p.strip() and not re.match(r"^Pings\b", p.strip(), re.I)]
        if total > 0:
            parts.append(f"Pings {eff['pingSide']} {max(int(ap), int(hp))}/{total}")
        eff["signal"] = " · ".join(parts)
    return eff


def build_pings_summary(game, pat):
    away_t = (pat or {}).get("awayTeam") or halves(game.get("matchup") or "")[0] or "Away"
    home_t = (pat or {}).get("homeTeam") or halves(game.get("matchup") or "")[1] or "Home"
    ap = int((pat or {}).get("awayPings") or 0)
    hp = int((pat or {}).get("homePings") or 0)
    total = ap + hp
    if total == 0:
        return "0-0 neutral pings (no pings on either side)"
    fav_t = (pat or {}).get("favTeam") or ""
    dog_t = (pat or {}).get("dogTeam") or ""
    away_role = "AWAY/FAV" if fav_t == away_t else ("AWAY/DOG" if dog_t == away_t else "AWAY")
    home_role = "HOME/FAV" if fav_t == home_t else ("HOME/DOG" if dog_t == home_t else "HOME")
    base = f"{home_t} ({home_role}): {hp} pings vs {away_t} ({away_role}): {ap} pings"
    gap = abs(hp - ap)
    win_p = max(hp, ap)
    lose_p = min(hp, ap)
    win_team = home_t if hp > ap else away_t
    pre_a = int((pat or {}).get("pre1hAway") or 0)
    pre_h = int((pat or {}).get("pre1hHome") or 0)
    pre_win = pre_h if hp > ap else pre_a
    if hp == ap:
        verdict = f"SPLIT PINGS ({hp}-{ap})"
    elif gap >= 4 or (win_p >= 5 and win_p >= lose_p * 2) or (win_p >= 3 and win_p >= lose_p * 2 and pre_win >= 2):
        verdict = f"PINGS STRONGLY FAVOR {win_team} ({win_p}-{lose_p})"
    elif gap == 3 or (win_p >= 3 and win_p >= lose_p * 2):
        verdict = f"PINGS FAVOR {win_team} ({win_p}-{lose_p})"
    else:
        verdict = f"SMALL PING LEAN to {win_team} ({win_p}-{lose_p} — tiny boost only)"
    if pre_a + pre_h > 0:
        pre_txt = f"; 1hr-before pings: {home_t} {pre_h} - {away_t} {pre_a}"
    else:
        pre_txt = "; 1hr-before pings: 0-0 (last-hour only — smaller weight)"
    fp = (pat or {}).get("firstPing")
    fp_txt = ""
    if isinstance(fp, dict) and fp.get("take"):
        fp_txt = f"; First Ping: {fp['take']}"
    return f"{base} — {verdict}{pre_txt}{fp_txt}"


def build_line_move_summary(game, pat):
    kl = game.get("kalshiLines") or {}
    sp = kl.get("spread") or {}
    ml = kl.get("ml") or {}
    away_t = (pat or {}).get("awayTeam") or halves(game.get("matchup") or "")[0] or "Away"
    home_t = (pat or {}).get("homeTeam") or halves(game.get("matchup") or "")[1] or "Home"
    parts = []
    ho, hn = sp.get("homeOpen"), sp.get("homeNow")
    if ho is not None and hn is not None:
        ho_f, hn_f = float(ho), float(hn)
        if ho_f == 0 and hn_f == 0:
            parts.append("Spread PK (0)")
        else:
            diff = round(hn_f - ho_f, 1)
            toward = home_t if diff < 0 else (away_t if diff > 0 else "flat")
            if diff == 0:
                parts.append(f"Spread {home_t} {hn_f:+g} (flat)")
            else:
                parts.append(f"Spread {home_t} {ho_f:+g}→{hn_f:+g} ({diff:+g}pt toward {toward})")
    ml_parts = []
    for label, ok, nk in ((home_t, "homeOpen", "homeNow"), (away_t, "awayOpen", "awayNow")):
        op, np_ = ml.get(ok), ml.get(nk)
        if op is not None and np_ is not None:
            o_am, n_am = prob_to_american(op), prob_to_american(np_)
            dp = round((float(np_) - float(op)) * 100.0, 1)
            if dp >= 0.5:
                ml_parts.append(f"{label} ML {o_am}→{n_am} (POSITIVE STEAM / shortened, {dp:+.1f}% prob toward {label})")
            elif dp <= -0.5:
                ml_parts.append(f"{label} ML {o_am}→{n_am} (drifted weaker / lengthened, {dp:+.1f}% prob against {label})")
            else:
                ml_parts.append(f"{label} ML {n_am} (flat)")
    if ml_parts:
        parts.append("; ".join(ml_parts))
    return " · ".join(parts) if parts else "No line movement data"


def _heat_side_info(game, pat):
    away_t = (pat or {}).get("awayTeam") or halves(game.get("matchup") or "")[0] or "Away"
    home_t = (pat or {}).get("homeTeam") or halves(game.get("matchup") or "")[1] or "Home"
    fav_t = (pat or {}).get("favTeam") or ""
    dog_t = (pat or {}).get("dogTeam") or ""
    house_need = str((pat or {}).get("houseNeed") or "").upper()
    skew = float((pat or {}).get("houseSkewPct") or 0.0)
    dollars = float((pat or {}).get("dollars") or 0.0)
    away_pl = float((pat or {}).get("houseAwayPl") or 0.0)
    home_pl = float((pat or {}).get("houseHomePl") or 0.0)
    wanted_team = ""
    opposed_team = ""
    if house_need == "DOG" and dog_t:
        wanted_team = dog_t
        opposed_team = fav_t or (home_t if dog_t == away_t else away_t)
    elif house_need == "FAV" and fav_t:
        wanted_team = fav_t
        opposed_team = dog_t or (home_t if fav_t == away_t else away_t)
    return away_t, home_t, house_need, skew, dollars, away_pl, home_pl, wanted_team, opposed_team


def _resolve_heat_rating(game, pat):
    hs = str((pat or {}).get("heatSide") or "").upper()
    sc = (pat or {}).get("heatScore")
    if hs in ("FAV", "DOG") and sc is not None:
        return hs, int(sc)
    books = (game or {}).get("pregameBooks") or (game or {}).get("books") or []
    hr = compute_heat_rating(books, (game or {}).get("sport"), (game or {}).get("kalshiLines"))
    return hr["heatSide"], int(hr["heatScore"])


def compute_3part_guide(game, pat):
    away_t, home_t, house_need, skew, dollars, away_pl, home_pl, wanted_team, opposed_team = _heat_side_info(game, pat)
    fav_t = (pat or {}).get("favTeam") or ""
    dog_t = (pat or {}).get("dogTeam") or ""
    kl = (game or {}).get("kalshiLines") or {}
    sp = kl.get("spread") or {}
    ml = kl.get("ml") or {}

    if fav_t == away_t or (not fav_t and sp.get("homeNow") is not None and float(sp["homeNow"]) > 0):
        fav_side, dog_side = "away", "home"
        fav_name, dog_name = away_t, home_t
    else:
        fav_side, dog_side = "home", "away"
        fav_name, dog_name = home_t, away_t

    heat_side, heat_score = _resolve_heat_rating(game, pat)
    ap = int((pat or {}).get("awayPings") or 0)
    hp = int((pat or {}).get("homePings") or 0)
    pre_a = int((pat or {}).get("pre1hAway") or 0)
    pre_h = int((pat or {}).get("pre1hHome") or 0)

    role_scores = {}
    role_breakdowns = {}
    for role, rside, rteam in (("FAV", fav_side, fav_name), ("DOG", dog_side, dog_name)):
        # 1. Heat map X/10
        if heat_score <= 0 or heat_side not in ("FAV", "DOG"):
            heat_pts = 2.5
        elif heat_side == role:
            heat_pts = heat_score * 0.60
            if abs(skew) >= 0.45 and heat_score in (5, 6):
                heat_pts += 0.75
        else:
            heat_pts = max(0.5, 4.0 - heat_score * 0.35)

        # 2. Open-to-Close line movement
        sp_toward = 0.0
        if sp.get("homeOpen") is not None and sp.get("homeNow") is not None:
            home_shift = -(float(sp["homeNow"]) - float(sp["homeOpen"]))
            sp_toward = home_shift if rside == "home" else -home_shift
        ml_toward = 0.0
        ok, nk = ("homeOpen", "homeNow") if rside == "home" else ("awayOpen", "awayNow")
        if ml.get(ok) is not None and ml.get(nk) is not None:
            ml_toward = float(ml[nk]) - float(ml[ok])

        if role == "FAV":
            if sp_toward >= 1.0 or ml_toward >= 0.04:
                line_pts = 2.5
            elif sp_toward >= 0.5 or ml_toward >= 0.02:
                line_pts = 2.0
            elif sp_toward <= -2.0:
                line_pts = -2.0
            elif sp_toward <= -0.5 or ml_toward <= -0.02:
                line_pts = -1.0
            else:
                line_pts = 0.0
        else:
            if sp_toward >= 1.0 or ml_toward >= 0.04:
                line_pts = 2.5
            elif sp_toward >= 0.5 or ml_toward >= 0.02:
                line_pts = 2.0
            elif sp_toward <= -2.0:
                line_pts = -1.5
            elif sp_toward <= -0.5 or ml_toward <= -0.02:
                line_pts = -0.5
            else:
                line_pts = 1.0

        # 3. Pings boost
        pick_p = ap if rside == "away" else hp
        opp_p = hp if rside == "away" else ap
        pre_pick = pre_a if rside == "away" else pre_h
        gap = pick_p - opp_p
        if gap >= 10:
            ping_pts = 4.0
        elif gap >= 6 or (gap >= 4 and pre_pick >= 2):
            ping_pts = 3.5
        elif gap >= 4 or (pick_p >= 5 and pick_p >= opp_p * 2):
            ping_pts = 3.0
        elif gap == 3 or (pick_p >= 3 and pick_p >= opp_p * 2 and pre_pick >= 2):
            ping_pts = 3.0
        elif pick_p >= 3 and pick_p >= opp_p * 2:
            ping_pts = 2.5
        elif gap in (1, 2):
            ping_pts = 1.0 if pre_pick >= 1 else 0.5
        elif gap == 0:
            ping_pts = 0.0
        else:
            ping_pts = -3.5

        trifecta_pts = 1.0 if (heat_side == role and heat_score >= 8 and line_pts >= 2.0 and pick_p >= 3 and pick_p > opp_p) else 0.0
        dual_pts = 0.0
        if trifecta_pts == 0.0 and heat_side == role and heat_score >= 8 and pick_p >= 1 and pick_p > opp_p and ping_pts < 2.0:
            dual_pts = 2.0 if (heat_score >= 9 and opp_p == 0) else 1.5
        raw_total = heat_pts + line_pts + ping_pts + trifecta_pts + dual_pts
        score = max(1, min(10, round(raw_total)))
        role_scores[role] = score
        role_breakdowns[role] = (raw_total, heat_pts, line_pts, ping_pts, trifecta_pts, dual_pts)

    top_role = "DOG" if role_scores["DOG"] >= role_scores["FAV"] else "FAV"
    top_raw = role_breakdowns[top_role][0]
    top_score = role_scores[top_role]
    top_side = dog_side if top_role == "DOG" else fav_side
    top_team = dog_name if top_role == "DOG" else fav_name
    other_role = "FAV" if top_role == "DOG" else "DOG"
    _, h_p, l_p, p_p, t_p, d_p = role_breakdowns[top_role]
    bonus_txt = ""
    if t_p > 0:
        bonus_txt += f" + TRIFECTA {t_p:+.1f}"
    if d_p > 0:
        bonus_txt += f" + DUAL {d_p:+.1f}"

    if top_raw < 5.0 or (top_score <= 4):
        target_role = "PASS"
        target_side = "pass"
        target_team = "Pass"
        target_score = min(top_score, 4)
        summary = (
            f"Heat {heat_side or 'NONE'} {heat_score}/10 | "
            f"Best side {top_team} ({top_role}) raw={top_raw:.1f} -> {target_score}/10 "
            f"(heat {h_p:+.1f}, line {l_p:+.1f}, pings {p_p:+.1f}) => PASS ({target_score}/10)"
        )
    else:
        target_role = top_role
        target_side = top_side
        target_team = top_team
        target_score = top_score
        summary = (
            f"Heat {heat_side or 'NONE'} {heat_score}/10 | "
            f"Target: {target_team} ({target_role}) {target_score}/10 "
            f"[heat {h_p:+.1f} + line {l_p:+.1f} + pings {p_p:+.1f}{bonus_txt} = {top_raw:.1f}] "
            f"vs {other_role} {role_scores[other_role]}/10"
        )

    return {
        "heatSide": heat_side,
        "heatScore": heat_score,
        "favScore": role_scores["FAV"],
        "dogScore": role_scores["DOG"],
        "scoresBySide": {fav_side: role_scores["FAV"], dog_side: role_scores["DOG"]},
        "targetRole": target_role,
        "targetSide": target_side,
        "targetTeam": target_team,
        "targetScore": target_score,
        "summary": summary,
    }


def build_heatmap_summary(game, pat):
    away_t, home_t, house_need, skew, dollars, away_pl, home_pl, wanted_team, opposed_team = _heat_side_info(game, pat)
    heat_side, heat_score = _resolve_heat_rating(game, pat)
    chip_txt = f"Heat map rating: {heat_side} {heat_score}/10" if (heat_side and heat_score > 0) else "Heat map rating: BALANCED 0/10"
    if not pat or abs(skew) < 0.08 or not wanted_team:
        return f"{chip_txt} — BALANCED (${dollars:,.0f} handle, {abs(skew)*100:.0f}% skew — no strong house side)"
    strength = "STRONG " if abs(skew) >= 0.25 else ""
    return (
        f"{chip_txt} — {strength}FOR {wanted_team} ({house_need}): House wants {wanted_team} "
        f"({abs(skew)*100:.0f}% skew on ${dollars:,.0f}; {home_t} P/L ${home_pl:+,.0f}, {away_t} P/L ${away_pl:+,.0f}). "
        f"Heat map OPPOSES {opposed_team}."
    )


def build_pillar_scoreboard(game, pat):
    away_t, home_t, house_need, skew, dollars, away_pl, home_pl, wanted_team, opposed_team = _heat_side_info(game, pat)
    # Pillar 1: Pings
    ap = int((pat or {}).get("awayPings") or 0)
    hp = int((pat or {}).get("homePings") or 0)
    p1_team = None
    p1_strength = "NONE"
    if ap + hp == 0:
        p1_txt = "NEUTRAL (0-0)"
    elif ap == hp:
        p1_txt = f"SPLIT ({hp}-{ap})"
        p1_strength = "SPLIT"
    else:
        win_p, lose_p = max(hp, ap), min(hp, ap)
        gap = abs(hp - ap)
        p1_team = home_t if hp > ap else away_t
        if gap >= 3 or (win_p >= 3 and win_p >= lose_p * 2):
            p1_strength = "STRONG"
            p1_txt = f"{p1_team} STRONG ({win_p}-{lose_p})"
        else:
            p1_strength = "SMALL"
            p1_txt = f"{p1_team} SMALL ({win_p}-{lose_p})"

    # Pillar 2: Line movement
    kl = (game or {}).get("kalshiLines") or {}
    sp = kl.get("spread") or {}
    ml = kl.get("ml") or {}
    p2_team = None
    p2_txt = "FLAT/NEUTRAL"
    if sp.get("homeOpen") is not None and sp.get("homeNow") is not None:
        diff = float(sp["homeNow"]) - float(sp["homeOpen"])
        if diff <= -0.5:
            p2_team = home_t
            p2_txt = f"{home_t} (spread {diff:+.1f}pt)"
        elif diff >= 0.5:
            p2_team = away_t
            p2_txt = f"{away_t} (spread {diff:+.1f}pt)"
    if not p2_team:
        dh = (float(ml["homeNow"]) - float(ml["homeOpen"])) if (ml.get("homeOpen") is not None and ml.get("homeNow") is not None) else 0.0
        da = (float(ml["awayNow"]) - float(ml["awayOpen"])) if (ml.get("awayOpen") is not None and ml.get("awayNow") is not None) else 0.0
        if dh >= 0.02 and dh >= da:
            p2_team = home_t
            p2_txt = f"{home_t} (ML {dh*100:+.1f}% prob)"
        elif da >= 0.02 and da > dh:
            p2_team = away_t
            p2_txt = f"{away_t} (ML {da*100:+.1f}% prob)"

    # Pillar 3: Heat map
    p3_team = None
    p3_strength = "BALANCED"
    if pat and wanted_team and abs(skew) >= 0.10:
        p3_team = wanted_team
        p3_strength = "STRONG" if abs(skew) >= 0.25 else "MODEST"
        p3_txt = f"{wanted_team} {p3_strength} ({abs(skew)*100:.0f}% {house_need})"
    else:
        p3_txt = "BALANCED"

    # Alignment hint
    if p1_strength == "STRONG" and p1_team and p3_team == p1_team:
        if p2_team == p1_team:
            hint = f"TRIFECTA ALIGNED ON {p1_team} (9-10/10 target)"
        elif not p2_team:
            hint = f"#1 Pings + #3 Heat Map aligned on {p1_team} with flat line (8-9/10 target)"
        else:
            hint = f"#1 Strong Pings + #3 Heat Map aligned on {p1_team} vs mild/opposing #2 steam (7-8/10 target on {p1_team})"
    elif p1_strength == "STRONG" and p1_team and p2_team == p1_team:
        hint = f"#1 Strong Pings + #2 Line Move aligned on {p1_team} vs opposing #3 Heat Map (6-7/10 target on {p1_team})"
    elif p1_strength in ("NONE", "SPLIT") and p2_team and p3_team == p2_team:
        hint = f"#2 Line Move + #3 Heat Map aligned on {p2_team} with {'0-0 neutral' if p1_strength == 'NONE' else 'split'} pings (7-8/10 target on {p2_team})"
    elif p1_strength == "SMALL" and p1_team and not p2_team and p3_team and p3_team != p1_team:
        hint = "Small last-hour ping lean vs opposing heat map (5/10 max)"
    else:
        hint = "Mixed / single-pillar spot"

    return f"#1 Pings: {p1_txt} | #2 Line: {p2_txt} | #3 Heat: {p3_txt} => {hint}"


def make_fingerprint(game, pat):
    kl = game.get("kalshiLines") or {}
    sp = kl.get("spread") or {}
    ml = kl.get("ml") or {}
    return {
        "bucket": time_bucket(game),
        "spreadNow": sp.get("homeNow"),
        "mlHomeNow": ml.get("homeNow"),
        "mlAwayNow": ml.get("awayNow"),
        "pingTotal": int((pat or {}).get("pingTotal") or 0),
        "pingSide": str((pat or {}).get("pingSide") or "NONE"),
        "houseSkewPct": float((pat or {}).get("houseSkewPct") or 0.0),
        "dollars": float((pat or {}).get("dollars") or 0.0),
    }


def detect_trigger(game, prev_entry, fp, now_ts):
    if not prev_entry:
        return "Initial scan"
    pfp = prev_entry.get("fp") or {}
    dp = abs(fp["pingTotal"] - int(pfp.get("pingTotal") or 0))
    ping_changed = (dp >= 2) or (fp["pingSide"] != pfp.get("pingSide") and fp["pingTotal"] > 0)
    prev_at = prev_entry.get("updatedAt") or ""
    try:
        age = now_ts - datetime.fromisoformat(prev_at.replace("Z", "+00:00")).timestamp()
    except Exception:
        age = COOLDOWN_SEC + 1
    cooldown = 180 if ping_changed else COOLDOWN_SEC
    if age < cooldown:
        return None
    reasons = []
    if fp["bucket"] != pfp.get("bucket"):
        reasons.append(f"window→{fp['bucket']}")
    if fp["spreadNow"] is not None and pfp.get("spreadNow") is not None:
        if abs(float(fp["spreadNow"]) - float(pfp["spreadNow"])) >= 0.5:
            reasons.append(f"spread {pfp['spreadNow']}→{fp['spreadNow']}")
    ml_moved = False
    if fp["mlHomeNow"] is not None and pfp.get("mlHomeNow") is not None:
        if abs(float(fp["mlHomeNow"]) - float(pfp["mlHomeNow"])) >= 0.025:
            ml_moved = True
    if fp["mlAwayNow"] is not None and pfp.get("mlAwayNow") is not None:
        if abs(float(fp["mlAwayNow"]) - float(pfp["mlAwayNow"])) >= 0.025:
            ml_moved = True
    if ml_moved:
        reasons.append("ML move ≥2.5c")
    if ping_changed:
        reasons.append(f"pings {pfp.get('pingTotal', 0)}→{fp['pingTotal']}")
    if abs(fp["houseSkewPct"] - float(pfp.get("houseSkewPct") or 0.0)) >= 0.05:
        reasons.append("skew shift")
    prev_d = float(pfp.get("dollars") or 0.0)
    if prev_d > 5000 and fp["dollars"] >= prev_d * 1.35:
        reasons.append("volume surge")
    return " · ".join(reasons) if reasons else None


def _team_in_pick(pick_low, name):
    clean = re.sub(r"[^a-z0-9]+", " ", str(name or "").lower()).strip()
    if not clean:
        return False
    if clean in pick_low:
        return True
    toks = [w for w in clean.split() if len(w) >= 3 and w not in ("fc", "afc", "cf", "sc", "the", "city", "united")]
    return bool(toks and any(w in pick_low for w in toks))


def normalize_pick_side(side, pick, pat):
    s = str(side or "pass").lower().strip()
    p = str(pick or "").strip()
    if s == "pass" or re.match(r"^pass\b", p, re.I):
        return "pass"
    p_low = re.sub(r"[^a-z0-9+\-−. ]+", " ", p.lower())
    away = (pat or {}).get("awayTeam") or ""
    home = (pat or {}).get("homeTeam") or ""
    hit_a = _team_in_pick(p_low, away)
    hit_h = _team_in_pick(p_low, home)
    if hit_a and not hit_h:
        return "away"
    if hit_h and not hit_a:
        return "home"
    dog_team = (pat or {}).get("dogTeam") or ""
    fav_team = (pat or {}).get("favTeam") or ""
    if re.search(r"(?:^|\s)\+\d", p) and dog_team:
        return "away" if dog_team == away else "home"
    if re.search(r"(?:^|\s)[-−]\d", p) and fav_team:
        return "away" if fav_team == away else "home"
    return s if s in ("away", "home") else "pass"


def _format_team_pick(team, side, game):
    kl_sp = ((game or {}).get("kalshiLines") or {}).get("spread") or {}
    home_now = kl_sp.get("homeNow")
    if home_now is not None:
        try:
            sp_val = float(home_now) if side == "home" else -float(home_now)
            if abs(sp_val) < 1e-6:
                return f"{team} 0"
            return f"{team} {sp_val:+g}"
        except (TypeError, ValueError):
            pass
    return f"{team} ML"


def reconcile_pick_with_verdict(norm_side, pick_str, verdict_str, pat, game):
    v = str(verdict_str or "").strip()
    if not v:
        return norm_side, pick_str
    if re.match(r"^(?:pass|skip|no play)\b", v, re.I):
        return "pass", "Pass"
    lead = re.split(
        r"\b(?:despite|over|against|while|though|although|vs\.?|versus|outweigh|overrid|tempered|counter)",
        v,
        maxsplit=1,
        flags=re.I,
    )[0]
    lead_low = re.sub(r"[^a-z0-9+\-−. ]+", " ", lead.lower())
    away = (pat or {}).get("awayTeam") or halves((game or {}).get("matchup") or "")[0] or ""
    home = (pat or {}).get("homeTeam") or halves((game or {}).get("matchup") or "")[1] or ""
    hit_a = _team_in_pick(lead_low, away)
    hit_h = _team_in_pick(lead_low, home)
    if hit_a and not hit_h and norm_side != "away":
        return "away", _format_team_pick(away, "away", game)
    if hit_h and not hit_a and norm_side != "home":
        return "home", _format_team_pick(home, "home", game)
    return norm_side, pick_str


def apply_ping_penalty(conf, norm_side, pat):
    if norm_side not in ("away", "home") or not isinstance(pat, dict):
        return conf
    ap = int(pat.get("awayPings") or 0)
    hp = int(pat.get("homePings") or 0)
    pick_p = ap if norm_side == "away" else hp
    opp_p = hp if norm_side == "away" else ap
    if opp_p > pick_p:
        gap = opp_p - pick_p
        if gap >= 3 or (opp_p >= 2 and opp_p >= pick_p * 2):
            return max(1, min(conf - 3, 4))
        return max(1, min(conf - 2, 5))
    return conf


def apply_confidence_guardrails(conf, norm_side, pat, game):
    if norm_side not in ("away", "home") or not isinstance(pat, dict):
        return conf
    conf = apply_ping_penalty(conf, norm_side, pat)
    ap = int(pat.get("awayPings") or 0)
    hp = int(pat.get("homePings") or 0)
    pick_p = ap if norm_side == "away" else hp
    opp_p = hp if norm_side == "away" else ap
    pre_pick = int(pat.get("pre1hAway") or 0) if norm_side == "away" else int(pat.get("pre1hHome") or 0)

    if 1 <= pick_p <= 2 and opp_p == 0:
        away_t = pat.get("awayTeam") or ""
        home_t = pat.get("homeTeam") or ""
        fav_t = pat.get("favTeam") or ""
        dog_t = pat.get("dogTeam") or ""
        pick_team = away_t if norm_side == "away" else home_t
        if fav_t and pick_team == fav_t:
            pick_role = "FAV"
        elif dog_t and pick_team == dog_t:
            pick_role = "DOG"
        else:
            pick_role = ""
        house_need = str(pat.get("houseNeed") or "").upper()
        skew = abs(float(pat.get("houseSkewPct") or 0.0))
        heat_opposes = bool(house_need in ("DOG", "FAV") and pick_role in ("DOG", "FAV") and house_need != pick_role and skew >= 0.15)
        heat_mediocre = skew < 0.15

        strong_line_move = False
        kl = (game or {}).get("kalshiLines") or {}
        sp = kl.get("spread") or {}
        ml = kl.get("ml") or {}
        if sp.get("homeOpen") is not None and sp.get("homeNow") is not None:
            diff = float(sp["homeNow"]) - float(sp["homeOpen"])
            if (norm_side == "home" and diff <= -0.5) or (norm_side == "away" and diff >= 0.5):
                strong_line_move = True
        if not strong_line_move:
            ok, nk = ("homeOpen", "homeNow") if norm_side == "home" else ("awayOpen", "awayNow")
            if ml.get(ok) is not None and ml.get(nk) is not None:
                if (float(ml[nk]) - float(ml[ok])) >= 0.03:
                    strong_line_move = True

        if (heat_opposes or heat_mediocre) and not strong_line_move:
            if pre_pick == 0 and heat_opposes:
                conf = min(conf, 5)
            else:
                conf = min(conf, 6)

    # Anchor confidence within +/-1 of the deterministic 3-part formula guide for the picked side.
    if game is not None:
        guide = compute_3part_guide(game, pat)
        anchor = guide["scoresBySide"].get(norm_side)
        if anchor is not None:
            conf = max(anchor - 1, min(anchor + 1, conf))
    return max(1, min(10, int(conf)))


def build_prompt_batch(batch):
    items = []
    for g, pat, trigger in batch:
        kl = g.get("kalshiLines") or {}
        sp = kl.get("spread") or {}
        ml = kl.get("ml") or {}
        tot = kl.get("total") or {}
        guide = compute_3part_guide(g, pat)
        items.append({
            "key": g["key"],
            "sport": g.get("sport"),
            "matchup": g.get("matchup"),
            "awayTeam": (pat or {}).get("awayTeam"),
            "homeTeam": (pat or {}).get("homeTeam"),
            "status": (g.get("live") or {}).get("state") or "pre",
            "window": time_bucket(g),
            "trigger": trigger,
            "spreadHome": {"open": sp.get("homeOpen"), "now": sp.get("homeNow")},
            "mlAway": {
                "open": ml.get("awayOpen"),
                "now": ml.get("awayNow"),
                "openAmerican": prob_to_american(ml.get("awayOpen")),
                "nowAmerican": prob_to_american(ml.get("awayNow")),
            },
            "mlHome": {
                "open": ml.get("homeOpen"),
                "now": ml.get("homeNow"),
                "openAmerican": prob_to_american(ml.get("homeOpen")),
                "nowAmerican": prob_to_american(ml.get("homeNow")),
            },
            "heatMapRating": f"{guide['heatSide']} {guide['heatScore']}/10" if guide["heatSide"] and guide["heatScore"] > 0 else "BALANCED 0/10",
            "formulaGuide": guide["summary"],
            "pingsSummary": build_pings_summary(g, pat),
            "lineMoveSummary": build_line_move_summary(g, pat),
            "heatMapSummary": build_heatmap_summary(g, pat),
            "pillarScoreboard": build_pillar_scoreboard(g, pat),
            "total": {"open": tot.get("openLine"), "now": tot.get("nowLine")},
            "pattern": {
                "archetype": pat.get("archetype"),
                "lean": pat.get("lean"),
                "record": pat.get("record"),
                "winPct": pat.get("winPct"),
                "edgePct": pat.get("edgePct"),
                "sample": pat.get("sample"),
                "dollars": pat.get("dollars"),
                "houseNeed": pat.get("houseNeed"),
                "houseSkewPct": pat.get("houseSkewPct"),
                "houseAwayPl": pat.get("houseAwayPl"),
                "houseHomePl": pat.get("houseHomePl"),
                "dogTeam": pat.get("dogTeam"),
                "favTeam": pat.get("favTeam"),
                "awayPings": pat.get("awayPings"),
                "homePings": pat.get("homePings"),
                "pre1hAway": pat.get("pre1hAway"),
                "pre1hHome": pat.get("pre1hHome"),
                "firstPing": pat.get("firstPing"),
                "pingTotal": pat.get("pingTotal"),
                "pingSide": pat.get("pingSide"),
                "signal": pat.get("signal"),
            } if pat else None,
        })
    return (
        "Analyze each game below and return structured JSON matching the schema "
        "(exact same `key` strings). Keep each role to 1 crisp sentence.\n\n"
        + json.dumps(items, separators=(",", ":"))
    )


def extract_text(interaction):
    if getattr(interaction, "output_text", None):
        return interaction.output_text
    outputs = getattr(interaction, "outputs", None)
    if outputs:
        last = outputs[-1]
        if getattr(last, "text", None):
            return last.text
    steps = getattr(interaction, "steps", None) or []
    for step in reversed(steps):
        for part in getattr(step, "content", None) or []:
            if getattr(part, "text", None):
                return part.text
    return ""


def load_doctrine():
    if not os.path.exists(DOCTRINE_PATH):
        return {}
    try:
        with open(DOCTRINE_PATH, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception as err:
        print(f"[ai] failed to load doctrine: {err}", flush=True)
        return {}


def build_system_instruction(learning, doctrine=None):
    parts = [SYSTEM_INSTRUCTION]
    if isinstance(doctrine, dict):
        d_rules = doctrine.get("rules") or []
        d_exs = doctrine.get("calibrationExamples") or []
        if d_rules or d_exs:
            d_lines = []
            for idx, r in enumerate(d_rules, 1):
                d_lines.append(f"  {idx}. [{r.get('scope','ALL')}/{r.get('weight','high')}] {r.get('rule','')}")
            for ex in d_exs[:6]:
                eo = ex.get("expectedOutput") or {}
                d_lines.append(
                    f"  CALIBRATION EXAMPLE ({ex.get('sport','')} {ex.get('matchup','')}): {ex.get('spot','')} "
                    f"=> pick='{eo.get('pick','')}', confidence={eo.get('confidence','')}, "
                    f"hunter='{eo.get('hunter','')}', skeptic='{eo.get('skeptic','')}', verdict='{eo.get('verdict','')}'"
                )
            parts.append("\nUSER DESK DOCTRINE (HIGHEST PRIORITY — ALWAYS FOLLOW):\n" + "\n".join(d_lines))
    if not isinstance(learning, dict):
        return "\n".join(parts)
    ai_rec = learning.get("aiRecord") or {}
    hs = learning.get("heatStats") or {}
    lines = []
    if ai_rec.get("decided", 0) > 0:
        lines.append(
            f"- Your AI picks record: {ai_rec['wins']}-{ai_rec['losses']} "
            f"({ai_rec['winPct']}%, est ROI {ai_rec['roiPct']:+.1f}%), {ai_rec.get('passes', 0)} passes."
        )
    hn = (hs.get("houseNeed") or {})
    if hn.get("decided", 0) > 0:
        lines.append(
            f"- Heat-map house need: {hn['wins']}-{hn['losses']} ({hn['winPct']}%)"
        )
    hb = (hs.get("houseBig100k") or {})
    if hb.get("decided", 0) > 0:
        lines.append(
            f"- Big handle (>=$100K) house need: {hb['wins']}-{hb['losses']} ({hb['winPct']}%)"
        )
    for arch, rec in (hs.get("byArchetype") or {}).items():
        if rec.get("decided", 0) >= 3:
            lines.append(f"- Archetype {arch} house need: {rec['wins']}-{rec['losses']} ({rec['winPct']}%)")
    note = str(learning.get("calibrationNote") or "").strip()
    if note:
        lines.append(f"- Calibration note: {note}")
    rules = learning.get("rules") or []
    if rules:
        lines.append("Learned rules (weight your confidence & Pass threshold accordingly):")
        for idx, r in enumerate(rules[:12], 1):
            lines.append(f"  {idx}. [{r.get('scope','ALL')}/{r.get('weight','med')}] {r.get('rule','')}")
    if lines:
        parts.append("\nLEARNED PLAYBOOK & CALIBRATION (from real finished games & heat maps):\n" + "\n".join(lines))
    return "\n".join(parts)


def call_gemini_batch(client, batch, sys_instruction):
    prompt = build_prompt_batch(batch)
    for attempt in range(3):
        try:
            interaction = client.interactions.create(
                model=GEMINI_MODEL,
                system_instruction=sys_instruction,
                input=prompt,
                response_format={
                    "type": "text",
                    "mime_type": "application/json",
                    "schema": RESPONSE_SCHEMA,
                },
            )
            text = extract_text(interaction)
            data = json.loads(text)
            return data.get("games") or []
        except Exception as err:
            msg = str(err)
            if attempt < 2 and ("429" in msg or "RESOURCE_EXHAUSTED" in msg or "503" in msg):
                wait = 4.0 * (attempt + 1)
                print(f"[ai] Gemini retry {attempt+1}/2 in {wait:.0f}s: {err}", flush=True)
                time.sleep(wait)
                continue
            print(f"[ai] Gemini batch failed: {err}", flush=True)
            return []
    return []


def main():
    if not GEMINI_API_KEY:
        print("[ai] GEMINI_API_KEY not set; skipping run", flush=True)
        return
    if not (HEAT_API_URL and HEAT_WRITE_TOKEN):
        print("[ai] HEAT_API_URL/HEAT_WRITE_TOKEN not set; skipping run", flush=True)
        return

    from google import genai

    books_data = r2_get_json("books.json") or {}
    games = books_data.get("games") or []
    live_data = r2_get_json("live.json") or {}
    live_map = live_data.get("games") or {}
    patterns_data = r2_get_json("patterns.json") or {}
    pat_map = patterns_data.get("games") or {}
    prev_ai = r2_get_json("ai.json") or {}
    prev_games = prev_ai.get("games") or {}
    learning = r2_get_json("learning.json") or {}
    ping_groups = group_pings(load_live_pings())
    doctrine = load_doctrine()
    sys_instruction = build_system_instruction(learning, doctrine)
    print(f"[ai] doctrine={len(doctrine.get('rules') or [])} rules, playbook={len(learning.get('rules') or [])} rules, heatGraded={(learning.get('heatStats') or {}).get('total', 0)}, livePingGroups={len(ping_groups)}, force={FORCE_REANALYZE}", flush=True)

    now_dt = datetime.now(timezone.utc)
    now_iso = now_dt.isoformat()
    now_ts = now_dt.timestamp()
    now_ms = now_ts * 1000.0

    keep_keys = {g["key"] for g in games if g.get("key")}
    merged = {k: v for k, v in prev_games.items() if k in keep_keys}

    to_run = []
    repaired = 0
    frozen_skipped = 0
    for g in games:
        key = g.get("key")
        if not key:
            continue
        if not is_pregame(g, now_ms, live_map.get(key)):
            frozen_skipped += 1
            prev_entry = merged.get(key)
            if isinstance(prev_entry, dict):
                prev_pre = prev_entry.get("pregame") if isinstance(prev_entry.get("pregame"), dict) else None
                if prev_pre and prev_pre.get("pick"):
                    locked = {
                        "side": prev_pre.get("side") or prev_entry.get("side") or "pass",
                        "pick": prev_pre.get("pick"),
                        "confidence": prev_pre.get("confidence", prev_entry.get("confidence")),
                        "hunter": prev_pre.get("hunter", prev_entry.get("hunter", "")),
                        "skeptic": prev_pre.get("skeptic", prev_entry.get("skeptic", "")),
                        "verdict": prev_pre.get("verdict", prev_entry.get("verdict", "")),
                        "trigger": "Pregame locked",
                        "updatedAt": prev_pre.get("capturedAt") or prev_entry.get("updatedAt"),
                        "frozen": True,
                        "fp": prev_entry.get("fp"),
                        "pregame": prev_pre,
                    }
                    if (
                        not prev_entry.get("frozen")
                        or prev_entry.get("pick") != locked["pick"]
                        or prev_entry.get("verdict") != locked["verdict"]
                        or prev_entry.get("confidence") != locked["confidence"]
                    ):
                        merged[key] = locked
                        repaired += 1
                else:
                    merged.pop(key, None)
                    repaired += 1
            continue
        pat = overlay_live_pings(g, pat_map.get(key), ping_groups)
        fp = make_fingerprint(g, pat)
        trigger = "Doctrine update" if FORCE_REANALYZE else detect_trigger(g, prev_games.get(key), fp, now_ts)
        if trigger:
            to_run.append((g, pat, trigger, fp))

    print(
        f"[ai] model={GEMINI_MODEL} active={len(games)} triggered={len(to_run)} "
        f"frozen_skipped={frozen_skipped} repaired={repaired} cached={len(merged)}",
        flush=True,
    )
    if not to_run:
        if repaired > 0:
            r2_put(
                "live/ai.json.gz",
                {"updatedAt": now_iso, "model": GEMINI_MODEL, "games": merged},
                games_count=len(merged),
            )
        return

    client = genai.Client(api_key=GEMINI_API_KEY)
    chunks = [to_run[i:i + BATCH_SIZE] for i in range(0, len(to_run), BATCH_SIZE)]
    total_batches = len(chunks)
    updated = 0
    done_batches = 0

    def run_chunk(chunk):
        time.sleep(0.5)
        t0 = time.time()
        results = call_gemini_batch(client, [(g, pat, trig) for g, pat, trig, _ in chunk], sys_instruction)
        return chunk, results, time.time() - t0

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(run_chunk, chunk) for chunk in chunks]
        for fut in as_completed(futures):
            chunk, results, elapsed = fut.result()
            done_batches += 1
            meta_by_key = {g["key"]: (g, pat, trig, fp) for g, pat, trig, fp in chunk}
            added = 0
            for row in results:
                k = row.get("key")
                if not k or k not in meta_by_key:
                    continue
                g_obj, pat_obj, trig, fp = meta_by_key[k]
                state = (g_obj.get("live") or {}).get("state") or "pre"
                prev_entry = prev_games.get(k) or {}
                prev_pre = prev_entry.get("pregame") if isinstance(prev_entry.get("pregame"), dict) else None
                pick_str = str(row.get("pick") or "Pass")
                verdict_str = str(row.get("verdict") or "")
                norm_side = normalize_pick_side(row.get("side"), pick_str, pat_obj)
                norm_side, pick_str = reconcile_pick_with_verdict(norm_side, pick_str, verdict_str, pat_obj, g_obj)
                raw_conf = int(max(1, min(10, int(row.get("confidence") or 5))))
                final_conf = apply_confidence_guardrails(raw_conf, norm_side, pat_obj, g_obj)
                if final_conf != raw_conf and verdict_str:
                    verdict_str = re.sub(r"\(\s*\d{1,2}\s*/\s*10\s*\)", f"({final_conf}/10)", verdict_str)
                entry = {
                    "side": norm_side,
                    "pick": pick_str,
                    "confidence": final_conf,
                    "hunter": str(row.get("hunter") or ""),
                    "skeptic": str(row.get("skeptic") or ""),
                    "verdict": verdict_str,
                    "trigger": trig,
                    "updatedAt": now_iso,
                    "frozen": False,
                    "fp": fp,
                }
                kl_sp = ((g_obj.get("kalshiLines") or {}).get("spread") or {})
                entry["pregame"] = {
                    "side": entry["side"],
                    "pick": entry["pick"],
                    "confidence": entry["confidence"],
                    "hunter": entry["hunter"],
                    "skeptic": entry["skeptic"],
                    "verdict": entry["verdict"],
                    "spreadHome": kl_sp.get("homeNow"),
                    "dollars": (pat_obj or {}).get("dollars"),
                    "houseNeed": (pat_obj or {}).get("houseNeed"),
                    "houseSkewPct": (pat_obj or {}).get("houseSkewPct"),
                    "archetype": (pat_obj or {}).get("archetype"),
                    "pingTotal": (pat_obj or {}).get("pingTotal"),
                    "pingSide": (pat_obj or {}).get("pingSide"),
                    "capturedAt": now_iso,
                }
                merged[k] = entry
                added += 1
                updated += 1
            print(f"[ai] batch {done_batches}/{total_batches} -> +{added} games ({elapsed:.1f}s)", flush=True)
            if updated > 0 and done_batches % 2 == 0:
                r2_put(
                    "live/ai.json.gz",
                    {"updatedAt": now_iso, "model": GEMINI_MODEL, "games": merged},
                    games_count=len(merged),
                )

    if updated > 0 or repaired > 0:
        r2_put(
            "live/ai.json.gz",
            {"updatedAt": now_iso, "model": GEMINI_MODEL, "games": merged},
            games_count=len(merged),
        )
    print(f"[ai] updated {updated} games, repaired {repaired} (total cached: {len(merged)})", flush=True)


if __name__ == "__main__":
    main()

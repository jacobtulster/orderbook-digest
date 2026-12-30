"""Closed-loop Post-Game Grader & Self-Learning Playbook Retrainer (AI + Heat Map results)."""
from __future__ import annotations

import gzip
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(__file__))
from pattern_engine import extract_line_info, norm_sport, parse_book_exposure

HEAT_API_URL = os.environ.get("HEAT_API_URL", "").strip().rstrip("/")
HEAT_WRITE_TOKEN = os.environ.get("HEAT_WRITE_TOKEN", "").strip()
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite").strip() or "gemini-3.5-flash-lite"
UA = "orderbook-ai-learner/1.0"

TRAIN_SYSTEM_INSTRUCTION = (
    "You are the head quantitative reviewer for a sharp sports-betting trading desk. "
    "You are reviewing newly FINISHED games alongside: (1) what the AI analyst predicted before tipoff "
    "(its Hunter, Skeptic, Verdict, pick, and confidence), (2) the exact heat-map orderbook state "
    "(handle $, house need DOG/FAV, house skew %, archetype, spread movement, pings), and "
    "(3) the quantitative W-L / ROI calibration scorecard across sports, archetypes, and confidence tiers. "
    "Distill crisp, non-overlapping, evidence-backed betting rules (max 12) that improve future AI calls. "
    "Highlight where Skeptic caught a real trap vs where Hunter found real edge, and be explicit about small samples. "
    "Do not invent fake stats—cite only the numbers provided."
)

PLAYBOOK_SCHEMA = {
    "type": "object",
    "properties": {
        "rules": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "scope": {"type": "string"},
                    "rule": {"type": "string"},
                    "evidence": {"type": "string"},
                    "weight": {"type": "string", "enum": ["high", "med"]},
                },
                "required": ["id", "scope", "rule", "evidence", "weight"],
            },
        },
        "recentLessons": {
            "type": "array",
            "items": {"type": "string"},
        },
        "calibrationNote": {"type": "string"},
    },
    "required": ["rules", "recentLessons", "calibrationNote"],
}


def r2_get_json(path, auth=False):
    url = f"{HEAT_API_URL}/{path.lstrip('/')}"
    headers = {"User-Agent": UA, "Accept": "*/*"}
    if auth and HEAT_WRITE_TOKEN:
        headers["Authorization"] = f"Bearer {HEAT_WRITE_TOKEN}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=25) as res:
            raw = res.read()
            if raw[:2] == b"\x1f\x8b":
                raw = gzip.decompress(raw)
            return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as err:
        if err.code == 404:
            return None
        print(f"[learner] GET {path} HTTP {err.code}", flush=True)
        return None
    except Exception as err:
        print(f"[learner] GET {path} failed: {err}", flush=True)
        return None


def r2_put(key, obj):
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
    req = urllib.request.Request(url, data=body, headers=headers, method="PUT")
    with urllib.request.urlopen(req, timeout=30) as res:
        res.read()
        print(f"[learner] uploaded {key} ({len(body)//1024}KB gz)", flush=True)
        return 200 <= res.status < 300


def grade_side(side, sa, sh, spread_home):
    if side not in ("away", "home"):
        return "P"
    if spread_home is not None and abs(spread_home) > 0:
        diff = (sh + float(spread_home)) - sa
        if abs(diff) < 1e-9:
            return "P"
        home_cov = diff > 0
        won = home_cov if side == "home" else (not home_cov)
        return "W" if won else "L"
    if abs(sa - sh) < 1e-9:
        return "P"
    home_won = sh > sa
    won = home_won if side == "home" else (not home_won)
    return "W" if won else "L"


def bucket_record(results):
    wins = sum(1 for r in results if r == "W")
    losses = sum(1 for r in results if r == "L")
    pushes = sum(1 for r in results if r == "P")
    decided = wins + losses
    win_pct = round(100.0 * wins / decided, 1) if decided else 0.0
    # Flat -110 ROI %
    p = wins / decided if decided else 0.5
    roi_pct = round((p * (100.0 / 110.0) - (1.0 - p)) * 100.0, 1) if decided else 0.0
    return {"wins": wins, "losses": losses, "pushes": pushes, "decided": decided, "winPct": win_pct, "roiPct": roi_pct}


def compute_scorecard(ledger):
    graded = list((ledger.get("graded") or {}).values())
    heat_graded = list((ledger.get("heatGraded") or {}).values())

    ai_calls = [g["aiResult"] for g in graded if g.get("aiResult") in ("W", "L", "P")]
    ai_passes = sum(1 for g in graded if g.get("aiResult") == "PASS")
    ai_record = {**bucket_record(ai_calls), "passes": ai_passes, "total": len(graded)}

    def group_ai(fn):
        buckets = {}
        for g in graded:
            if g.get("aiResult") not in ("W", "L", "P"):
                continue
            k = fn(g)
            buckets.setdefault(k, []).append(g["aiResult"])
        return {k: bucket_record(v) for k, v in sorted(buckets.items())}

    def conf_tier(g):
        c = int((g.get("ai") or {}).get("confidence") or 5)
        if c >= 9:
            return "9-10"
        if c >= 7:
            return "7-8"
        if c >= 5:
            return "5-6"
        return "1-4"

    by_sport = group_ai(lambda g: g.get("sport") or "OTHER")
    by_arch = group_ai(lambda g: (g.get("heat") or {}).get("archetype") or "BALANCED")
    by_conf = group_ai(conf_tier)

    # Heat-map outcome stats (independent of AI picks — grows immediately from all finals!)
    house_all = [h["houseResult"] for h in heat_graded if h.get("houseResult") in ("W", "L", "P")]
    house_big = [h["houseResult"] for h in heat_graded if float(h.get("dollars") or 0) >= 100000 and h.get("houseResult") in ("W", "L", "P")]
    house_skewed = [h["houseResult"] for h in heat_graded if abs(float(h.get("houseSkewPct") or 0)) >= 0.15 and h.get("houseResult") in ("W", "L", "P")]
    steam_all = [h["steamResult"] for h in heat_graded if h.get("steamResult") in ("W", "L", "P")]
    pings_all = [h["pingResult"] for h in heat_graded if h.get("pingResult") in ("W", "L", "P")]

    arch_house = {}
    sport_house = {}
    for h in heat_graded:
        hr = h.get("houseResult")
        if hr not in ("W", "L", "P"):
            continue
        a = h.get("archetype") or "BALANCED"
        sp = h.get("sport") or "OTHER"
        arch_house.setdefault(a, []).append(hr)
        sport_house.setdefault(sp, []).append(hr)

    heat_stats = {
        "total": len(heat_graded),
        "houseNeed": bucket_record(house_all),
        "houseBig100k": bucket_record(house_big),
        "houseSkew15pct": bucket_record(house_skewed),
        "steam": bucket_record(steam_all),
        "pings": bucket_record(pings_all),
        "byArchetype": {k: bucket_record(v) for k, v in sorted(arch_house.items())},
        "bySport": {k: bucket_record(v) for k, v in sorted(sport_house.items())},
    }
    return ai_record, by_sport, by_arch, by_conf, heat_stats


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


def retrain_playbook(client, ledger, playbook, scorecard_tuple, new_ai_rows, new_heat_rows):
    ai_record, by_sport, by_arch, by_conf, heat_stats = scorecard_tuple
    sample_heat = sorted(new_heat_rows, key=lambda r: float(r.get("dollars") or 0), reverse=True)[:25]
    payload = {
        "existingRules": playbook.get("rules") or [],
        "aiScorecard": {
            "overall": ai_record,
            "bySport": by_sport,
            "byArchetype": by_arch,
            "byConfidence": by_conf,
        },
        "heatMapScorecard": heat_stats,
        "newlyGradedAiCalls": new_ai_rows[-20:],
        "newlyGradedHeatGames": [
            {
                "date": r.get("date"),
                "sport": r.get("sport"),
                "matchup": r.get("matchup"),
                "score": r.get("score"),
                "spreadHome": r.get("spreadHome"),
                "dollars": r.get("dollars"),
                "archetype": r.get("archetype"),
                "houseNeed": r.get("houseNeed"),
                "houseSkewPct": r.get("houseSkewPct"),
                "lineMovePts": r.get("lineMovePts"),
                "houseResult": r.get("houseResult"),
                "steamResult": r.get("steamResult"),
            }
            for r in sample_heat
        ],
    }
    prompt = (
        "Review the newly finished games, AI predictions (if any), heat-map outcomes, and full scorecard below. "
        "Update the living betting Playbook with up to 12 sharp, non-overlapping rules, up to 5 recent post-game lessons, "
        "and a 1-sentence calibrationNote summarizing current performance.\n\n"
        + json.dumps(payload, separators=(",", ":"))
    )
    for attempt in range(3):
        try:
            interaction = client.interactions.create(
                model=GEMINI_MODEL,
                system_instruction=TRAIN_SYSTEM_INSTRUCTION,
                input=prompt,
                response_format={
                    "type": "text",
                    "mime_type": "application/json",
                    "schema": PLAYBOOK_SCHEMA,
                },
            )
            data = json.loads(extract_text(interaction))
            rules = (data.get("rules") or [])[:12]
            lessons = [str(x) for x in (data.get("recentLessons") or [])][:5]
            note = str(data.get("calibrationNote") or "")
            return rules, lessons, note
        except Exception as err:
            if attempt < 2 and ("429" in str(err) or "503" in str(err)):
                time.sleep(4.0 * (attempt + 1))
                continue
            print(f"[learner] playbook retrain failed: {err}", flush=True)
            return None
    return None


def main():
    if not (HEAT_API_URL and HEAT_WRITE_TOKEN):
        print("[learner] HEAT_API_URL/HEAT_WRITE_TOKEN not set; skipping", flush=True)
        return

    now_dt = datetime.now(timezone.utc)
    now_iso = now_dt.isoformat()

    books = r2_get_json("books.json") or {}
    live_map = (r2_get_json("live.json") or {}).get("games") or {}
    pat_map = (r2_get_json("patterns.json") or {}).get("games") or {}
    ai_map = (r2_get_json("ai.json") or {}).get("games") or {}

    ledger = r2_get_json("state/ai_ledger.json.gz", auth=True)
    if not isinstance(ledger, dict):
        ledger = {"graded": {}, "heatGraded": {}}
    ledger.setdefault("graded", {})
    ledger.setdefault("heatGraded", {})

    playbook = r2_get_json("state/ai_playbook.json.gz", auth=True)
    if not isinstance(playbook, dict):
        playbook = {"rules": [], "recentLessons": [], "calibrationNote": "", "updatedAt": None, "gradedAtLastTrain": 0, "heatAtLastTrain": 0}

    new_ai_rows = []
    new_heat_rows = []

    for g in books.get("games") or []:
        key = g.get("key")
        if not key:
            continue
        live = live_map.get(key) or g.get("live") or {}
        if str(live.get("state") or "") != "post":
            continue
        sa = live.get("away") if live.get("away") is not None else live.get("awayScore")
        sh = live.get("home") if live.get("home") is not None else live.get("homeScore")
        if sa is None or sh is None:
            continue
        try:
            sa, sh = float(sa), float(sh)
        except Exception:
            continue

        ai_entry = ai_map.get(key) or {}
        pre_ai = ai_entry.get("pregame") if isinstance(ai_entry.get("pregame"), dict) else None
        pat = pat_map.get(key) or {}
        raw_books = g.get("pregameBooks") or g.get("books") or []
        exp = parse_book_exposure(raw_books)
        li = extract_line_info(g.get("kalshiLines"), exp)

        fav_side = li["favSide"]
        dog_side = "away" if fav_side == "home" else "home"
        spread_home = pre_ai.get("spreadHome") if (pre_ai and pre_ai.get("spreadHome") is not None) else li["spreadHome"]
        house_need = (pre_ai.get("houseNeed") if pre_ai else None) or pat.get("houseNeed") or ("DOG" if (exp["netHomePref"] if dog_side == "home" else -exp["netHomePref"]) >= 0 else "FAV")
        house_team_side = dog_side if house_need == "DOG" else fav_side
        house_skew_pct = float(pre_ai["houseSkewPct"]) if (pre_ai and pre_ai.get("houseSkewPct") is not None) else float(pat.get("houseSkewPct") if pat.get("houseSkewPct") is not None else (exp["netHomePref"] if dog_side == "home" else -exp["netHomePref"]))
        dollars = float(pre_ai["dollars"]) if (pre_ai and pre_ai.get("dollars") is not None) else float(pat.get("dollars") if pat.get("dollars") is not None else exp["dollars"])
        archetype = (pre_ai.get("archetype") if pre_ai else None) or pat.get("archetype") or "BALANCED"
        ping_total = int(pre_ai["pingTotal"]) if (pre_ai and pre_ai.get("pingTotal") is not None) else int(pat.get("pingTotal") or 0)
        ping_side = (pre_ai.get("pingSide") if pre_ai else None) or pat.get("pingSide") or "NONE"
        line_move_pts = float(li["lineMovePts"] or 0.0)
        line_move_cents = float(li["lineMoveCents"] or 0.0)

        start_ms = g.get("startMs")
        if start_ms:
            date_s = (datetime.fromtimestamp(float(start_ms) / 1000.0, tz=timezone.utc) - timedelta(hours=5)).strftime("%Y-%m-%d")
        else:
            date_s = now_iso[:10]

        house_res = grade_side(house_team_side, sa, sh, spread_home)
        dog_res = grade_side(dog_side, sa, sh, spread_home)
        dog_covered = 1 if dog_res == "W" else (0 if dog_res == "L" else None)

        steam_res = "NONE"
        if abs(line_move_pts) >= 0.5:
            # home_now - home_open < 0 => moved toward home
            steam_side = "home" if line_move_pts < 0 else "away"
            steam_res = grade_side(steam_side, sa, sh, spread_home)
        elif abs(line_move_cents) >= 3.0:
            steam_side = fav_side if line_move_cents > 0 else dog_side
            steam_res = grade_side(steam_side, sa, sh, spread_home)

        ping_res = "NONE"
        if ping_total >= 2 and ping_side in ("DOG", "FAV"):
            pt_side = dog_side if ping_side == "DOG" else fav_side
            ping_res = grade_side(pt_side, sa, sh, spread_home)

        score_str = f"{int(sa) if sa == int(sa) else sa}-{int(sh) if sh == int(sh) else sh}"

        if key not in ledger["heatGraded"] and dollars > 0:
            hrow = {
                "key": key,
                "date": date_s,
                "sport": norm_sport(g.get("sport")),
                "matchup": g.get("matchup") or key,
                "score": score_str,
                "spreadHome": spread_home,
                "spreadAbs": round(abs(float(spread_home)), 2) if spread_home is not None else 0.0,
                "dollars": round(dollars),
                "houseNeed": house_need,
                "houseSkewPct": round(house_skew_pct, 3),
                "archetype": archetype,
                "lineMovePts": round(line_move_pts, 2),
                "lineMoveFav": round(float(li["lineMoveFav"] or 0.0), 2),
                "pingTotal": ping_total,
                "pingSide": ping_side,
                "houseResult": house_res,
                "steamResult": steam_res,
                "pingResult": ping_res,
                "dogCovered": dog_covered,
                "gradedAt": now_iso,
            }
            ledger["heatGraded"][key] = hrow
            new_heat_rows.append(hrow)

        # Grade AI call (strictly preferring frozen pregame snapshot!)
        use_ai = pre_ai or (ai_entry if ai_entry.get("pick") else None)
        if use_ai and key not in ledger["graded"]:
            side = str(use_ai.get("side") or "pass").lower()
            ai_res = "PASS" if side == "pass" else grade_side(side, sa, sh, spread_home)
            arow = {
                "key": key,
                "date": date_s,
                "sport": norm_sport(g.get("sport")),
                "matchup": g.get("matchup") or key,
                "score": score_str,
                "spreadHome": spread_home,
                "ai": {
                    "side": side,
                    "pick": use_ai.get("pick") or "Pass",
                    "confidence": int(use_ai.get("confidence") or 5),
                    "hunter": use_ai.get("hunter") or "",
                    "skeptic": use_ai.get("skeptic") or "",
                    "verdict": use_ai.get("verdict") or "",
                    "pregameFrozen": bool(pre_ai),
                },
                "heat": {
                    "archetype": archetype,
                    "dollars": round(dollars),
                    "houseNeed": house_need,
                    "houseSkewPct": round(house_skew_pct, 3),
                    "lineMovePts": round(line_move_pts, 2),
                    "pingTotal": ping_total,
                    "pingSide": ping_side,
                },
                "aiResult": ai_res,
                "houseResult": house_res,
                "gradedAt": now_iso,
            }
            ledger["graded"][key] = arow
            new_ai_rows.append(arow)

    scorecard = compute_scorecard(ledger)
    ai_record, by_sport, by_arch, by_conf, heat_stats = scorecard
    print(
        f"[learner] +{len(new_ai_rows)} AI graded (total {len(ledger['graded'])}), "
        f"+{len(new_heat_rows)} heat graded (total {len(ledger['heatGraded'])}), "
        f"house={heat_stats['houseNeed']['wins']}-{heat_stats['houseNeed']['losses']} ({heat_stats['houseNeed']['winPct']}%)",
        flush=True,
    )

    if new_ai_rows or new_heat_rows:
        r2_put("state/ai_ledger.json.gz", ledger)

    should_train = bool(GEMINI_API_KEY) and (
        len(new_ai_rows) >= 1
        or (
            not playbook.get("rules")
            and len(ledger["heatGraded"]) >= 5
        )
        or (
            len(new_heat_rows) >= 5
            and (len(ledger["heatGraded"]) - int(playbook.get("heatAtLastTrain") or 0)) >= 10
        )
    )
    if should_train:
        from google import genai

        client = genai.Client(api_key=GEMINI_API_KEY)
        # If first bootstrap with no new_heat_rows (already saved), pass existing high-handle finals
        train_heat = new_heat_rows or list(ledger["heatGraded"].values())
        train_ai = new_ai_rows or list(ledger["graded"].values())[-15:]
        res = retrain_playbook(client, ledger, playbook, scorecard, train_ai, train_heat)
        if res is not None:
            rules, lessons, note = res
            playbook = {
                "rules": rules,
                "recentLessons": lessons,
                "calibrationNote": note,
                "updatedAt": now_iso,
                "gradedAtLastTrain": len(ledger["graded"]),
                "heatAtLastTrain": len(ledger["heatGraded"]),
                "model": GEMINI_MODEL,
            }
            r2_put("state/ai_playbook.json.gz", playbook)
            print(f"[learner] retrained playbook: {len(rules)} rules, {len(lessons)} lessons", flush=True)

    recent_ai = sorted(ledger["graded"].values(), key=lambda r: r.get("gradedAt") or "", reverse=True)[:12]
    recent_heat = sorted(ledger["heatGraded"].values(), key=lambda r: float(r.get("dollars") or 0), reverse=True)[:12]

    learning_public = {
        "updatedAt": now_iso,
        "playbookUpdatedAt": playbook.get("updatedAt"),
        "aiRecord": ai_record,
        "bySport": by_sport,
        "byArchetype": by_arch,
        "byConfidence": by_conf,
        "heatStats": heat_stats,
        "calibrationNote": playbook.get("calibrationNote") or "",
        "rules": playbook.get("rules") or [],
        "recentLessons": playbook.get("recentLessons") or [],
        "recentGraded": recent_ai,
        "recentHeatGraded": [
            {
                "key": h["key"],
                "date": h["date"],
                "sport": h["sport"],
                "matchup": h["matchup"],
                "score": h["score"],
                "archetype": h["archetype"],
                "dollars": h["dollars"],
                "houseNeed": h["houseNeed"],
                "houseResult": h["houseResult"],
            }
            for h in recent_heat
        ],
    }
    r2_put("live/learning.json.gz", learning_public)


if __name__ == "__main__":
    main()

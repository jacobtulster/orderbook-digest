"""Publish current ESPN scores so GitHub Pages can update live games without waiting on the book snapshot."""
from __future__ import annotations

import json
import os
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(__file__))
import heat_cache

BOOKS = heat_cache.OUT


def load_books():
    if heat_cache.r2_enabled():
        url = f"{heat_cache.HEAT_API_URL}/books.json"
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/json",
                "User-Agent": "orderbook-heat-cache",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                if res.status == 200:
                    data = json.loads(res.read().decode("utf-8"))
                    if data.get("games"):
                        return data
        except Exception as err:
            print(f"[live] Worker books.json fallback to local file: {err}", flush=True)
    if not os.path.exists(BOOKS):
        raise SystemExit("heat/books.json is missing")
    with open(BOOKS, encoding="utf-8") as fh:
        return json.load(fh)


def main():
    books = load_books()
    games = books.get("games") or []
    if not games:
        raise SystemExit("books slate has no games")
    boards = heat_cache.load_scoreboards()
    payload = heat_cache.write_live(games, boards)
    virginia = next((row for row in games if "UVA" in str(row.get("key")) or "Virginia" in str(row.get("matchup"))), None)
    live = payload["games"].get(virginia["key"]) if virginia else None
    print(f"wrote {heat_cache.LIVE} games {len(payload['games'])} virginia {live}", flush=True)


if __name__ == "__main__":
    main()

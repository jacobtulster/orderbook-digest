"""Publish current ESPN scores so GitHub Pages can update live games without waiting on the book snapshot."""
from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
import heat_cache

BOOKS = heat_cache.OUT


def main():
    if not os.path.exists(BOOKS):
        raise SystemExit("heat/books.json is missing")
    with open(BOOKS, encoding="utf-8") as fh:
        books = json.load(fh)
    games = books.get("games") or []
    if not games:
        raise SystemExit("heat/books.json has no games")
    boards = heat_cache.load_scoreboards()
    payload = heat_cache.write_live(games, boards)
    virginia = next((row for row in games if "UVA" in str(row.get("key")) or "Virginia" in str(row.get("matchup"))), None)
    live = payload["games"].get(virginia["key"]) if virginia else None
    print(f"wrote {heat_cache.LIVE} games {len(payload['games'])} virginia {live}", flush=True)


if __name__ == "__main__":
    main()

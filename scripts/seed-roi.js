'use strict';

// Seeds roi/games.json from a full Discord export (data/digest.json from build-digest.js).
// Usage: node scripts/seed-roi.js [YYYY-MM-DD ...]   (ET slate dates; default: every day in the export)

const fs = require('fs');
const path = require('path');
const { loadStore, mergeAlerts, gradePending, saveStore } = require('./track-roi');

const SRC = path.join(__dirname, '..', 'data', 'digest.json');
// Alerts before the flicker lock and duplicate fix went live on the bot are unreliable.
const SINCE_MS = Date.parse('2026-12-21T17:19:00Z');

function slateDate(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

function dedupe(alerts) {
  const groups = new Map();
  for (const a of alerts) {
    const key = a.gameId || `${a.sport}|${a.matchup}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const out = [];
  for (const rows of groups.values()) {
    const last = new Map();
    rows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    for (const row of rows) {
      const market = `${row.market}|${row.team}`;
      const sizes = `${Math.round(row.heavySize || 0)}|${Math.round(row.thinSize || 0)}`;
      if (last.get(market) === sizes) continue;
      last.set(market, sizes);
      out.push(row);
    }
  }
  return out;
}

async function main() {
  const days = new Set(process.argv.slice(2));
  const digest = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const alerts = dedupe(digest.alerts.filter((a) => a.gameId && a.timeText && Date.parse(a.ts) >= SINCE_MS));
  const now = Date.now();
  const { games, before } = loadStore();
  const existing = new Set(games.keys());
  mergeAlerts(games, alerts, now);
  for (const [key, game] of games) {
    if (existing.has(key)) continue;
    const startMs = Date.parse(game.start);
    if (startMs < SINCE_MS + 3600000 || (days.size && !days.has(slateDate(startMs)))) games.delete(key);
  }
  await gradePending(games, now);
  saveStore(games, before, now);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

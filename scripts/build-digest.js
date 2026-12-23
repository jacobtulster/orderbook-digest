'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'digest.json');
const CHANNEL_ID = process.env.DISCORD_CHANNEL_ID || '1581054917554999347';

function loadLocalEnv() {
  const envPath = path.join(ROOT, '..', 'orderbook-pings', '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1);
    if (process.env[key] == null || process.env[key] === '') process.env[key] = value;
  }
}

function moneyNum(s) {
  if (s == null) return null;
  const t = String(s).replace(/[$,*]/g, '').trim();
  if (!t || t === 'EMPTY') return 0;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function parseRatio(text) {
  if (!text) return null;
  if (/∞/.test(text)) return null;
  const m = String(text).replace(/,/g, '').match(/([\d.]+)/);
  return m ? Number(m[1]) : null;
}

function marketKind(label, take) {
  const s = `${label || ''} ${take || ''}`;
  if (/total|over|under/i.test(s) && !/spread/i.test(label || '')) return 'total';
  if (/moneyline|^ml\b/i.test(s)) return 'moneyline';
  if (/spread/i.test(s)) return 'spread';
  if (/^(over|under)\b/i.test(take || '')) return 'total';
  if (/[+-]\d/.test(take || '')) return 'spread';
  return 'other';
}

function teamFromTake(take, thinName) {
  if (thinName) return String(thinName).trim();
  return String(take || '')
    .replace(/\s+[+-]?\d+(?:\.\d+)?$/, '')
    .replace(/\s+0$/, '')
    .trim();
}

function parseModern(msg, embed) {
  const desc = embed.description || '';
  const takeM = desc.match(/\*\*TAKE (.+?)\*\*/);
  if (!takeM) return null;
  const matchupM = desc.match(/\n\*\*([^*\n]+)\*\*\n/);
  const fields = Object.fromEntries((embed.fields || []).map((f) => [f.name, f.value]));
  const market = fields.Market || '';
  const [league, ...rest] = market.split(' · ');
  const heavyLines = String(fields.Heavy || '').split('\n');
  const thinLines = String(fields.Thin || '').split('\n');
  const timeM = desc.match(/⏱\s*([^\n]+)/);
  const take = takeM[1].trim();
  const thinName = (thinLines[1] || '').trim();
  const heavyName = (heavyLines[1] || '').trim();
  const odds = [...desc.matchAll(/^\*\*.+?\*\*\s+`[^`]+`\s+@\s+`([+-]?[\d.]+)`/gm)].map((m) => Number(m[1]));
  return {
    id: msg.id,
    ts: msg.timestamp,
    sport: embed.title || '',
    league: league || '',
    market: rest.join(' · ') || market,
    kind: marketKind(market, take),
    take,
    team: teamFromTake(take, thinName),
    opponent: heavyName,
    matchup: matchupM ? matchupM[1] : '',
    gameId: (embed.url || '').split('/').pop() || '',
    url: embed.url || '',
    heavyName,
    heavySize: moneyNum(heavyLines[0]),
    thinName,
    thinSize: moneyNum(thinLines[0]),
    heavyOdds: Number.isFinite(odds[0]) ? odds[0] : null,
    thinOdds: Number.isFinite(odds[1]) ? odds[1] : null,
    ratio: parseRatio(fields.Ratio),
    timeText: timeM ? timeM[1] : '',
  };
}

function parseEarly(msg, embed) {
  const desc = embed.description || '';
  const lines = desc.split('\n').map((s) => s.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const title = embed.title || '';
  const sportM = title.match(/^([A-Z0-9-]+)\s+(.*)$/);
  const vs = lines[1].match(/^(.+?)\s+\$([\d,]+)\s+@\s+([+-]?[\d.]+)\s+vs\s+(.+?)\s+(\$[\d,]+|EMPTY)(?:\s+@\s+([+-]?[\d.]+))?/i);
  if (!vs) return null;
  const aSize = moneyNum(vs[2]);
  const bSize = vs[5] === 'EMPTY' ? 0 : moneyNum(vs[5]);
  const aHeavy = aSize >= bSize;
  const take = aHeavy ? vs[4].trim() : vs[1].trim();
  const opponent = aHeavy ? vs[1].trim() : vs[4].trim();
  const hiSize = aHeavy ? aSize : bSize;
  const loSize = aHeavy ? bSize : aSize;
  const ratio = loSize > 0 ? hiSize / loSize : null;
  return {
    id: msg.id,
    ts: msg.timestamp,
    sport: sportM ? sportM[1] : title,
    league: sportM ? sportM[1] : '',
    market: lines[0],
    kind: marketKind(lines[0], take),
    take,
    team: take,
    opponent,
    matchup: sportM ? sportM[2] : title,
    gameId: '',
    url: '',
    heavyName: opponent,
    heavySize: hiSize,
    thinName: take,
    thinSize: loSize,
    ratio: ratio == null ? null : Math.round(ratio * 10) / 10,
    timeText: '',
  };
}

async function fetchAll(channelId, token) {
  const messages = [];
  let before = '';
  for (;;) {
    const url = `https://discord.com/api/v10/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ''}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bot ${token}`,
        'User-Agent': 'DiscordBot (orderbook-digest, 1.0)',
      },
    });
    if (res.status === 429) {
      const body = await res.json();
      const wait = Math.ceil((body.retry_after || 1) * 1000) + 80;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`Discord HTTP ${res.status}: ${await res.text()}`);
    const batch = await res.json();
    if (!Array.isArray(batch) || !batch.length) break;
    messages.push(...batch);
    before = batch[batch.length - 1].id;
    process.stdout.write(`fetched ${messages.length}\r`);
    if (batch.length < 100) break;
    await new Promise((r) => setTimeout(r, 350));
  }
  messages.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return messages;
}

function buildDigest(messages) {
  const alerts = [];
  let skipped = 0;
  let unparsed = 0;
  for (const msg of messages) {
    if (!msg.embeds || !msg.embeds.length) {
      skipped += 1;
      continue;
    }
    const embed = msg.embeds[0];
    const row = parseModern(msg, embed) || parseEarly(msg, embed);
    if (!row) {
      unparsed += 1;
      continue;
    }
    if (row.kind === 'total' || /^(over|under)\b/i.test(row.team)) {
      skipped += 1;
      continue;
    }
    alerts.push(row);
  }

  return {
    exportedAt: new Date().toISOString(),
    source: 'orderbook-pings',
    channelId: CHANNEL_ID,
    messageCount: messages.length,
    alertCount: alerts.length,
    skipped,
    unparsed,
    alerts: alerts.map((a) => ({
      id: a.id,
      ts: a.ts,
      sport: a.sport,
      league: a.league,
      market: a.market,
      kind: a.kind,
      take: a.take,
      team: a.team,
      opponent: a.opponent,
      matchup: a.matchup,
      gameId: a.gameId,
      url: a.url,
      ratio: a.ratio,
      thinSize: a.thinSize,
      heavySize: a.heavySize,
      heavyOdds: a.heavyOdds,
      thinOdds: a.thinOdds,
      timeText: a.timeText,
    })),
  };
}

async function main() {
  loadLocalEnv();
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error('DISCORD_BOT_TOKEN is missing');
  const messages = await fetchAll(CHANNEL_ID, token);
  const digest = buildDigest(messages);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(digest));
  console.log(`\nwrote ${OUT}`);
  console.log(JSON.stringify({
    messages: digest.messageCount,
    alerts: digest.alertCount,
    skipped: digest.skipped,
    unparsed: digest.unparsed,
    first: digest.alerts[0] && digest.alerts[0].ts,
    last: digest.alerts[digest.alerts.length - 1] && digest.alerts[digest.alerts.length - 1].ts,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

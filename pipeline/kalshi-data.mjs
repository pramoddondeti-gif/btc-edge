// Kalshi KXBTC15M history (official targets, settlement values, results) + per-minute market prices.
import fs from 'node:fs';
import path from 'node:path';
import { CACHE } from './data.mjs';

const API = 'https://api.elections.kalshi.com/trade-api/v2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, tries = 6) {
  for (let a = 0; a < tries; a++) {
    const r = await fetch(url).catch(() => null);
    if (r && r.ok) return r.json();
    if (r && r.status === 404) return null;
    await sleep(r && r.status === 429 ? 1500 * (a + 1) : 1000 * (a + 1));
  }
  throw new Error('failed ' + url);
}

// All settled 15-minute windows (incremental cache)
export async function settledWindows() {
  const file = path.join(CACHE, 'kalshi-settled.json');
  const have = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const known = new Set(have.map((m) => m.ticker));
  const fresh = [];
  let cursor = '';
  for (let page = 0; page < 500; page++) {
    const j = await get(`${API}/markets?series_ticker=KXBTC15M&status=settled&limit=1000${cursor ? '&cursor=' + cursor : ''}`);
    let hitKnown = false;
    for (const m of j.markets) {
      if (known.has(m.ticker)) { hitKnown = true; continue; }
      if (!m.floor_strike || !m.expiration_value || !m.result) continue;
      fresh.push({ ticker: m.ticker, open: Date.parse(m.open_time), close: Date.parse(m.close_time), target: +m.floor_strike, settle: +m.expiration_value, yes: m.result === 'yes' ? 1 : 0 });
    }
    cursor = j.cursor;
    if (!cursor || hitKnown) break;
  }
  const all = [...have, ...fresh].sort((a, b) => a.open - b.open);
  fs.writeFileSync(file, JSON.stringify(all));
  return all;
}

// Per-minute Kalshi prices for one market: yes bid/ask at the end of each minute
export async function marketMinutes(w) {
  const file = path.join(CACHE, 'kalshi-candles', `${w.ticker}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const j = await get(`${API}/series/KXBTC15M/markets/${w.ticker}/candlesticks?start_ts=${w.open / 1000 - 60}&end_ts=${w.close / 1000}&period_interval=1`);
  const out = (j?.candlesticks || []).map((c) => ({
    t: c.end_period_ts * 1000,
    bid: c.yes_bid?.close_dollars != null ? +c.yes_bid.close_dollars : null,
    ask: c.yes_ask?.close_dollars != null ? +c.yes_ask.close_dollars : null,
    last: c.price?.close_dollars != null ? +c.price.close_dollars : null,
    vol: +(c.volume_fp || 0),
  }));
  fs.writeFileSync(file, JSON.stringify(out));
  return out;
}
export async function manyMarketMinutes(ws, perSec = 9) {
  const out = new Map(); let i = 0;
  for (const w of ws) {
    out.set(w.ticker, await marketMinutes(w));
    if (++i % perSec === 0) await sleep(1000);
  }
  return out;
}

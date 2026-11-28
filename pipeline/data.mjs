// Data download + caching for the pipeline (Node 18+). All sources are free.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const CACHE = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'cache');
fs.mkdirSync(CACHE, { recursive: true });

async function get(url, tries = 4) {
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(url);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return r;
    } catch (e) {
      if (a === tries - 1) throw e;
      await new Promise((res) => setTimeout(res, 1000 * 2 ** a));
    }
  }
}
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

// Binance stores spot timestamps in microseconds from 2025 on; normalize to ms.
const ms = (t) => (t > 1e14 ? Math.floor(t / 1000) : t);
const toCandle = (r) => ({ t: ms(+r[0]), o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], n: +r[8], tb: +r[9] });

// Full 1h history from data.binance.vision monthly archives + recent bars from the public API.
export async function klines(symbol, interval = '1h', startYM = [2017, 8]) {
  const now = new Date();
  const months = [];
  for (let y = startYM[0], m = startYM[1]; y < now.getUTCFullYear() || (y === now.getUTCFullYear() && m <= now.getUTCMonth()); m === 12 ? (y++, (m = 1)) : m++) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  const rows = (await pool(months, 8, async (ym) => {
    const file = path.join(CACHE, `${symbol}-${interval}-${ym}.csv`);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    const r = await get(`https://data.binance.vision/data/spot/monthly/klines/${symbol}/${interval}/${symbol}-${interval}-${ym}.zip`);
    if (!r) return '';
    const zip = path.join(CACHE, `${symbol}-${interval}-${ym}.zip`);
    fs.writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
    const csv = execFileSync('unzip', ['-p', zip], { maxBuffer: 1 << 30 }).toString();
    fs.unlinkSync(zip);
    fs.writeFileSync(file, csv);
    return csv;
  })).join('\n').split('\n').filter((l) => /^\d/.test(l)).map((l) => toCandle(l.split(',')));

  // recent bars (current month, not yet archived)
  let start = rows.length ? rows[rows.length - 1].t + 1 : Date.UTC(...startYM);
  for (;;) {
    const r = await get(`https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${start}&limit=1000`);
    const arr = await r.json();
    if (!arr.length) break;
    rows.push(...arr.map(toCandle));
    start = ms(arr[arr.length - 1][0]) + 1;
    if (arr.length < 1000) break;
  }
  // de-duplicate, sort, and drop the still-forming candle
  const seen = new Map(); for (const k of rows) seen.set(k.t, k);
  const out = [...seen.values()].sort((a, b) => a.t - b.t);
  const step = { '1m': 60e3, '1h': 3600e3, '1d': 86400e3 }[interval];
  return out.filter((k) => k.t + step <= Date.now());
}

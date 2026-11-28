// Candle data for the model and the chart.
//  - Model context: Binance 1-minute candles (they include taker-buy volume, which the model was trained on).
//    Only RETURNS and FLOW come from Binance; the price level always comes from the USD composite.
//  - Chart: Coinbase BTC-USD candles (the largest exchange in Kalshi's settlement index).
const BINANCE = 'https://data-api.binance.vision/api/v3';
const COINBASE = 'https://api.exchange.coinbase.com';
const ms = (t) => (t > 1e14 ? Math.floor(t / 1000) : t);

export async function binance1m(limit = 1000, endTime) {
  const r = await fetch(`${BINANCE}/klines?symbol=BTCUSDT&interval=1m&limit=${limit}${endTime ? '&endTime=' + endTime : ''}`, { cache: 'no-store' });
  return (await r.json()).map((k) => ({ t: ms(+k[0]), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], n: +k[8], tb: +k[9] }));
}
// ~1,600 minutes so the 24-hour volatility estimate is fully warmed up
export async function modelBars() {
  const a = await binance1m(1000);
  const b = await binance1m(600, a[0].t - 1);
  return [...b, ...a];
}

// Coinbase candles. granularity seconds: 60, 900, 3600 (4h is built from 1h, 7m from 1m)
async function coinbase(gran, pages = 1) {
  let end = Math.floor(Date.now() / 1000), out = [];
  for (let p = 0; p < pages; p++) {
    const start = end - gran * 300;
    const r = await fetch(`${COINBASE}/products/BTC-USD/candles?granularity=${gran}&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`, { cache: 'no-store' });
    const rows = await r.json();
    if (!Array.isArray(rows) || !rows.length) break;
    out = out.concat(rows.map(([t, l, h, o, c, v]) => ({ t: t * 1000, o, h, l, c, v })));
    end = start;
  }
  const m = new Map(out.map((k) => [k.t, k]));
  return [...m.values()].sort((a, b) => a.t - b.t);
}
function group(c, minutes) {
  const w = minutes * 60e3, out = [];
  for (const k of c) {
    const b = Math.floor(k.t / w) * w, last = out[out.length - 1];
    if (!last || last.t !== b) out.push({ t: b, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v });
    else { last.h = Math.max(last.h, k.h); last.l = Math.min(last.l, k.l); last.c = k.c; last.v += k.v; }
  }
  return out;
}
// Closed 15m / 1h / 4h Coinbase candles for support & resistance zones (USD, same dollars as Kalshi's target)
export async function srCandles() {
  const now = Date.now(), closed = (c, tf) => c.filter((k) => k.t + tf * 60e3 <= now);
  const [m15, h1] = await Promise.all([coinbase(900, 2), coinbase(3600, 3)]);
  return { 15: closed(m15, 15), 60: closed(h1, 60), 240: closed(group(h1, 240), 240) };
}
export const TIMEFRAMES = { '1m': 1, '3m': 3, '7m': 7, '15m': 15, '1h': 60, '4h': 240 };
export async function chartCandles(tf) {
  if (tf === '1m') return coinbase(60, 1);                      // 300 one-minute candles (5 hours)
  if (tf === '3m') return group(await coinbase(60, 3), 3);      // 900 minutes -> 300 bars
  if (tf === '7m') return group(await coinbase(60, 8), 7);      // 2,400 minutes -> ~340 bars
  if (tf === '15m') return coinbase(900, 2);
  if (tf === '1h') return coinbase(3600, 2);
  return group(await coinbase(3600, 4), 240);                   // 1,200 hours -> 300 bars
}

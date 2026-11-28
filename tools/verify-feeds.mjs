// Verifies the live feeds: (1) composite price vs Kalshi's official BRTI-based target,
// (2) taker-side classification vs each venue's bid/ask, (3) cross-venue agreement.
// Usage: node tools/verify-feeds.mjs [windows=1]
import { LiveFeeds, PRICE_VENUES } from '../js/live/feeds.js';
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const nWin = +(process.argv[2] || 1);
const secs = new Map();       // second -> composite price
const check = {};             // venue -> {ok, bad, atMid}
const lastQ = {};
const f = new LiveFeeds({
  onQuote: (v, q) => (lastQ[v] = q),
  onTrade: (tr) => {
    const q = lastQ[tr.venue === 'binance' ? null : tr.venue]; if (!q) return;
    const mid = (q.bid + q.ask) / 2, c = (check[tr.venue] ||= { ok: 0, bad: 0, atMid: 0 });
    if (tr.price === mid) c.atMid++; else if ((tr.price > mid) === tr.buy) c.ok++; else c.bad++;
  },
});
f.start();
const tick = setInterval(() => { const p = f.price(); if (p) secs.set(Math.floor(Date.now() / 1000), p); }, 250);
const W = 900e3;
let done = 0;
async function checkBoundary(T) {
  const avg = []; for (let s = T / 1000 - 60; s < T / 1000; s++) if (secs.has(s)) avg.push(secs.get(s).price);
  const mine = avg.reduce((a, b) => a + b, 0) / avg.length;
  for (let k = 0; k < 20; k++) {
    const r = await fetch(`${KALSHI}/markets?series_ticker=KXBTC15M&status=open`).then((r) => r.json());
    const m = r.markets.find((x) => Date.parse(x.open_time) === T);
    if (m && m.floor_strike) {
      console.log(`WINDOW ${new Date(T).toISOString()} Kalshi target ${m.floor_strike}  ours ${mine.toFixed(2)}  diff ${(mine - m.floor_strike).toFixed(2)} (${((mine / m.floor_strike - 1) * 1e4).toFixed(2)} bp) from ${avg.length} seconds`);
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log('Kalshi market for', new Date(T).toISOString(), 'not found');
}
setInterval(() => {
  const p = f.price();
  if (p) console.log(new Date().toISOString().slice(11, 19), 'composite', p.price.toFixed(2), 'venues', p.venues.join(','), 'max spread across venues $' + p.spread.toFixed(2));
}, 60000);
const next = Math.ceil(Date.now() / W) * W;
console.log('first boundary', new Date(next).toISOString());
for (let k = 0; k < nWin; k++) setTimeout(async () => {
  await checkBoundary(next + k * W);
  if (++done === nWin) {
    console.log('TAKER-SIDE CHECK (trade price vs mid of that venue\'s latest quote):');
    for (const [v, c] of Object.entries(check)) console.log(`  ${v}: consistent ${c.ok}, inconsistent ${c.bad}, at-mid ${c.atMid} -> ${(100 * c.ok / (c.ok + c.bad)).toFixed(1)}%`);
    process.exit(0);
  }
}, next + k * W - Date.now() + 2000);

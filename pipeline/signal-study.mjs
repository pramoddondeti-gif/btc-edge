// Graded trade signals (A+ … B−), only when Kalshi prices our side under 85¢, several allowed per window.
// Tested on out-of-sample model predictions vs real Kalshi prices: older half and newer half separately.
// Every qualifying minute counts as a trade (that is how the live site can fire repeatedly in a window).
import fs from 'node:fs';
import { gradeSide, TIERS } from '../js/core/signals.js';
import { kalshiFee } from '../js/core/kalshi-model.js';

const rows = JSON.parse(fs.readFileSync(new URL('./cache/oos-rows.json', import.meta.url))).filter((r) => r.ask != null && r.bid != null);
const opens = [...new Set(rows.map((r) => r.open))].sort((a, b) => a - b), mid = opens[Math.floor(opens.length / 2)];
const trades = [];
for (const r of rows) for (const up of [true, false]) {
  const g = gradeSide({ p: r.p, yesBid: r.bid, yesAsk: r.ask, z: r.z, f5: r.f5, f15: r.f15, m5: r.m5, ac: r.ac, zn: r.zn, e: r.e }, up);
  if (!g) continue;
  const win = (r.y === 1) === up;
  trades.push({ older: r.open < mid, t: r.t, tier: g.tier, cost: g.cost, win, pnl: (win ? 1 : 0) - g.cost - g.fee });
}
function stats(a) {
  if (!a.length) return null;
  const byW = new Map(); for (const x of a) byW.set(x.t, (byW.get(x.t) || 0) + x.pnl);
  const w = [...byW.values()], mw = w.reduce((s, x) => s + x, 0) / w.length, sd = Math.sqrt(w.reduce((s, x) => s + (x - mw) ** 2, 0) / Math.max(1, w.length - 1));
  return { n: a.length, windows: w.length, winRate: a.filter((x) => x.win).length / a.length, avgPnl: a.reduce((s, x) => s + x.pnl, 0) / a.length,
    avgCost: a.reduce((s, x) => s + x.cost, 0) / a.length, t: sd ? mw / (sd / Math.sqrt(w.length)) : 0 };
}
const out = { generated: Date.now(), maxPrice: 0.85, windowsTested: opens.length, splitAt: mid, tiers: {} };
for (const T of TIERS) {
  const f = (x) => x.tier === T;
  out.tiers[T] = { older: stats(trades.filter((x) => x.older && f(x))), newer: stats(trades.filter((x) => !x.older && f(x))), all: stats(trades.filter(f)) };
}
out.overall = { older: stats(trades.filter((x) => x.older)), newer: stats(trades.filter((x) => !x.older)), all: stats(trades) };
out.coverage = new Set(trades.map((x) => x.t)).size / opens.length;
const fmt = (s) => (s ? `n ${String(s.n).padStart(4)} win ${(s.winRate * 100).toFixed(0).padStart(3)}% avg ${(s.avgPnl * 100).toFixed(1).padStart(5)}¢ (paid ${(s.avgCost * 100).toFixed(0)}¢) t ${s.t.toFixed(1)}` : '—');
for (const T of [...TIERS, 'overall']) { const v = T === 'overall' ? out.overall : out.tiers[T]; console.log(T.padEnd(8), 'older:', fmt(v.older).padEnd(48), 'newer:', fmt(v.newer)); }
console.log('windows with at least one signal:', (out.coverage * 100).toFixed(0) + '%');
// 3-minute check-ins: the model's side at minutes 0, 3, 6, 9, 12 (all out-of-sample windows)
const allRows = JSON.parse(fs.readFileSync(new URL('./cache/oos-rows.json', import.meta.url)));
out.checkins = {};
for (const e of [0, 3, 6, 9, 12]) {
  const R = allRows.filter((r) => r.e === e), P = R.filter((r) => r.ask != null && r.bid != null);
  const cost = (r) => (r.p >= 0.5 ? r.ask : 1 - r.bid);
  out.checkins[e] = { n: R.length, winRate: R.filter((r) => (r.p >= 0.5) === (r.y === 1)).length / R.length,
    avgCost: P.length ? P.reduce((a, r) => a + cost(r), 0) / P.length : null,
    avgPnl: P.length ? P.reduce((a, r) => a + ((r.p >= 0.5) === (r.y === 1) ? 1 : 0) - cost(r) - kalshiFee(cost(r)), 0) / P.length : null };
  console.log(`check-in minute ${e}: right ${(out.checkins[e].winRate * 100).toFixed(1)}%`);
}
fs.writeFileSync(new URL('../data/signal.json', import.meta.url), JSON.stringify(out));
console.log('wrote data/signal.json');

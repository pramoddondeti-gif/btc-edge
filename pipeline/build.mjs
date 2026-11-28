// Kalshi 15-minute BTC pipeline:
//   1. Kalshi settled windows (official target / settlement / result) + per-minute Kalshi prices
//   2. Binance 1-minute candles with taker-buy volume (2 years) for volatility, flow and momentum
//   3. Walk-forward backtest of the window model vs pure math vs the Kalshi market itself
//   4. 5m / 15m / 1h direction models
//   -> data/kalshi.json
// Run: node pipeline/build.mjs   (behind an HTTPS proxy: NODE_USE_ENV_PROXY=1)
import fs from 'node:fs';
import path from 'node:path';
import { klines } from './data.mjs';
import { settledWindows, manyMarketMinutes } from './kalshi-data.mjs';
import * as M from '../js/core/math.js';
import { extraSeries, fitSeasonality, fitHAR, harSigma } from '../js/core/quant-features.js';
import { buildMTFLevels, zonesAt, zoneFeatures } from '../js/core/levels.js';
import { contextSeries, windowFeatures, dirFeatures, vec, pureProb, modelProb, WINDOW_FEATURES, DIR_FEATURES, kalshiFee } from '../js/core/kalshi-model.js';

const OUT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../data');
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const MIN = 60e3, WEEK = 7 * 86400e3;

// ---------- data ----------
log('Kalshi settled windows');
const windows = await settledWindows();
log('windows', windows.length);
log('Binance 1m candles');
const startYM = (() => { const d = new Date(Date.now() - 730 * 86400e3); return [d.getUTCFullYear(), d.getUTCMonth() + 1]; })();
const bars = await klines('BTCUSDT', '1m', startYM);
log('bars', bars.length);
const ctx = contextSeries(bars);
const idxOf = new Map(bars.map((b, i) => [b.t, i]));
// HAR-RV volatility forecast + intraday seasonality, calibrated only on data BEFORE the first Kalshi window
const seas = fitSeasonality(bars, windows[0].open - 86400e3);
const har = fitHAR(bars, windows[0].open - 86400e3, seas);
const ex = extraSeries(bars, null, ctx);
// 15m / 1h / 4h support & resistance zones (no look-ahead; only levels known before each snapshot)
const MTFL = buildMTFLevels(bars), knownT = MTFL.map((l) => l.known);
const zonesNear = (t) => { let lo = 0, hi = knownT.length; const from = t - 31 * 86400e3; while (lo < hi) { const m = (lo + hi) >> 1; if (knownT[m] < from) lo = m + 1; else hi = m; } let end = lo; while (end < knownT.length && knownT[end] <= t) end++; return zonesAt(MTFL.slice(lo, end), t); };
log('S/R levels', MTFL.length);
log('HAR R2', har.r2.toFixed(3));
const typical = (b) => (b.o + b.h + b.l + b.c) / 4;

// ---------- window snapshots ----------
log('building window snapshots');
const snaps = [];          // one row per window × elapsed minute
let agree = 0, agreeN = 0;
for (const w of windows) {
  const iK = idxOf.get(w.open - MIN), iS = idxOf.get(w.close - MIN);
  if (iK === undefined || iS === undefined) continue;
  const Kb = typical(bars[iK]), Sb = typical(bars[iS]);
  agreeN++; if ((Sb >= Kb ? 1 : 0) === w.yes) agree++;
  for (let e = 0; e <= 14; e++) {
    const i = idxOf.get(w.open + (e - 1) * MIN); const c = i !== undefined ? ctx[i] : null;
    if (!c || !ex[i]) continue;
    const tau = 15 - e;
    snaps.push({ w, e, tau, x: windowFeatures(c, bars[i].c, Kb, tau, harSigma(har, ex[i], seas, c.t), zoneFeatures(zonesNear(c.t), bars[i].c, Kb, c.sigma, tau)), pure: pureProb(bars[i].c, Kb, c.sigma, tau), y: w.yes });
  }
}
log('snapshots', snaps.length, 'binance-proxy agreement with Kalshi results', (agree / agreeN).toFixed(4));

// ---------- walk-forward (weekly) ----------
log('walk-forward window model');
const t0 = windows[0].open;
const weekOf = (t) => Math.floor((t - t0) / WEEK);
const lastWeek = weekOf(windows[windows.length - 1].open);
const oos = [];  // out-of-sample predictions
const folds = [];
for (let wk = 2; wk <= lastWeek; wk++) {
  const train = snaps.filter((s) => weekOf(s.w.open) < wk && s.w.close < t0 + wk * WEEK - 15 * MIN);
  const test = snaps.filter((s) => weekOf(s.w.open) === wk);
  if (train.length < 5000 || !test.length) continue;
  const m = M.fitLogistic(train.map((s) => vec(s.x, WINDOW_FEATURES)), train.map((s) => s.y), { l2: 2 });
  const model = { features: WINDOW_FEATURES, ...m };
  const p = test.map((s) => modelProb(model, s.x));
  test.forEach((s, k) => oos.push({ ...s, p: p[k] }));
  folds.push({ week: wk, from: t0 + wk * WEEK, n: test.length, brierModel: M.brier(p, test.map((s) => s.y)), brierPure: M.brier(test.map((s) => s.pure), test.map((s) => s.y)) });
}
log('oos rows', oos.length);

// ---------- Kalshi market prices for the out-of-sample windows ----------
const oosWindows = [...new Map(oos.map((s) => [s.w.ticker, s.w])).values()];
const recent = oosWindows.slice(-Number(process.env.KALSHI_CANDLE_WINDOWS || 3000));
log('Kalshi per-minute prices for', recent.length, 'windows (cached after first run)');
const mk = await manyMarketMinutes(recent);
for (const s of oos) {
  const c = mk.get(s.w.ticker); if (!c) continue;
  const at = s.w.open + s.e * MIN;
  const k = c.find((x) => x.t === at);
  if (k && k.bid != null && k.ask != null && k.ask > 0 && k.ask >= k.bid && k.ask - k.bid <= 0.1) { s.kBid = k.bid; s.kAsk = k.ask; s.kMid = (k.bid + k.ask) / 2; }
}

// ---------- evaluation ----------
const acc = (p, y) => M.mean(p.map((pi, i) => +((pi >= 0.5) === (y[i] === 1))));
const evalSet = (rows, key) => ({ n: rows.length, brier: M.brier(rows.map((r) => r[key]), rows.map((r) => r.y)), acc: acc(rows.map((r) => r[key]), rows.map((r) => r.y)) });
const withMkt = oos.filter((s) => s.kMid != null);
// save out-of-sample predictions next to Kalshi's prices for the signal study (pipeline/signal-study.mjs)
fs.writeFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'cache', 'oos-rows.json'),
  JSON.stringify(oos.map((s) => ({ t: s.w.ticker, open: s.w.open, e: s.e, p: +s.p.toFixed(5), y: s.y, bid: s.kBid ?? null, ask: s.kAsk ?? null,
    z: +s.x.z.toFixed(4), zn: +s.x.zNet.toFixed(4), f5: +s.x.flow5s.toFixed(4), f15: +s.x.flow15s.toFixed(4), m5: +s.x.mom5s.toFixed(4), ac: +s.x.accels.toFixed(4) }))));
const byMinute = [];
for (let e = 0; e <= 14; e++) {
  const rows = oos.filter((s) => s.e === e), rm = withMkt.filter((s) => s.e === e);
  byMinute.push({ elapsed: e, minutesLeft: 15 - e, n: rows.length, model: evalSet(rows, 'p'), pure: evalSet(rows, 'pure'),
    vsMarket: rm.length ? { n: rm.length, model: evalSet(rm, 'p'), market: evalSet(rm, 'kMid') } : null });
}
const summary = {
  model: evalSet(oos, 'p'), pure: evalSet(oos, 'pure'),
  vsMarket: { n: withMkt.length, model: evalSet(withMkt, 'p'), market: evalSet(withMkt, 'kMid'), blend: evalSet(withMkt.map((s) => ({ ...s, b: (s.p + s.kMid) / 2 })), 'b') },
  calibration: M.calibrationBins(oos.map((s) => s.p), oos.map((s) => s.y), 10),
};
// Simulated trading vs Kalshi prices (out-of-sample, fees included, max one trade per window)
const sims = [];
for (const edge of [0.03, 0.05, 0.08, 0.12]) {
  const byW = new Map();
  for (const s of withMkt) {
    if (s.e < 1 || s.e > 13 || byW.has(s.w.ticker)) continue;
    if (s.p - s.kAsk >= edge) byW.set(s.w.ticker, { side: 'yes', price: s.kAsk, win: s.y === 1 });
    else if (s.kBid - s.p >= edge) byW.set(s.w.ticker, { side: 'no', price: 1 - s.kBid, win: s.y === 0 });
  }
  const tr = [...byW.values()];
  const pnl = tr.map((t) => (t.win ? 1 : 0) - t.price - kalshiFee(t.price));
  sims.push({ edge, trades: tr.length, winRate: M.mean(tr.map((t) => +t.win)), avgPrice: M.mean(tr.map((t) => t.price)), avgProfitPerContract: M.mean(pnl), totalPerContract: M.sum(pnl) });
}
log('OOS brier model', summary.model.brier.toFixed(4), 'pure', summary.pure.brier.toFixed(4), '| vs market (n=' + withMkt.length + ') model', summary.vsMarket.model.brier.toFixed(4), 'market', summary.vsMarket.market.brier.toFixed(4));

// final window model on everything
const finalW = M.fitLogistic(snaps.map((s) => vec(s.x, WINDOW_FEATURES)), snaps.map((s) => s.y), { l2: 2 });
const windowModel = { features: WINDOW_FEATURES, w: finalW.w.map(r4), mu: finalW.mu.map((v) => +v.toPrecision(6)), sd: finalW.sd.map((v) => +v.toPrecision(6)), nTrain: snaps.length };

// ---------- 5m / 15m / 1h direction models ----------
log('direction models');
const H = [5, 15, 60];
const dirRows = [];
for (let i = 200; i < bars.length - 60; i += 7) { if (!ctx[i]) continue; dirRows.push({ i, t: ctx[i].t, x: vec(dirFeatures(ctx[i]), DIR_FEATURES) }); }
const yOf = (i, h) => (bars[i + h].c > bars[i].c ? 1 : 0);
const testStart = Date.now() - 365 * 86400e3;
const direction = {};
for (const h of H) {
  const preds = [], ys = []; const months = [];
  for (let m0 = testStart; m0 < Date.now(); m0 += 30 * 86400e3) {
    const tr = dirRows.filter((r) => r.t + h * MIN < m0), te = dirRows.filter((r) => r.t >= m0 && r.t < m0 + 30 * 86400e3 && r.i + h < bars.length);
    if (!te.length) continue;
    const sub = tr.filter((_, k) => k % 2 === 0);
    const m = M.fitLogistic(sub.map((r) => r.x), sub.map((r) => yOf(r.i, h)), { l2: 5, iters: 15 });
    const p = te.map((r) => M.predictLogistic(m, r.x)), y = te.map((r) => yOf(r.i, h));
    preds.push(...p); ys.push(...y);
    months.push({ from: m0, auc: M.auc(p, y), acc: acc(p, y), n: te.length });
  }
  const conf = preds.map((p, k) => [p, ys[k]]).filter(([p]) => Math.abs(p - 0.5) >= 0.03);
  const half = dirRows.filter((_, k) => k % 2 === 0);
  const fin = M.fitLogistic(half.map((r) => r.x), half.map((r) => yOf(r.i, h)), { l2: 5, iters: 20 });
  direction[h] = {
    model: { features: DIR_FEATURES, w: fin.w.map(r4), mu: fin.mu.map((v) => +v.toPrecision(6)), sd: fin.sd.map((v) => +v.toPrecision(6)) },
    test: { auc: M.auc(preds, ys), acc: acc(preds, ys), n: preds.length, confident: { n: conf.length, acc: conf.length ? M.mean(conf.map(([p, y]) => +((p >= 0.5) === (y === 1)))) : null }, months },
  };
  log(`dir ${h}m AUC`, direction[h].test.auc.toFixed(4), 'acc', direction[h].test.acc.toFixed(4));
}

// ---------- write ----------
fs.writeFileSync(path.join(OUT, 'kalshi.json'), JSON.stringify({
  generated: Date.now(),
  data: { windows: windows.length, firstWindow: windows[0].open, lastWindow: windows[windows.length - 1].open, bars: bars.length, firstBar: bars[0].t, binanceAgreement: agree / agreeN, yesRate: M.mean(windows.map((w) => w.yes)) },
  windowModel, summary, byMinute, folds, sims, direction,
  har: { beta: har.beta.map((b) => +b.toPrecision(8)), s2: +har.s2.toPrecision(8), r2: har.r2 }, seasonality: seas,
  sigma: { ewmaHalfLifeMin: 20, slowWindowMin: 1440, blend: [0.6, 0.4] },
}));
log('wrote data/kalshi.json');

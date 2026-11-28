// Feature experiments for the Kalshi 15-minute model. Every candidate is judged by the SAME weekly
// walk-forward backtest on real Kalshi windows, against the current model, with three checks:
//   1. out-of-sample Brier score improves
//   2. the improvement is statistically significant (paired t-test across windows, |t| > 3)
//   3. it improves in most individual weeks
// Run: NODE_USE_ENV_PROXY=1 node --max-old-space-size=8000 pipeline/experiment.mjs
import { klines } from './data.mjs';
import { settledWindows } from './kalshi-data.mjs';
import * as M from '../js/core/math.js';
import { fitGBM, predictGBM } from '../js/core/gbm.js';
import { contextSeries, windowFeatures, vec, WINDOW_FEATURES } from '../js/core/kalshi-model.js';
import { extraSeries, fitSeasonality, fitHAR, harSigma, seasonalFactor } from '../js/core/quant-features.js';
import { ictSeries, ICT_GROUPS } from '../js/core/ict-features.js';
import { buildLevels, levelsAt, levelFeatures, recentFeatures, buildMTFLevels, zonesAt, zoneFeatures } from '../js/core/levels.js';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const MIN = 60e3, WEEK = 7 * 86400e3;
const windows = await settledWindows();
const startYM = (() => { const d = new Date(Date.now() - 730 * 86400e3); return [d.getUTCFullYear(), d.getUTCMonth() + 1]; })();
const bars = await klines('BTCUSDT', '1m', startYM), eth = await klines('ETHUSDT', '1m', startYM);
log('bars', bars.length, 'eth', eth.length);
const ctx = contextSeries(bars);
const fitEnd = windows[0].open - 86400e3;                    // calibrate HAR + seasonality BEFORE any Kalshi window (no leakage)
const seas = fitSeasonality(bars, fitEnd);
const har = fitHAR(bars, fitEnd, seas);
log('HAR coefficients', har.beta.map((b) => b.toFixed(3)).join(' '), 'R2', har.r2.toFixed(3));
const ex = extraSeries(bars, eth, ctx);
// EMAs on log price. 1-minute chart: 9/21/50. 5-minute chart equivalents: 45/105/250 one-minute bars.
const EMA = {};
if (process.env.ROUND === '7') { const lc = bars.map((b) => Math.log(b.c)); for (const nE of [9, 21, 50, 45, 105, 250]) { const k = 2 / (nE + 1), a = new Float64Array(lc.length); let e = lc[0]; for (let j = 0; j < lc.length; j++) { e = j ? lc[j] * k + e * (1 - k) : lc[0]; a[j] = e; } EMA[nE] = a; } log('EMAs built'); }
const ict = process.env.ROUND === '3' ? ictSeries(bars, eth) : null;
if (ict) log('ICT detectors done');
const LV = process.env.ROUND === '5' ? buildLevels(bars) : null;
const MTFL = process.env.ROUND === '8' ? buildMTFLevels(bars) : null;
const knownT = MTFL ? MTFL.map((l) => l.known) : null;
const zonesNear = (t) => { let lo = 0, hi = knownT.length; const from = t - 31 * 86400e3; while (lo < hi) { const m = (lo + hi) >> 1; if (knownT[m] < from) lo = m + 1; else hi = m; } let end = lo; while (end < knownT.length && knownT[end] <= t) end++; return zonesAt(MTFL.slice(lo, end), t); };
if (MTFL) log('MTF levels', MTFL.length, MTFL.filter((l) => l.tf === 15).length + '×15m', MTFL.filter((l) => l.tf === 60).length + '×1h', MTFL.filter((l) => l.tf === 240).length + '×4h');
if (LV) log('key levels built:', LV.swings.length, 'swing levels');
const idx = new Map(bars.map((b, i) => [b.t, i]));
const typical = (b) => (b.o + b.h + b.l + b.c) / 4;

// snapshots with all candidate features
const rows = [];
for (const w of windows) {
  const iK = idx.get(w.open - MIN); if (iK === undefined) continue;
  const K = typical(bars[iK]);
  for (let e = 0; e <= 14; e++) {
    const i = idx.get(w.open + (e - 1) * MIN); if (i === undefined || !ctx[i] || !ex[i]) continue;
    const c = ctx[i], x = ex[i], tau = 15 - e, S = bars[i].c, s = Math.sqrt(tau / 15);
    const base = windowFeatures(c, S, K, tau, harSigma(har, x, seas, c.t));
    const ic = ict ? ict[i] : null; if (ict && !ic) continue;
    const icf = {}; if (ic) for (const g of ICT_GROUPS) { icf['m1_' + g] = ic.m1[g] * s; icf['m5_' + g] = ic.m5[g] * s; }
    if (ic) { const sc = (o) => ICT_GROUPS.filter((g) => g !== 'trend').reduce((a, g) => a + o[g], 0); icf.ictScore = (sc(ic.m1) + sc(ic.m5)) * s; }
    const v = Math.sqrt(Math.max(tau - 2 / 3, 1e-3));
    const sigSeas = c.sigma * Math.sqrt(seasonalFactor(seas, c.t, tau));
    const sigHar = harSigma(har, x, seas, c.t);
    rows.push({ w, e, y: w.yes, f: {
      ...base,
      zSeas: Math.log(S / K) / (sigSeas * v), zHar: Math.log(S / K) / (sigHar * v),
      intensity: x.intensity, kyle5s: x.kyle5 * s, vpin: x.vpin, ethRel1s: x.ethRel1 * s, ethRel5s: x.ethRel5 * s, ethFlow5s: x.ethFlow5 * s,
      trend240s: x.trend240 * s, trend1440s: x.trend1440 * s, todSin: x.todSin, todCos: x.todCos, ...icf,
      // OU solution: expected log move until close = −gap·(1 − e^(−θτ)), in σ units of the settlement variance
      ouDrift: Math.max(-6, Math.min(6, (-x.ouGap * (1 - Math.exp(-x.ouTheta * tau))) / (c.sigma * v))),
      // Kalman slope projected over the time left
      ...(LV ? (() => { const f = levelFeatures(levelsAt(LV, c.t, i), S, K, c.sigma, tau); return { srBetween: f.srBetween, srRoom: f.srRoom * s, srAt: f.srAt * s }; })() : {}),
      ...(process.env.ROUND === '6' ? (() => { const f = recentFeatures(bars, i, S, K, c.sigma, tau); return { rsBetween: f.rsBetween, rsRoom: f.rsRoom * s, rsAt: f.rsAt * s, rangePos60: f.rangePos60 * s, rangePos30: f.rangePos30 * s, targetPos60: f.targetPos60 }; })() : {}),
      ...(process.env.ROUND === '7' ? (() => { const lp = Math.log(S), sg = c.sigma, cap = (x) => Math.max(-8, Math.min(8, x));
        return { ema9_21_1m: cap((EMA[9][i] - EMA[21][i]) / (sg * Math.sqrt(9))) * s, px_ema21_1m: cap((lp - EMA[21][i]) / (sg * Math.sqrt(21))) * s, ema21_50_1m: cap((EMA[21][i] - EMA[50][i]) / (sg * Math.sqrt(21))) * s,
          ema9_21_5m: cap((EMA[45][i] - EMA[105][i]) / (sg * Math.sqrt(45))) * s, px_ema21_5m: cap((lp - EMA[105][i]) / (sg * Math.sqrt(105))) * s, ema21_50_5m: cap((EMA[105][i] - EMA[250][i]) / (sg * Math.sqrt(105))) * s }; })() : {}),
      ...(MTFL ? (() => { const f = zoneFeatures(zonesNear(c.t), S, K, c.sigma, tau); return { zBetween: f.zBetween, zNet: f.zNet * s, zAt: f.zAt * s }; })() : {}),
      kalDrift: Math.max(-6, Math.min(6, (x.kalSlope * c.sigma * tau) / (c.sigma * v))),
    } });
  }
}
log('snapshots', rows.length);

const SETS = {
  'current model': WINDOW_FEATURES,
  '+ seasonal vol (z)': [...WINDOW_FEATURES, 'zSeas'],
  '+ HAR-RV vol (z)': [...WINDOW_FEATURES, 'zHar'],
  '+ trade intensity': [...WINDOW_FEATURES, 'intensity'],
  "+ Kyle's lambda impact": [...WINDOW_FEATURES, 'kyle5s'],
  '+ VPIN toxicity': [...WINDOW_FEATURES, 'vpin'],
  '+ ETH lead-lag': [...WINDOW_FEATURES, 'ethRel1s', 'ethRel5s', 'ethFlow5s'],
  '+ trend regime 4h/24h': [...WINDOW_FEATURES, 'trend240s', 'trend1440s'],
  '+ time of day': [...WINDOW_FEATURES, 'todSin', 'todCos'],
};
SETS['all candidates (logistic)'] = [...new Set(Object.values(SETS).flat())];
const REPL = WINDOW_FEATURES.map((f) => (f === 'z' ? 'zHar' : f));
if (process.env.ROUND === '8') {
  for (const k of Object.keys(SETS)) if (k !== 'current model') delete SETS[k];
  SETS['+ MTF zones between price & target'] = [...WINDOW_FEATURES, 'zBetween'];
  SETS['+ MTF support vs resistance nearby'] = [...WINDOW_FEATURES, 'zNet'];
  SETS['+ MTF pressing into a zone'] = [...WINDOW_FEATURES, 'zAt'];
  SETS['+ all MTF zone inputs'] = [...WINDOW_FEATURES, 'zBetween', 'zNet', 'zAt'];
}
if (process.env.ROUND === '7') {
  for (const k of Object.keys(SETS)) if (k !== 'current model') delete SETS[k];
  SETS['+ EMA 9/21 cross (1m)'] = [...WINDOW_FEATURES, 'ema9_21_1m'];
  SETS['+ EMA 9/21 cross (5m)'] = [...WINDOW_FEATURES, 'ema9_21_5m'];
  SETS['+ price vs EMA 21 (1m)'] = [...WINDOW_FEATURES, 'px_ema21_1m'];
  SETS['+ price vs EMA 21 (5m)'] = [...WINDOW_FEATURES, 'px_ema21_5m'];
  SETS['+ EMA 21/50 (1m)'] = [...WINDOW_FEATURES, 'ema21_50_1m'];
  SETS['+ EMA 21/50 (5m)'] = [...WINDOW_FEATURES, 'ema21_50_5m'];
  SETS['+ all EMA inputs'] = [...WINDOW_FEATURES, 'ema9_21_1m', 'ema9_21_5m', 'px_ema21_1m', 'px_ema21_5m', 'ema21_50_1m', 'ema21_50_5m'];
}
if (process.env.ROUND === '6') {
  for (const k of Object.keys(SETS)) if (k !== 'current model') delete SETS[k];
  SETS['+ recent levels between price & target'] = [...WINDOW_FEATURES, 'rsBetween'];
  SETS['+ room to recent res/support'] = [...WINDOW_FEATURES, 'rsRoom'];
  SETS['+ at a recent level'] = [...WINDOW_FEATURES, 'rsAt'];
  SETS['+ position in 30m/60m range'] = [...WINDOW_FEATURES, 'rangePos30', 'rangePos60'];
  SETS['+ target position in 60m range'] = [...WINDOW_FEATURES, 'targetPos60'];
  SETS['+ all recent S/R'] = [...WINDOW_FEATURES, 'rsBetween', 'rsRoom', 'rsAt', 'rangePos30', 'rangePos60', 'targetPos60'];
}
if (process.env.ROUND === '5') {
  for (const k of Object.keys(SETS)) if (k !== 'current model') delete SETS[k];
  SETS['+ levels between price & target'] = [...WINDOW_FEATURES, 'srBetween'];
  SETS['+ room to resistance/support'] = [...WINDOW_FEATURES, 'srRoom'];
  SETS['+ sitting at a level'] = [...WINDOW_FEATURES, 'srAt'];
  SETS['+ all key levels'] = [...WINDOW_FEATURES, 'srBetween', 'srRoom', 'srAt'];
}
if (process.env.ROUND === '4') {
  for (const k of Object.keys(SETS)) if (k !== 'current model') delete SETS[k];
  SETS['+ OU mean reversion (diff eq)'] = [...WINDOW_FEATURES, 'ouDrift'];
  SETS['+ Kalman trend (lin. algebra)'] = [...WINDOW_FEATURES, 'kalDrift'];
  SETS['+ both'] = [...WINDOW_FEATURES, 'ouDrift', 'kalDrift'];
}
if (process.env.ROUND === '3') {
  for (const k of Object.keys(SETS)) if (k !== 'current model') delete SETS[k];
  const names = { sweep: 'liquidity sweeps', fvg: 'FVG / iFVG', ob: 'order blocks', ote: 'fib OTE zone', smt: 'SMT vs ETH', struct: 'BOS / CHoCH', crt: 'CRT', trend: 'market structure trend' };
  for (const g of ICT_GROUPS) SETS['+ ' + names[g]] = [...WINDOW_FEATURES, 'm1_' + g, 'm5_' + g];
  SETS['+ ICT confluence score'] = [...WINDOW_FEATURES, 'ictScore'];
  SETS['+ all ICT confluences'] = [...WINDOW_FEATURES, ...ICT_GROUPS.flatMap((g) => ['m1_' + g, 'm5_' + g])];
}
if (process.env.ROUND === '2') {
  for (const k of Object.keys(SETS)) if (k !== 'current model') delete SETS[k];
  SETS['+ HAR-RV vol (z)'] = [...WINDOW_FEATURES, 'zHar'];
  SETS['HAR replaces z'] = REPL;
  SETS['+ HAR + seasonal'] = [...WINDOW_FEATURES, 'zHar', 'zSeas'];
  SETS['HAR replaces z + seasonal'] = [...REPL, 'zSeas'];
}

const t0 = windows[0].open, weekOf = (t) => Math.floor((t - t0) / WEEK), lastWeek = weekOf(windows[windows.length - 1].open);
function walk(features, kind = 'logit') {
  const preds = new Map();      // row index -> p
  const weekBrier = [];
  for (let wk = 2; wk <= lastWeek; wk++) {
    const tr = [], te = [];
    rows.forEach((r, k) => { const wo = weekOf(r.w.open); if (wo < wk && r.w.close < t0 + wk * WEEK - 15 * MIN) tr.push(k); else if (wo === wk) te.push(k); });
    if (tr.length < 5000 || !te.length) continue;
    const X = tr.map((k) => vec(rows[k].f, features)), y = tr.map((k) => rows[k].y);
    let pred;
    if (kind === 'gbm') { const m = fitGBM(X, y, { trees: 250, depth: 3, lr: 0.05 }); pred = (x) => predictGBM(m, x); }
    else { const m = M.fitLogistic(X, y, { l2: 2 }); pred = (x) => M.predictLogistic(m, x); }
    let sse = 0;
    for (const k of te) { const p = pred(vec(rows[k].f, features)); preds.set(k, p); sse += (p - rows[k].y) ** 2; }
    weekBrier.push({ wk, brier: sse / te.length });
  }
  return { preds, weekBrier };
}
function compare(base, cand) {
  // per-window mean Brier difference (cluster by window: snapshots in one window are correlated)
  const byW = new Map();
  for (const [k, p] of cand.preds) {
    const r = rows[k], b = base.preds.get(k); if (b === undefined) continue;
    const d = (p - r.y) ** 2 - (b - r.y) ** 2;
    const a = byW.get(r.w.ticker) || [0, 0]; a[0] += d; a[1]++; byW.set(r.w.ticker, a);
  }
  const ds = [...byW.values()].map(([s, n]) => s / n);
  const mean = M.mean(ds), se = M.std(ds) / Math.sqrt(ds.length);
  const weeksBetter = cand.weekBrier.filter((w, i) => w.brier < base.weekBrier[i].brier).length;
  const all = [...cand.preds].map(([k, p]) => [p, rows[k].y]);
  return { acc: M.mean(all.map(([p, y]) => +((p >= 0.5) === (y === 1)))), brier: M.brier(all.map((x) => x[0]), all.map((x) => x[1])), diff: mean, t: mean / se, weeksBetter, weeks: cand.weekBrier.length };
}

log('walk-forward runs');
const base = walk(SETS['current model']);
const results = [];
for (const [name, feats] of Object.entries(SETS)) {
  const r = name === 'current model' ? base : walk(feats);
  results.push({ name, ...compare(base, r) });
  log(name.padEnd(28), 'acc', (results.at(-1).acc * 100).toFixed(2) + '%', 'brier', results.at(-1).brier.toFixed(5), 'Δ', results.at(-1).diff.toExponential(2), 't', results.at(-1).t.toFixed(2), 'weeks better', results.at(-1).weeksBetter + '/' + results.at(-1).weeks);
}
if (!process.env.ROUND) for (const [name, feats] of [['GBM (current features)', SETS['current model']], ['GBM (all candidates)', SETS['all candidates (logistic)']]]) {
  const r = walk(feats, 'gbm');
  results.push({ name, ...compare(base, r) });
  log(name.padEnd(28), 'acc', (results.at(-1).acc * 100).toFixed(2) + '%', 'brier', results.at(-1).brier.toFixed(5), 'Δ', results.at(-1).diff.toExponential(2), 't', results.at(-1).t.toFixed(2), 'weeks better', results.at(-1).weeksBetter + '/' + results.at(-1).weeks);
}
// Does it improve the blended lean (model + Kalshi price) that the site shows?
if (process.env.ROUND === '2') {
  const { marketMinutes } = await import('./kalshi-data.mjs');
  const mids = new Map();
  for (const r of rows) {
    if (!mids.has(r.w.ticker)) { const f = new URL('./cache/kalshi-candles/' + r.w.ticker + '.json', import.meta.url); mids.set(r.w.ticker, (await import('node:fs')).existsSync(f) ? await marketMinutes(r.w) : null); }
  }
  const mkt = (r) => { const c = mids.get(r.w.ticker); const k = c && c.find((x) => x.t === r.w.open + r.e * MIN); return k && k.bid != null && k.ask != null && k.ask >= k.bid && k.ask > 0 && k.ask - k.bid <= 0.1 ? (k.bid + k.ask) / 2 : null; };
  const runs = { base, har: walk(SETS['+ HAR-RV vol (z)']), harRepl: walk(SETS['HAR replaces z']) };
  for (const [name, run] of Object.entries(runs)) {
    const byW = new Map(); const ps = [], ys = [];
    for (const [k, p] of run.preds) { const r = rows[k], m = mkt(r); if (m == null) continue; const b = (p + m) / 2; ps.push(b); ys.push(r.y);
      const bb = (base.preds.get(k) + m) / 2; const a = byW.get(r.w.ticker) || [0, 0]; a[0] += (b - r.y) ** 2 - (bb - r.y) ** 2; a[1]++; byW.set(r.w.ticker, a); }
    const ds = [...byW.values()].map(([s2, n2]) => s2 / n2);
    log(('blend ' + name).padEnd(28), 'n', ps.length, 'brier', M.brier(ps, ys).toFixed(5), 'Δ vs current blend', M.mean(ds).toExponential(2), 't', (M.mean(ds) / (M.std(ds) / Math.sqrt(ds.length))).toFixed(2));
  }
}
import('node:fs').then((fs) => fs.writeFileSync(new URL('./cache/experiment-results.json', import.meta.url), JSON.stringify(results, null, 1)));

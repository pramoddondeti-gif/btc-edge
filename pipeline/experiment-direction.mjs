// Same discipline for the 5m / 15m / 1h direction models: monthly walk-forward over the last 12 months,
// each candidate vs the current model, paired test on per-day log-loss differences, months improved.
import { klines } from './data.mjs';
import * as M from '../js/core/math.js';
import { fitGBM, predictGBM } from '../js/core/gbm.js';
import { contextSeries, dirFeatures, vec, DIR_FEATURES } from '../js/core/kalshi-model.js';
import { extraSeries, fitSeasonality, fitHAR, harSigma } from '../js/core/quant-features.js';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const MIN = 60e3, DAY = 86400e3;
const startYM = (() => { const d = new Date(Date.now() - 730 * DAY); return [d.getUTCFullYear(), d.getUTCMonth() + 1]; })();
const bars = await klines('BTCUSDT', '1m', startYM), eth = await klines('ETHUSDT', '1m', startYM);
const ctx = contextSeries(bars);
const testStart = Date.now() - 365 * DAY;
const seas = fitSeasonality(bars, testStart), har = fitHAR(bars, testStart, seas);   // fitted before the test year only
const ex = extraSeries(bars, eth, ctx);
const rows = [];
for (let i = 1500; i < bars.length - 60; i += 7) {
  if (!ctx[i] || !ex[i]) continue;
  const c = ctx[i], x = ex[i];
  rows.push({ i, t: c.t, f: { ...dirFeatures(c), intensity: x.intensity, kyle5: x.kyle5, vpin: x.vpin, ethRel1: x.ethRel1, ethRel5: x.ethRel5, ethFlow5: x.ethFlow5,
    trend240: x.trend240, trend1440: x.trend1440, harRatio: Math.log(harSigma(har, x, seas, c.t) / c.sigma) } });
}
log('rows', rows.length);
const SETS = {
  current: DIR_FEATURES,
  '+ intensity': [...DIR_FEATURES, 'intensity'], "+ Kyle's lambda": [...DIR_FEATURES, 'kyle5'], '+ VPIN': [...DIR_FEATURES, 'vpin'],
  '+ ETH lead-lag': [...DIR_FEATURES, 'ethRel1', 'ethRel5', 'ethFlow5'], '+ trend regime': [...DIR_FEATURES, 'trend240', 'trend1440'],
  '+ HAR vol ratio': [...DIR_FEATURES, 'harRatio'],
};
SETS['all (logistic)'] = [...new Set(Object.values(SETS).flat())];
const ll = (p, y) => -(y ? Math.log(Math.max(p, 1e-9)) : Math.log(Math.max(1 - p, 1e-9)));
for (const h of [5, 15, 60]) {
  const y = (r) => (bars[r.i + h].c > bars[r.i].c ? 1 : 0);
  const run = (feats, kind) => {
    const preds = new Map(), months = [];
    for (let m0 = testStart; m0 < Date.now(); m0 += 30 * DAY) {
      const tr = rows.filter((r, k) => r.t + h * MIN < m0 && k % 2 === 0), te = rows.filter((r) => r.t >= m0 && r.t < m0 + 30 * DAY && r.i + h < bars.length);
      if (!te.length) continue;
      const X = tr.map((r) => vec(r.f, feats)), Y = tr.map(y);
      let pf;
      if (kind === 'gbm') { const m = fitGBM(X, Y, { trees: 150, depth: 3, lr: 0.05, subsample: 0.3 }); pf = (x) => predictGBM(m, x); }
      else { const m = M.fitLogistic(X, Y, { l2: 5, iters: 15 }); pf = (x) => M.predictLogistic(m, x); }
      let s = 0; for (const r of te) { const p = pf(vec(r.f, feats)); preds.set(r.i, p); s += ll(p, y(r)); }
      months.push(s / te.length);
    }
    return { preds, months };
  };
  const base = run(SETS.current);
  const cands = Object.entries(SETS).map(([n, f]) => [n, f, 'logit']);
  if (h === 15) cands.push(['GBM (all)', SETS['all (logistic)'], 'gbm']);
  for (const [name, feats, kind] of cands) {
    const r = name === 'current' ? base : run(feats, kind);
    const byDay = new Map(), ps = [], ys = [];
    for (const [i, p] of r.preds) { const yy = bars[i + h].c > bars[i].c ? 1 : 0; ps.push(p); ys.push(yy);
      const d = ll(p, yy) - ll(base.preds.get(i), yy), day = Math.floor(bars[i].t / DAY); const a = byDay.get(day) || [0, 0]; a[0] += d; a[1]++; byDay.set(day, a); }
    const ds = [...byDay.values()].map(([s, n]) => s / n), t = M.mean(ds) / (M.std(ds) / Math.sqrt(ds.length));
    log(`${h}m ${name.padEnd(18)} AUC ${M.auc(ps, ys).toFixed(4)} acc ${M.mean(ps.map((p, k) => +((p >= 0.5) === (ys[k] === 1)))).toFixed(4)} Δlogloss t ${Number.isFinite(t) ? t.toFixed(2) : '—'} months better ${r.months.filter((m, k) => m < base.months[k]).length}/${r.months.length}`);
  }
}

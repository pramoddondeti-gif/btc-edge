// Gradient-boosted decision trees for binary outcomes (the method behind XGBoost / LightGBM).
// Each tree fits the gradient of the log-loss with a second-order (Newton) step; features are
// bucketed into quantile histograms for speed. Training runs in Node; prediction also in the browser.
import { sigmoid } from './math.js';

export function fitGBM(X, y, { trees = 200, depth = 3, lr = 0.05, lambda = 1, minHess = 20, bins = 32, subsample = 0.6, seed = 1 } = {}) {
  const n = X.length, p = X[0].length;
  // quantile bin edges per feature
  const edges = [];
  for (let j = 0; j < p; j++) {
    const col = Float64Array.from(X, (r) => r[j]).sort();
    const e = [];
    for (let b = 1; b < bins; b++) { const v = col[Math.floor((b / bins) * (n - 1))]; if (!e.length || v > e[e.length - 1]) e.push(v); }
    edges.push(e);
  }
  const B = X.map((r) => r.map((v, j) => { const e = edges[j]; let lo = 0, hi = e.length; while (lo < hi) { const m = (lo + hi) >> 1; if (v > e[m]) lo = m + 1; else hi = m; } return lo; }));
  const prior = y.reduce((s, v) => s + v, 0) / n;
  const base = Math.log(prior / (1 - prior));
  const F = new Float64Array(n).fill(base);
  const g = new Float64Array(n), h = new Float64Array(n);
  let rnd = seed; const rand = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out = [];
  for (let t = 0; t < trees; t++) {
    for (let i = 0; i < n; i++) { const q = sigmoid(F[i]); g[i] = q - y[i]; h[i] = Math.max(q * (1 - q), 1e-6); }
    const rows = []; for (let i = 0; i < n; i++) if (rand() < subsample) rows.push(i);
    const tree = grow(rows, 0);
    out.push(tree);
    for (let i = 0; i < n; i++) F[i] += predictTreeBins(tree, B[i]);
  }
  function grow(rows, d) {
    let G = 0, H = 0; for (const i of rows) { G += g[i]; H += h[i]; }
    const leaf = { v: (-G / (H + lambda)) * lr };
    if (d >= depth || H < 2 * minHess) return leaf;
    let best = null;
    const parent = (G * G) / (H + lambda);
    for (let j = 0; j < p; j++) {
      const nb = edges[j].length + 1, hg = new Float64Array(nb), hh = new Float64Array(nb);
      for (const i of rows) { hg[B[i][j]] += g[i]; hh[B[i][j]] += h[i]; }
      let gl = 0, hl = 0;
      for (let b = 0; b < nb - 1; b++) {
        gl += hg[b]; hl += hh[b];
        const gr = G - gl, hr = H - hl;
        if (hl < minHess || hr < minHess) continue;
        const gain = (gl * gl) / (hl + lambda) + (gr * gr) / (hr + lambda) - parent;
        if (!best || gain > best.gain) best = { gain, j, b };
      }
    }
    if (!best || best.gain <= 1e-6) return leaf;
    const L = [], R = [];
    for (const i of rows) (B[i][best.j] <= best.b ? L : R).push(i);
    return { f: best.j, bin: best.b, thr: edges[best.j][best.b], l: grow(L, d + 1), r: grow(R, d + 1) };
  }
  return { base, trees: out.map(strip) };
}
const strip = (t) => (t.f === undefined ? { v: +t.v.toPrecision(5) } : { f: t.f, thr: t.thr, l: strip(t.l), r: strip(t.r) });
function predictTreeBins(t, b) { while (t.f !== undefined) t = b[t.f] <= t.bin ? t.l : t.r; return t.v; }

// prediction on raw feature values (thresholds are the bin edges, so x <= thr matches bin <= b)
export function predictGBM(m, x) {
  let F = m.base;
  for (let t of m.trees) { while (t.f !== undefined) t = x[t.f] <= t.thr ? t.l : t.r; F += t.v; }
  return sigmoid(F);
}

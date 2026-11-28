// Shared math library. Runs in the browser and in Node (ES module, no dependencies).
// Statistics, linear algebra, logistic regression, Gaussian HMM, PCA, OU process.

// ---------- basic statistics ----------
export const sum = (a) => a.reduce((s, x) => s + x, 0);
export const mean = (a) => (a.length ? sum(a) / a.length : NaN);
export function variance(a, ddof = 1) {
  const m = mean(a);
  let s = 0;
  for (const x of a) s += (x - m) * (x - m);
  return s / Math.max(1, a.length - ddof);
}
export const std = (a, ddof = 1) => Math.sqrt(variance(a, ddof));
export function quantile(a, q) {
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
export function zscore(x, m, s) { return s > 0 ? (x - m) / s : 0; }
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// ---------- normal distribution ----------
// erf via W. J. Cody-style rational approximation (abs error < 1.2e-7)
export function erf(x) {
  const t = 1 / (1 + 0.5 * Math.abs(x));
  const y = 1 - t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? y : -y;
}
export const normCdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
export const normPdf = (x) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
// Inverse normal CDF (Acklam's algorithm)
export function normInv(p) {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  let q, r;
  if (p < pl) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// ---------- hypothesis testing ----------
// Wilson score interval for a binomial proportion
export function wilson(k, n, z = 1.96) {
  if (n === 0) return [0, 1];
  const p = k / n, z2 = z * z;
  const den = 1 + z2 / n;
  const c = (p + z2 / (2 * n)) / den;
  const h = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / den;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
// Two-sided test that a win rate k/n differs from baseline p0 (normal approx)
export function binomTest(k, n, p0) {
  if (n === 0 || p0 <= 0 || p0 >= 1) return 1;
  const z = (k / n - p0) / Math.sqrt(p0 * (1 - p0) / n);
  return 2 * (1 - normCdf(Math.abs(z)));
}
// Welch t-test approx p-value (normal approximation, fine for large n)
export function meanDiffP(a, b) {
  if (a.length < 2 || b.length < 2) return 1;
  const se = Math.sqrt(variance(a) / a.length + variance(b) / b.length);
  if (!(se > 0)) return 1;
  return 2 * (1 - normCdf(Math.abs((mean(a) - mean(b)) / se)));
}
// Benjamini–Hochberg: adjust many p-values so we don't fool ourselves with multiple testing
export function bhAdjust(ps) {
  const n = ps.length;
  const idx = ps.map((p, i) => [p, i]).sort((x, y) => x[0] - y[0]);
  const out = new Array(n);
  let prev = 1;
  for (let r = n - 1; r >= 0; r--) {
    const [p, i] = idx[r];
    prev = Math.min(prev, (p * n) / (r + 1));
    out[i] = prev;
  }
  return out;
}

// ---------- linear algebra ----------
export const zeros = (r, c) => Array.from({ length: r }, () => new Array(c).fill(0));
export const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
// Solve A x = b for symmetric positive-definite A (Cholesky)
export function choleskySolve(A, b) {
  const n = A.length, L = zeros(n, n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      if (i === j) L[i][i] = Math.sqrt(Math.max(s, 1e-12));
      else L[i][j] = s / L[j][j];
    }
  }
  const y = new Array(n).fill(0);
  for (let i = 0; i < n; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[i][k] * y[k]; y[i] = s / L[i][i]; }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < n; k++) s -= L[k][i] * x[k]; x[i] = s / L[i][i]; }
  return x;
}
// Symmetric eigen-decomposition (Jacobi rotations). Returns {values, vectors(columns)} sorted desc.
export function eigSym(Ain, maxIter = 200) {
  const n = Ain.length;
  const A = Ain.map((r) => [...r]);
  const V = zeros(n, n); for (let i = 0; i < n; i++) V[i][i] = 1;
  for (let it = 0; it < maxIter; it++) {
    let off = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += A[i][j] * A[i][j];
    if (off < 1e-14) break;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      if (Math.abs(A[p][q]) < 1e-15) continue;
      const th = (A[q][q] - A[p][p]) / (2 * A[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) {
        const akp = A[k][p], akq = A[k][q];
        A[k][p] = c * akp - s * akq; A[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < n; k++) {
        const apk = A[p][k], aqk = A[q][k];
        A[p][k] = c * apk - s * aqk; A[q][k] = s * apk + c * aqk;
      }
      for (let k = 0; k < n; k++) {
        const vkp = V[k][p], vkq = V[k][q];
        V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq;
      }
    }
  }
  const order = [...Array(n).keys()].sort((i, j) => A[j][j] - A[i][i]);
  return { values: order.map((i) => A[i][i]), vectors: order.map((i) => V.map((r) => r[i])) };
}
// PCA on rows X (n x p), standardized. Returns loadings, explained variance and scores.
export function pca(X, k = 3) {
  const p = X[0].length, n = X.length;
  const mu = [], sd = [];
  for (let j = 0; j < p; j++) { const col = X.map((r) => r[j]); mu.push(mean(col)); sd.push(std(col) || 1); }
  const Z = X.map((r) => r.map((x, j) => (x - mu[j]) / sd[j]));
  const C = zeros(p, p);
  for (const r of Z) for (let i = 0; i < p; i++) for (let j = 0; j < p; j++) C[i][j] += (r[i] * r[j]) / (n - 1);
  const { values, vectors } = eigSym(C);
  const total = sum(values);
  const comps = vectors.slice(0, k);
  return {
    mu, sd, components: comps,
    explained: values.slice(0, k).map((v) => v / total),
    scores: Z.map((r) => comps.map((c) => dot(c, r))),
  };
}

// ---------- logistic regression (Newton / IRLS with ridge penalty) ----------
export function fitLogistic(X, y, { l2 = 1.0, iters = 30, weights = null } = {}) {
  const n = X.length, p = X[0].length;
  // standardize features so the ridge penalty is fair across features
  const mu = [], sd = [];
  for (let j = 0; j < p; j++) { const col = X.map((r) => r[j]); mu.push(mean(col)); sd.push(std(col) || 1); }
  const Z = X.map((r) => [1, ...r.map((x, j) => (x - mu[j]) / sd[j])]);
  const d = p + 1;
  let w = new Array(d).fill(0);
  for (let it = 0; it < iters; it++) {
    const H = zeros(d, d), g = new Array(d).fill(0);
    for (let i = 0; i < n; i++) {
      const zi = Z[i], pi = sigmoid(dot(w, zi)), wi = weights ? weights[i] : 1;
      const r = (pi - y[i]) * wi, s = pi * (1 - pi) * wi;
      for (let a = 0; a < d; a++) { g[a] += r * zi[a]; for (let b = 0; b <= a; b++) H[a][b] += s * zi[a] * zi[b]; }
    }
    for (let a = 0; a < d; a++) { for (let b = 0; b < a; b++) H[b][a] = H[a][b]; if (a > 0) { H[a][a] += l2; g[a] += l2 * w[a]; } }
    const step = choleskySolve(H, g);
    let maxStep = 0;
    w = w.map((wi, i) => { maxStep = Math.max(maxStep, Math.abs(step[i])); return wi - step[i]; });
    if (maxStep < 1e-7) break;
  }
  return { w, mu, sd };
}
export const sigmoid = (z) => 1 / (1 + Math.exp(-clamp(z, -40, 40)));
export function predictLogistic(model, x) {
  const z = [1, ...x.map((v, j) => (v - model.mu[j]) / model.sd[j])];
  return sigmoid(dot(model.w, z));
}

// ---------- forecast evaluation ----------
export function auc(probs, y) {
  const pairs = probs.map((p, i) => [p, y[i]]).sort((a, b) => a[0] - b[0]);
  let rankSum = 0, nPos = 0, i = 0;
  while (i < pairs.length) {
    let j = i; while (j < pairs.length && pairs[j][0] === pairs[i][0]) j++;
    const avgRank = (i + j + 1) / 2;
    for (let k = i; k < j; k++) if (pairs[k][1] === 1) { rankSum += avgRank; nPos++; }
    i = j;
  }
  const nNeg = pairs.length - nPos;
  if (!nPos || !nNeg) return 0.5;
  return (rankSum - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}
export const brier = (p, y) => mean(p.map((pi, i) => (pi - y[i]) ** 2));
export function calibrationBins(p, y, bins = 10) {
  const out = Array.from({ length: bins }, () => ({ n: 0, sumP: 0, sumY: 0 }));
  p.forEach((pi, i) => { const b = Math.min(bins - 1, Math.floor(pi * bins)); out[b].n++; out[b].sumP += pi; out[b].sumY += y[i]; });
  return out.filter((b) => b.n > 0).map((b) => ({ n: b.n, predicted: b.sumP / b.n, actual: b.sumY / b.n }));
}

// ---------- Gaussian Hidden Markov Model (diagonal covariance, Baum–Welch) ----------
function logGauss(x, mu, v) {
  let s = 0;
  for (let j = 0; j < x.length; j++) s += -0.5 * (Math.log(2 * Math.PI * v[j]) + ((x[j] - mu[j]) ** 2) / v[j]);
  return s;
}
export function fitHMM(X, K = 3, { iters = 100, seed = 7 } = {}) {
  const n = X.length, p = X[0].length;
  // init: sort by first feature (volatility) into K quantile buckets
  const order = [...Array(n).keys()].sort((a, b) => X[a][0] - X[b][0]);
  let mu = [], vr = [];
  for (let k = 0; k < K; k++) {
    const idx = order.slice(Math.floor((k * n) / K), Math.floor(((k + 1) * n) / K));
    mu.push([...Array(p).keys()].map((j) => mean(idx.map((i) => X[i][j]))));
    vr.push([...Array(p).keys()].map((j) => Math.max(variance(idx.map((i) => X[i][j])), 1e-6)));
  }
  let A = zeros(K, K).map((r, i) => r.map((_, j) => (i === j ? 0.95 : 0.05 / (K - 1))));
  let pi = new Array(K).fill(1 / K);
  let prevLL = -Infinity, gamma = null, ll = 0;
  for (let it = 0; it < iters; it++) {
    const B = X.map((x) => mu.map((m, k) => logGauss(x, m, vr[k])));
    // forward with scaling (log-space emissions normalized per step)
    const alpha = zeros(n, K), c = new Array(n).fill(0);
    ll = 0;
    for (let t = 0; t < n; t++) {
      const mx = Math.max(...B[t]);
      const e = B[t].map((b) => Math.exp(b - mx));
      for (let j = 0; j < K; j++) {
        let s = 0;
        if (t === 0) s = pi[j]; else for (let i = 0; i < K; i++) s += alpha[t - 1][i] * A[i][j];
        alpha[t][j] = s * e[j];
      }
      c[t] = sum(alpha[t]) || 1e-300;
      for (let j = 0; j < K; j++) alpha[t][j] /= c[t];
      ll += Math.log(c[t]) + mx;
    }
    const beta = zeros(n, K);
    for (let j = 0; j < K; j++) beta[n - 1][j] = 1;
    const E = B.map((b) => { const mx = Math.max(...b); return b.map((v) => Math.exp(v - mx)); });
    for (let t = n - 2; t >= 0; t--) for (let i = 0; i < K; i++) {
      let s = 0; for (let j = 0; j < K; j++) s += A[i][j] * E[t + 1][j] * beta[t + 1][j];
      beta[t][i] = s / c[t + 1];
    }
    gamma = alpha.map((a, t) => { const g = a.map((v, k) => v * beta[t][k]); const s = sum(g) || 1; return g.map((v) => v / s); });
    const xi = zeros(K, K);
    for (let t = 0; t < n - 1; t++) {
      let tot = 0; const m = zeros(K, K);
      for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) { m[i][j] = alpha[t][i] * A[i][j] * E[t + 1][j] * beta[t + 1][j]; tot += m[i][j]; }
      for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) xi[i][j] += m[i][j] / (tot || 1);
    }
    A = xi.map((r) => { const s = sum(r) || 1; return r.map((v) => v / s); });
    pi = gamma[0];
    for (let k = 0; k < K; k++) {
      const gk = gamma.map((g) => g[k]), sg = sum(gk) || 1e-12;
      mu[k] = [...Array(p).keys()].map((j) => sum(X.map((x, t) => gk[t] * x[j])) / sg);
      vr[k] = [...Array(p).keys()].map((j) => Math.max(sum(X.map((x, t) => gk[t] * (x[j] - mu[k][j]) ** 2)) / sg, 1e-6));
    }
    if (Math.abs(ll - prevLL) < 1e-6 * Math.abs(ll)) break;
    prevLL = ll;
  }
  return { K, mu, vr, A, pi, gamma, logLik: ll };
}
// Filtered state probabilities (forward pass only, no look-ahead) — safe for backtests and live use.
export function hmmFilter(model, X) {
  const { K, mu, vr, A, pi } = model;
  const out = [];
  let prev = null;
  for (const x of X) {
    const lb = mu.map((m, k) => logGauss(x, m, vr[k]));
    const mx = Math.max(...lb);
    const a = [...Array(K).keys()].map((j) => {
      let s = 0; if (!prev) s = pi[j]; else for (let i = 0; i < K; i++) s += prev[i] * A[i][j];
      return s * Math.exp(lb[j] - mx);
    });
    const s = sum(a) || 1;
    prev = a.map((v) => v / s);
    out.push(prev);
  }
  return out;
}
// Probability of being in each state h steps ahead (matrix power of transition matrix)
export function hmmForecast(model, probs, h) {
  let v = [...probs];
  for (let s = 0; s < h; s++) v = v.map((_, j) => sum(v.map((vi, i) => vi * model.A[i][j])));
  return v;
}

// ---------- calculus on price series ----------
export function ema(a, n) {
  const k = 2 / (n + 1), out = new Array(a.length);
  let e = a[0];
  for (let i = 0; i < a.length; i++) { e = i === 0 ? a[0] : a[i] * k + e * (1 - k); out[i] = e; }
  return out;
}
// first and second discrete derivatives (velocity / acceleration) of a smoothed series
export function derivatives(a, smooth = 8) {
  const s = ema(a, smooth);
  const v = s.map((x, i) => (i === 0 ? 0 : x - s[i - 1]));
  const acc = v.map((x, i) => (i === 0 ? 0 : x - v[i - 1]));
  return { smooth: s, velocity: v, acceleration: acc };
}

// ---------- Ornstein–Uhlenbeck (mean-reversion stochastic differential equation) ----------
// dX = θ(μ − X)dt + σ dW. Estimated from AR(1) regression X_{t+1} = a + b X_t + ε.
export function fitOU(x) {
  const n = x.length - 1;
  if (n < 10) return null;
  const X = x.slice(0, -1), Y = x.slice(1);
  const mx = mean(X), my = mean(Y);
  let sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sxy += (X[i] - mx) * (Y[i] - my); sxx += (X[i] - mx) ** 2; }
  const b = sxx > 0 ? sxy / sxx : 0, a = my - b * mx;
  const resid = Y.map((y, i) => y - (a + b * X[i]));
  if (b <= 0 || b >= 1) return { theta: 0, mu: mx, sigma: std(resid), halfLife: Infinity, b };
  const theta = -Math.log(b);
  return { theta, mu: a / (1 - b), sigma: std(resid) * Math.sqrt((2 * theta) / (1 - b * b)), halfLife: Math.log(2) / theta, b };
}

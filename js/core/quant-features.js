// Research-backed quant features computed from 1-minute bars (no look-ahead: bar i uses bars ≤ i).
//   HAR-RV volatility forecast ............ Corsi (2009)
//   Intraday volatility seasonality ....... Andersen & Bollerslev (1997)
//   Trade intensity (Hawkes-style bursts) . Bacry, Mastromatteo & Muzy (2015)
//   Kyle's lambda price impact ............ Kyle (1985)
//   VPIN-style flow toxicity .............. Easley, López de Prado & O'Hara (2012)
//   ETH→BTC lead-lag ....................... Hasbrouck (1995) price discovery
//   Trend regime (4h / 24h) ............... Moskowitz, Ooi & Pedersen (2012)
//   Ornstein–Uhlenbeck mean reversion ...... dX = θ(μ − X)dt + σdW, fitted by rolling AR(1) least squares
//   Kalman filter local-linear trend ....... state [level, slope], matrix predict/update equations
import { choleskySolve, dot } from './math.js';

const prefix = (a) => { const p = new Float64Array(a.length + 1); for (let i = 0; i < a.length; i++) p[i + 1] = p[i] + a[i]; return p; };
const win = (p, i, k) => p[i + 1] - p[i + 1 - k];          // sum of a[i-k+1..i]

export function extraSeries(bars, eth, ctx) {
  const n = bars.length, lc = bars.map((b) => Math.log(b.c));
  const r = lc.map((x, i) => (i ? x - lc[i - 1] : 0));
  const d = bars.map((b) => 2 * b.tb - b.v);
  const P = { r2: prefix(r.map((x) => x * x)), n: prefix(bars.map((b) => b.n || 0)), r: prefix(r), d: prefix(d),
    rd: prefix(r.map((x, i) => x * d[i])), dd: prefix(d.map((x) => x * x)), tox: prefix(bars.map((b, i) => (b.v ? Math.abs(d[i]) / b.v : 0))) };
  const E = eth ? new Map(eth.map((k) => [k.t, k])) : new Map();
  // OU via AR(1) regression x_{t+1} = a + b x_t over the last 120 minutes (rolling sums)
  const OUW = 120, X0 = prefix(lc.map((x, i) => (i ? lc[i - 1] : x))), XX = prefix(lc.map((x, i) => (i ? lc[i - 1] ** 2 : x * x))), XY = prefix(lc.map((x, i) => (i ? lc[i - 1] * x : x * x))), Y = prefix(lc);
  // Kalman filter, local linear trend: state s = [level, slope], F = [[1,1],[0,1]], H = [1,0]
  const kal = new Array(n).fill(null);
  { let L = lc[0], S = 0, P = [[1e-4, 0], [0, 1e-8]];
    for (let i = 1; i < n; i++) {
      const sig2 = ctx[i - 1] ? ctx[i - 1].sigma ** 2 : 1e-7;
      const qL = sig2 * 0.5, qS = sig2 * 1e-3, R = sig2 * 0.5;           // process / measurement noise scaled to current volatility
      // predict: s = F s, P = F P Fᵀ + Q
      L = L + S;
      const p00 = P[0][0] + 2 * P[0][1] + P[1][1] + qL, p01 = P[0][1] + P[1][1], p11 = P[1][1] + qS;
      // update with observation z = ln price: K = P Hᵀ (H P Hᵀ + R)⁻¹
      const sInv = 1 / (p00 + R), k0 = p00 * sInv, k1 = p01 * sInv, innov = lc[i] - L;
      L += k0 * innov; S += k1 * innov;
      P = [[(1 - k0) * p00, (1 - k0) * p01], [p01 - k1 * p00, p11 - k1 * p01]];
      kal[i] = S;
    } }
  const out = new Array(n).fill(null);
  for (let i = 1440; i < n; i++) {
    const c = ctx[i]; if (!c) continue;
    const s = c.sigma;
    // Kyle's lambda: slope of 1-minute returns on signed volume over the last hour
    const k = 60, sr = win(P.r, i, k), sd = win(P.d, i, k);
    const cov = win(P.rd, i, k) / k - (sr / k) * (sd / k), vd = win(P.dd, i, k) / k - (sd / k) ** 2;
    const lambda = vd > 0 ? cov / vd : 0;
    const e0 = E.get(bars[i].t), e1 = E.get(bars[i - 1].t), e5 = E.get(bars[i - 5].t);
    let ethRel1 = 0, ethRel5 = 0, ethFlow5 = 0;
    if (e0 && e1 && e5) {
      ethRel1 = (Math.log(e0.c / e1.c) - r[i]) / s;
      ethRel5 = (Math.log(e0.c / e5.c) - (lc[i] - lc[i - 5])) / (s * Math.sqrt(5));
      let dv = 0, vv = 0; for (let j = i - 4; j <= i; j++) { const e = E.get(bars[j].t); if (e) { dv += 2 * e.tb - e.v; vv += e.v; } }
      ethFlow5 = vv ? dv / vv : 0;
    }
    const h = ((new Date(c.t).getUTCHours() * 60 + new Date(c.t).getUTCMinutes()) / 1440) * 2 * Math.PI;
    // OU fit over (i-OUW, i]: regress lc[j] on lc[j-1]
    const nW = OUW, sx = win(X0, i, nW), sy = win(Y, i, nW), sxx = win(XX, i, nW), sxy = win(XY, i, nW);
    const vx = sxx / nW - (sx / nW) ** 2, b = vx > 0 ? (sxy / nW - (sx / nW) * (sy / nW)) / vx : 1, a = sy / nW - b * (sx / nW);
    const ouTheta = b > 0 && b < 1 ? -Math.log(b) : 0, ouMu = b > 0 && b < 1 ? a / (1 - b) : lc[i];
    out[i] = {
      ouTheta, ouGap: lc[i] - ouMu, kalSlope: kal[i] / s,
      rv15: win(P.r2, i, 15) / 15, rv60: win(P.r2, i, 60) / 60, rv240: win(P.r2, i, 240) / 240, rv1440: win(P.r2, i, 1440) / 1440,
      intensity: Math.log((win(P.n, i, 5) / 5 + 1) / (win(P.n, i, 1440) / 1440 + 1)),
      kyle5: (lambda * win(P.d, i, 5)) / (s * Math.sqrt(5)),
      vpin: win(P.tox, i, 30) / 30,
      ethRel1, ethRel5, ethFlow5,
      trend240: (lc[i] - lc[i - 240]) / (s * Math.sqrt(240)), trend1440: (lc[i] - lc[i - 1440]) / (s * Math.sqrt(1440)),
      todSin: Math.sin(h), todCos: Math.cos(h),
    };
  }
  return out;
}

// Intraday seasonality: average squared 1-minute return per half-hour of the day (weekday vs weekend)
const bucket = (t) => { const d = new Date(t); const wkend = d.getUTCDay() === 0 || d.getUTCDay() === 6; return (wkend ? 48 : 0) + Math.floor((d.getUTCHours() * 60 + d.getUTCMinutes()) / 30); };
export function fitSeasonality(bars, endT) {
  const s = new Float64Array(96), c = new Float64Array(96); let tot = 0, cnt = 0;
  for (let i = 1; i < bars.length && bars[i].t < endT; i++) { const r = Math.log(bars[i].c / bars[i - 1].c), b = bucket(bars[i].t); s[b] += r * r; c[b]++; tot += r * r; cnt++; }
  const avg = tot / cnt;
  return Array.from(s, (v, b) => +((v / c[b]) / avg).toFixed(4));
}
// average seasonal variance factor over the next tau minutes starting at t
export function seasonalFactor(seas, t, tau) {
  const m = Math.max(1, Math.round(tau)); let s = 0;
  for (let k = 0; k < m; k++) s += seas[bucket(t + (k + 0.5) * 60e3)];
  return s / m;
}

// HAR-RV: log variance of the next 15 minutes from realized variance over 15m, 1h, 4h, 24h + seasonality
const harX = (x, seasNext) => [1, Math.log(x.rv15 + 1e-12), Math.log(x.rv60 + 1e-12), Math.log(x.rv240 + 1e-12), Math.log(x.rv1440 + 1e-12), Math.log(seasNext)];
export function fitHAR(bars, endT, seas) {
  const n = bars.length, lc = bars.map((b) => Math.log(b.c)), r2 = lc.map((x, i) => (i ? (x - lc[i - 1]) ** 2 : 0)), P = prefix(r2);
  const XtX = Array.from({ length: 6 }, () => new Array(6).fill(0)), Xty = new Array(6).fill(0), samples = [];
  for (let i = 1440; i + 15 < n && bars[i + 15].t < endT; i += 15) {
    const x = { rv15: win(P, i, 15) / 15, rv60: win(P, i, 60) / 60, rv240: win(P, i, 240) / 240, rv1440: win(P, i, 1440) / 1440 };
    const X = harX(x, seasonalFactor(seas, bars[i].t + 60e3, 15)), y = Math.log((P[i + 16] - P[i + 1]) / 15 + 1e-12);
    samples.push([X, y]);
    for (let a = 0; a < 6; a++) { Xty[a] += X[a] * y; for (let b = 0; b < 6; b++) XtX[a][b] += X[a] * X[b]; }
  }
  for (let a = 0; a < 6; a++) XtX[a][a] += 1e-6;
  const beta = choleskySolve(XtX, Xty);
  const res = samples.map(([X, y]) => y - dot(beta, X)), mean = samples.reduce((s, [, y]) => s + y, 0) / samples.length;
  const s2 = res.reduce((s, e) => s + e * e, 0) / res.length, tot = samples.reduce((s, [, y]) => s + (y - mean) ** 2, 0) / samples.length;
  return { beta, s2, r2: 1 - s2 / tot };
}
// forecast per-minute volatility for the next 15 minutes
export function harSigma(har, x, seas, t) {
  return Math.sqrt(Math.exp(dot(har.beta, harX(x, seasonalFactor(seas, t, 15))) + har.s2 / 2));
}

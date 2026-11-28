// Probability that a Kalshi 15-minute BTC market settles YES (final 60s BRTI average ≥ target).
// Shared by the backtest (Node) and the live site (browser).
//
// THE MATH
// Price follows (approximately) Brownian motion in log space: d ln S = μ dt + σ dW, σ per minute.
// Kalshi settles on the AVERAGE of the last 60 seconds, A = (1/a)∫ S dt over the final minute.
// For a Brownian path, the variance of that average (seen from now, τ minutes before close) is
//    Var[ln A] = σ²(τ − a) + σ²·a/3            (a = 1 minute; ∫∫min(s,t) over the minute = a³/3)
// so with no drift  P(YES) = Φ( ln(S/K) / (σ·√(τ − 2/3)) ).
// The live model then corrects this with drift signals (order flow, momentum, acceleration, mean
// reversion) and a calibration fitted on thousands of real Kalshi windows (logistic regression).
import { normCdf, sigmoid, dot, clamp } from './math.js';

export const CTX_FEATURES = ['flow5', 'flow15', 'mom5', 'mom15', 'accel', 'stretch', 'volRatio'];
export const WINDOW_FEATURES = ['z', 'flow5s', 'flow15s', 'mom5s', 'mom15s', 'accels', 'stretchs', 'volRatio', 'zVol', 'zHar', 'zBetween', 'zNet', 'zAt'];
export const DIR_FEATURES = ['flow5', 'flow15', 'mom5', 'mom15', 'accel', 'stretch', 'volRatio', 'todSin', 'todCos'];

// Rolling context for every 1-minute bar (bars: {t,o,h,l,c,v,tb}; tb = taker-buy volume)
export function contextSeries(bars) {
  const n = bars.length, lc = bars.map((b) => Math.log(b.c));
  const out = new Array(n).fill(null);
  const kF = 1 - Math.pow(0.5, 1 / 20);               // EWMA, 20-minute half-life
  let ewma = null, sumSq = 0, cnt = 0;
  const r2 = new Array(n).fill(0);
  let e5 = lc[0], e5p = lc[0], e5pp = lc[0];
  const k5 = 2 / 6;
  let sumL60 = 0;
  for (let i = 0; i < n; i++) {
    const r = i ? lc[i] - lc[i - 1] : 0;
    r2[i] = r * r;
    ewma = ewma == null ? 1e-7 : ewma + kF * (r2[i] - ewma);
    sumSq += r2[i]; cnt++;
    if (i >= 1440) { sumSq -= r2[i - 1440]; cnt--; }
    e5pp = e5p; e5p = e5; e5 = i ? lc[i] * k5 + e5 * (1 - k5) : lc[i];
    sumL60 += lc[i]; if (i >= 60) sumL60 -= lc[i - 60];
    if (i < 120) continue;
    const sF = Math.sqrt(Math.max(ewma, 1e-10)), sS = Math.sqrt(Math.max(sumSq / cnt, 1e-10));
    const sig = Math.sqrt(0.6 * sF * sF + 0.4 * sS * sS);
    const fl = (k) => { let d = 0, v = 0; for (let j = i - k + 1; j <= i; j++) { d += 2 * bars[j].tb - bars[j].v; v += bars[j].v; } return v ? d / v : 0; };
    out[i] = {
      t: bars[i].t + 60e3, price: bars[i].c, sigma: sig,
      flow5: fl(5), flow15: fl(15),
      mom5: (lc[i] - lc[i - 5]) / (sig * Math.sqrt(5)), mom15: (lc[i] - lc[i - 15]) / (sig * Math.sqrt(15)),
      accel: (e5 - 2 * e5p + e5pp) / sig,
      stretch: (lc[i] - sumL60 / 60) / (sig * Math.sqrt(60)),
      volRatio: Math.log(sF / sS),
    };
  }
  return out;
}

// Variance factor (in minutes) of ln(final 60s average) seen τ minutes before close
export const varMinutes = (tau) => (tau >= 1 ? tau - 2 / 3 : (tau * tau * tau) / 3);

// Feature vector for a window snapshot: price S now, target K, τ minutes to close.
// sigHar = HAR-RV volatility forecast (Corsi 2009), adopted after it improved the walk-forward backtest.
// zf = support/resistance zone inputs from levels.js zoneFeatures (15m/1h/4h swings, higher timeframes weigh more)
export function windowFeatures(ctx, S, K, tau, sigHar = ctx.sigma, zf = null) {
  const s = Math.sqrt(clamp(tau, 0, 15) / 15);
  const z = Math.log(S / K) / (ctx.sigma * Math.sqrt(Math.max(varMinutes(tau), 1e-4)));
  return {
    z: clamp(z, -12, 12), flow5s: ctx.flow5 * s, flow15s: ctx.flow15 * s, mom5s: ctx.mom5 * s, mom15s: ctx.mom15 * s,
    accels: ctx.accel * s, stretchs: ctx.stretch * s, volRatio: ctx.volRatio, zVol: clamp(z, -12, 12) * ctx.volRatio,
    zHar: clamp(Math.log(S / K) / (sigHar * Math.sqrt(Math.max(varMinutes(tau), 1e-4))), -12, 12),
    zBetween: zf ? zf.zBetween : 0, zNet: zf ? zf.zNet * s : 0, zAt: zf ? zf.zAt * s : 0,
  };
}
export function dirFeatures(ctx) {
  const h = (new Date(ctx.t).getUTCHours() + new Date(ctx.t).getUTCMinutes() / 60) / 24 * 2 * Math.PI;
  return { ...ctx, todSin: Math.sin(h), todCos: Math.cos(h) };
}
export const vec = (o, names) => names.map((k) => (Number.isFinite(o[k]) ? o[k] : 0));

// Pure Brownian-motion probability (no fitting)
export function pureProb(S, K, sigma, tau) {
  return normCdf(Math.log(S / K) / (sigma * Math.sqrt(Math.max(varMinutes(tau), 1e-6))));
}

// Inside the final minute part of the average is already observed:
// A = w·(observed mean) + (1−w)·(future mean), w = elapsed fraction of the minute
export function finalMinuteProb(S, K, sigma, secsLeft, observedMean) {
  const w = clamp((60 - secsLeft) / 60, 0, 1);
  if (w >= 1) return observedMean >= K ? 1 : 0;
  const need = (K - w * (observedMean || S)) / (1 - w);       // what the rest of the average must reach
  if (need <= 0) return 1;
  const r = secsLeft / 60;                                      // remaining minutes
  const sd = sigma * Math.sqrt(Math.max(r / 3, 1e-6));
  return normCdf(Math.log(S / need) / sd);
}

// Fitted logistic model: { features, w, mu, sd }
export function modelProb(m, x) {
  const z = [1, ...m.features.map((f, j) => ((Number.isFinite(x[f]) ? x[f] : 0) - m.mu[j]) / m.sd[j])];
  return sigmoid(dot(m.w, z));
}
// per-feature push on the log-odds (for "why" explanations)
export function contributions(m, x) {
  return m.features.map((f, j) => ({ feature: f, effect: m.w[j + 1] * (((Number.isFinite(x[f]) ? x[f] : 0) - m.mu[j]) / m.sd[j]) }));
}

// Kalshi taker fee per contract: ceil(0.07 × P × (1−P) × 100) cents (rounded up to the next cent)
export const kalshiFee = (p) => Math.ceil(0.07 * p * (1 - p) * 100 - 1e-9) / 100;

// Key levels / support & resistance (no look-ahead: a level exists only once it is known, and
// disappears once price trades through it).
//   swing   unbroken 5-minute swing highs (resistance) and lows (support), confirmed by 3 bars each side
//   day     previous UTC day's high and low
//   4h      previous 4-hour block's high and low
//   round   $500 / $1,000 round numbers
//   poc     24-hour volume point of control (price with the most traded volume, $25 buckets)
import { analyze, aggregate } from './ict.js';
import { varMinutes } from './kalshi-model.js';

export function buildLevels(bars) {
  const n = bars.length, t0 = bars[0].t;
  const b5 = aggregate(bars, 5 / 60), r5 = analyze(b5, { swingN: 3 });
  const idx1 = (t) => Math.round((t - t0) / 60e3);        // 1m index for a timestamp (bars are contiguous minutes)
  // swing levels with the 1m time they became known and the 1m time they were traded through
  const swings = [];
  const add = (s, hi) => {
    const known = b5[s.confirmedAt].t + 5 * 60e3;
    let broken = Infinity;
    for (let i = Math.max(0, idx1(known)); i < n && i < idx1(known) + 2880; i++) if (hi ? bars[i].h > s.price : bars[i].l < s.price) { broken = bars[i].t + 60e3; break; }
    swings.push({ price: s.price, kind: hi ? 'swing high' : 'swing low', known, broken, expires: known + 2 * 86400e3 });
  };
  for (const s of r5.swingsHi) add(s, true);
  for (const s of r5.swingsLo) add(s, false);
  swings.sort((a, b) => a.known - b.known);
  // previous day / previous 4h block high-low
  const blocks = (ms) => { const m = new Map(); for (const k of bars) { const b = Math.floor(k.t / ms) * ms; const x = m.get(b); if (!x) m.set(b, { h: k.h, l: k.l }); else { x.h = Math.max(x.h, k.h); x.l = Math.min(x.l, k.l); } } return m; };
  return { bars, swings, day: blocks(86400e3), h4: blocks(4 * 3600e3) };
}

// all levels known at time t (ms, the moment a 1m bar closed)
export function levelsAt(L, t, i) {
  const out = [];
  for (const s of L.swings) { if (s.known > t) break; if (s.broken > t && s.expires > t) out.push({ price: s.price, kind: s.kind }); }
  const D = 86400e3, H = 4 * 3600e3;
  const pd = L.day.get(Math.floor(t / D) * D - D); if (pd) out.push({ price: pd.h, kind: 'prev day high' }, { price: pd.l, kind: 'prev day low' });
  const p4 = L.h4.get(Math.floor(t / H) * H - H); if (p4) out.push({ price: p4.h, kind: 'prev 4h high' }, { price: p4.l, kind: 'prev 4h low' });
  const px = L.bars[i].c;
  for (const step of [500, 1000]) { const base = Math.floor(px / step) * step; out.push({ price: base, kind: 'round $' + step }, { price: base + step, kind: 'round $' + step }); }
  // 24h volume point of control
  const hist = new Map(); for (let j = Math.max(0, i - 1439); j <= i; j++) { const k = L.bars[j], b = Math.round((k.h + k.l + k.c) / 3 / 25) * 25; hist.set(b, (hist.get(b) || 0) + k.v); }
  let poc = null, best = -1; for (const [p, v] of hist) if (v > best) { best = v; poc = p; }
  if (poc) out.push({ price: poc, kind: '24h volume POC' });
  return out;
}

// Features for a window snapshot: price S, target K, per-minute σ, τ minutes left
export function levelFeatures(levels, S, K, sigma, tau) {
  const sd = sigma * Math.sqrt(Math.max(varMinutes(tau), 1e-3));
  const cap = (x) => Math.max(-5, Math.min(5, x));
  const above = levels.filter((l) => l.price > S).sort((a, b) => a.price - b.price), below = levels.filter((l) => l.price < S).sort((a, b) => b.price - a.price);
  const dR = above.length ? Math.log(above[0].price / S) / sd : 5, dS = below.length ? Math.log(S / below[0].price) / sd : 5;
  const lo = Math.min(S, K), hi = Math.max(S, K), side = S >= K ? 1 : -1;
  const between = levels.filter((l) => l.price > lo && l.price < hi).length;
  // at a level: within 0.25σ of the nearest one → +1 sitting on support, −1 pressing resistance
  const at = Math.min(dR, dS) < 0.25 ? (dS <= dR ? 1 : -1) : 0;
  return {
    srBetween: side * Math.min(between, 4),          // levels shielding the current side (+) / blocking a cross (−)
    srRoom: cap(Math.min(dR, 5) - Math.min(dS, 5)),   // more room above than below → bullish
    srAt: at,
    nearestResistance: above[0] || null, nearestSupport: below[0] || null, betweenLevels: levels.filter((l) => l.price > lo && l.price < hi),
  };
}

// Recent support/resistance (last 30–60 minutes), from 1-minute bars ≤ i only.
//   range30 / range60: high & low of the last 30 / 60 minutes
//   swings1m: unbroken 1-minute swing highs/lows (3 bars each side) formed in the last 60 minutes
export function recentLevels(bars, i) {
  const lv = [];
  for (const m of [30, 60]) {
    let h = -Infinity, l = Infinity;
    for (let j = Math.max(0, i - m + 1); j <= i; j++) { h = Math.max(h, bars[j].h); l = Math.min(l, bars[j].l); }
    lv.push({ price: h, kind: m + 'm high' }, { price: l, kind: m + 'm low' });
  }
  for (let p = Math.max(3, i - 60); p <= i - 3; p++) {
    let hi = true, lo = true;
    for (let j = p - 3; j <= p + 3; j++) { if (j === p) continue; if (bars[j].h >= bars[p].h) hi = false; if (bars[j].l <= bars[p].l) lo = false; }
    if (hi) { let broken = false; for (let j = p + 4; j <= i; j++) if (bars[j].h > bars[p].h) { broken = true; break; } if (!broken) lv.push({ price: bars[p].h, kind: '1m swing high' }); }
    if (lo) { let broken = false; for (let j = p + 4; j <= i; j++) if (bars[j].l < bars[p].l) { broken = true; break; } if (!broken) lv.push({ price: bars[p].l, kind: '1m swing low' }); }
  }
  return lv;
}
export function recentFeatures(bars, i, S, K, sigma, tau) {
  const lv = recentLevels(bars, i), f = levelFeatures(lv, S, K, sigma, tau);
  const h60 = lv.find((x) => x.kind === '60m high').price, l60 = lv.find((x) => x.kind === '60m low').price;
  const h30 = lv.find((x) => x.kind === '30m high').price, l30 = lv.find((x) => x.kind === '30m low').price;
  return {
    rsBetween: f.srBetween, rsRoom: f.srRoom, rsAt: f.srAt,
    rangePos60: h60 > l60 ? (S - l60) / (h60 - l60) - 0.5 : 0,   // −0.5 at the 1h low … +0.5 at the 1h high
    rangePos30: h30 > l30 ? (S - l30) / (h30 - l30) - 0.5 : 0,
    targetPos60: h60 > l60 ? (K - l60) / (h60 - l60) - 0.5 : 0,  // where the target sits in the recent range
  };
}

// ---------------- multi-timeframe support/resistance zones (15m, 1h, 4h) ----------------
// Swing highs/lows on each timeframe (3 candles each side), known only once confirmed, removed once a candle
// CLOSES through them. Weights: 15m = 1, 1h = 2, 4h = 3. Levels within ZONE_PCT of each other merge into a zone
// whose strength is the sum of its levels' weights (so 1h + 4h agreeing = strength 5).
export const MTF = [{ tf: 15, w: 1, keepDays: 3 }, { tf: 60, w: 2, keepDays: 10 }, { tf: 240, w: 3, keepDays: 30 }];
export const ZONE_PCT = 0.001;

// bars: 1-minute (backtest) or already-aggregated candles; returns all swing levels with known/broken times
export function buildMTFLevels(bars1m) { return levelsFromTF(Object.fromEntries(MTF.map(({ tf }) => [tf, aggregate(bars1m, tf / 60)]))); }
// tfBars: { 15: closed 15m candles, 60: closed 1h candles, 240: closed 4h candles }
export function levelsFromTF(tfBars) {
  const levels = [];
  for (const { tf, w, keepDays } of MTF) {
    const b = tfBars[tf]; if (!b || b.length < 10) continue;
    const res = analyze(b, { swingN: 3 });
    const add = (s, hi) => {
      const known = b[s.confirmedAt].t + tf * 60e3;            // confirming candle has closed
      let broken = Infinity;
      for (let j = s.confirmedAt + 1; j < b.length; j++) if (hi ? b[j].c > s.price : b[j].c < s.price) { broken = b[j].t + tf * 60e3; break; }
      levels.push({ price: s.price, hi, tf, w, known, broken, expires: known + keepDays * 86400e3 });
    };
    for (const s of res.swingsHi) add(s, true);
    for (const s of res.swingsLo) add(s, false);
  }
  return levels.sort((a, b) => a.known - b.known);
}
// zones known at time t (active levels merged by price)
export function zonesAt(levels, t) {
  const act = levels.filter((l) => l.known <= t && l.broken > t && l.expires > t).sort((a, b) => a.price - b.price);
  const zones = [];
  for (const l of act) {
    const z = zones[zones.length - 1];
    if (z && (l.price - z.hi) / z.hi <= ZONE_PCT) { z.hi = l.price; z.strength += l.w; z.tfs.add(l.tf); z.n++; }
    else zones.push({ lo: l.price, hi: l.price, strength: l.w, tfs: new Set([l.tf]), n: 1 });
  }
  for (const z of zones) z.mid = (z.lo + z.hi) / 2;
  return zones;
}
// Lean inputs from zones: price S, target K, per-minute σ, τ minutes left
export function zoneFeatures(zones, S, K, sigma, tau) {
  const sd = sigma * Math.sqrt(Math.max(varMinutes(tau), 1e-3)), reach = S * sd;    // one settlement-σ in dollars
  const side = S >= K ? 1 : -1, lo = Math.min(S, K), hi = Math.max(S, K);
  let between = 0, supNear = 0, resNear = 0, at = 0;
  for (const z of zones) {
    if (z.mid > lo && z.mid < hi) between += z.strength;
    const d = (z.mid - S) / reach;
    if (d < 0 && d >= -1) supNear += z.strength * (1 + d);       // closer = more weight (linear falloff over 1σ)
    if (d > 0 && d <= 1) resNear += z.strength * (1 - d);
    if (Math.abs(d) < 0.25) at += (d <= 0 ? 1 : -1) * z.strength;
  }
  const cap = (x, c) => Math.max(-c, Math.min(c, x));
  return { zBetween: side * cap(between, 9), zNet: cap(supNear - resNear, 9), zAt: cap(at, 9), supNear, resNear };
}

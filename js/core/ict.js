// ICT / price-action detectors. One forward pass over candles, with NO look-ahead:
// every flag at bar i uses only candles 0..i, so the same code is valid for backtests and live use.
// Candle: { t(ms), o, h, l, c, v, tb (taker-buy volume) }

// ---------- helpers ----------
export function atr(c, n = 14) {
  const out = new Array(c.length).fill(0);
  let a = 0;
  for (let i = 0; i < c.length; i++) {
    const tr = i === 0 ? c[i].h - c[i].l : Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
    a = i === 0 ? tr : (a * (n - 1) + tr) / n;
    out[i] = a;
  }
  return out;
}

// Aggregate 1h candles into N-hour candles aligned to UTC (e.g. 4 -> 4h, 24 -> daily)
export function aggregate(c, hours) {
  const ms = hours * 3600e3, out = [];
  let cur = null;
  for (const k of c) {
    const b = Math.floor(k.t / ms) * ms;
    if (!cur || cur.t !== b) { if (cur) out.push(cur); cur = { t: b, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v, tb: k.tb, n: 1 }; }
    else { cur.h = Math.max(cur.h, k.h); cur.l = Math.min(cur.l, k.l); cur.c = k.c; cur.v += k.v; cur.tb += k.tb; cur.n++; }
  }
  if (cur) out.push(cur);
  return out;
}

// New York time (handles US daylight saving) -> used for ICT kill zones
function nySecondSundayMarch(y) { const d = new Date(Date.UTC(y, 2, 1)); return Date.UTC(y, 2, 1 + ((7 - d.getUTCDay()) % 7) + 7, 7); }
function nyFirstSundayNov(y) { const d = new Date(Date.UTC(y, 10, 1)); return Date.UTC(y, 10, 1 + ((7 - d.getUTCDay()) % 7), 6); }
export function nyHour(t) {
  const y = new Date(t).getUTCFullYear();
  const dst = t >= nySecondSundayMarch(y) && t < nyFirstSundayNov(y);
  return (new Date(t).getUTCHours() + 24 - (dst ? 4 : 5)) % 24;
}
export function session(t) {
  const h = nyHour(t);
  if (h >= 20) return 'asia';
  if (h >= 2 && h < 5) return 'london';
  if (h >= 7 && h < 10) return 'nyam';
  if (h >= 13 && h < 16) return 'nypm';
  return 'off';
}

// ---------- main analysis ----------
export function analyze(c, { eth = null, swingN = 3, fvgMinAtr = 0.15, maxAge = 300, smtLookback = 24, crtHours = 4 } = {}) {
  const n = c.length;
  const A = atr(c);
  const flags = Array.from({ length: n }, () => ({}));
  const swingsHi = [], swingsLo = [];              // confirmed pivots {i, price, swept}
  const sweeps = [], fvgs = [], obs = [], structure = [], crts = [], smts = [];
  let trend = 0, lastHi = null, lastLo = null;     // most recent confirmed swing high/low
  let actHi = [], actLo = [], actFvg = [], actOb = []; // working sets (pruned) for speed
  const ethByT = eth ? new Map(eth.map((k) => [k.t, k])) : null;
  // CRT on higher timeframe: track completed HTF candles as we go
  const htfMs = crtHours * 3600e3;
  let htfPrev = null, htfCur = null, crtActive = null;

  for (let i = 0; i < n; i++) {
    const k = c[i], f = flags[i];

    // 1) confirm the pivot at i - swingN (needs swingN bars on each side, so only known now)
    const p = i - swingN;
    if (p >= swingN) {
      let isHi = true, isLo = true;
      for (let j = p - swingN; j <= p + swingN; j++) {
        if (j === p) continue;
        if (c[j].h >= c[p].h) isHi = false;
        if (c[j].l <= c[p].l) isLo = false;
      }
      if (isHi) { lastHi = { i: p, price: c[p].h, confirmedAt: i, swept: false }; swingsHi.push(lastHi); actHi.push(lastHi); }
      if (isLo) { lastLo = { i: p, price: c[p].l, confirmedAt: i, swept: false }; swingsLo.push(lastLo); actLo.push(lastLo); }
    }

    // 2) liquidity sweeps: wick through a resting swing level and close back inside
    for (const s of actHi) if (!s.swept && i - s.i <= maxAge && s.confirmedAt < i && k.h > s.price) {
      s.swept = true;
      if (k.c < s.price) { sweeps.push({ i, dir: -1, level: s.price, from: s.i }); f.sweepBear = 1; }
    }
    for (const s of actLo) if (!s.swept && i - s.i <= maxAge && s.confirmedAt < i && k.l < s.price) {
      s.swept = true;
      if (k.c > s.price) { sweeps.push({ i, dir: 1, level: s.price, from: s.i }); f.sweepBull = 1; }
    }

    if (i % 50 === 0) { actHi = actHi.filter((s) => !s.swept && i - s.i <= maxAge); actLo = actLo.filter((s) => !s.swept && i - s.i <= maxAge); }

    // 3) market structure: close beyond last swing = break of structure (BOS) / change of character (CHoCH)
    if (lastHi && !lastHi.broken && k.c > lastHi.price && lastHi.confirmedAt < i) {
      lastHi.broken = true;
      structure.push({ i, dir: 1, type: trend === -1 ? 'CHoCH' : 'BOS', level: lastHi.price });
      if (trend === -1) f.chochBull = 1;
      trend = 1; f.bosBull = 1;
      // order block = last down candle before the break, within the impulse leg
      for (let j = i - 1; j >= Math.max(0, i - 12); j--) if (c[j].c < c[j].o) { { const o = { i: j, made: i, dir: 1, top: c[j].h, bot: c[j].l, dead: false }; obs.push(o); actOb.push(o); } break; }
    }
    if (lastLo && !lastLo.broken && k.c < lastLo.price && lastLo.confirmedAt < i) {
      lastLo.broken = true;
      structure.push({ i, dir: -1, type: trend === 1 ? 'CHoCH' : 'BOS', level: lastLo.price });
      if (trend === 1) f.chochBear = 1;
      trend = -1; f.bosBear = 1;
      for (let j = i - 1; j >= Math.max(0, i - 12); j--) if (c[j].c > c[j].o) { { const o = { i: j, made: i, dir: -1, top: c[j].h, bot: c[j].l, dead: false }; obs.push(o); actOb.push(o); } break; }
    }
    f.trend = trend;

    // 4) fair value gaps (3-candle imbalance), confirmed at the close of the 3rd candle
    if (i >= 2) {
      const a = c[i - 2], minGap = fvgMinAtr * A[i];
      if (k.l - a.h > minGap) { const g = { i, dir: 1, top: k.l, bot: a.h, inverted: false, dead: false }; fvgs.push(g); actFvg.push(g); }
      if (a.l - k.h > minGap) { const g = { i, dir: -1, top: a.l, bot: k.h, inverted: false, dead: false }; fvgs.push(g); actFvg.push(g); }
    }
    // update FVGs (only those created before this bar): touch / inversion (iFVG) / death
    if (i % 50 === 0) { actFvg = actFvg.filter((g) => !g.dead && i - g.i <= maxAge); actOb = actOb.filter((o) => !o.dead && i - o.made <= maxAge); }
    for (const g of actFvg) {
      if (g.dead || g.i >= i || i - g.i > maxAge) continue;
      const touching = k.l <= g.top && k.h >= g.bot;
      const effDir = g.inverted ? -g.dir : g.dir; // inverted gap acts in the opposite direction
      if (touching) {
        if (effDir === 1) { if (g.inverted) f.inBullIFVG = 1; else f.inBullFVG = 1; }
        else { if (g.inverted) f.inBearIFVG = 1; else f.inBearFVG = 1; }
      }
      if (!g.inverted) {
        if (g.dir === 1 && k.c < g.bot) { g.inverted = true; g.invertedAt = i; }
        else if (g.dir === -1 && k.c > g.top) { g.inverted = true; g.invertedAt = i; }
      } else if ((g.dir === 1 && k.c > g.top) || (g.dir === -1 && k.c < g.bot)) { g.dead = true; g.diedAt = i; }
    }

    // 5) order blocks: price returning into an un-violated block
    for (const o of actOb) {
      if (o.dead || o.made >= i || i - o.made > maxAge) continue;
      if (k.l <= o.top && k.h >= o.bot) { if (o.dir === 1) f.inBullOB = 1; else f.inBearOB = 1; }
      if ((o.dir === 1 && k.c < o.bot) || (o.dir === -1 && k.c > o.top)) { o.dead = true; o.diedAt = i; }
    }

    // 6) OTE (optimal trade entry) = 62%–79% retracement of the latest confirmed swing leg
    if (lastHi && lastLo) {
      const range = lastHi.price - lastLo.price;
      if (range > 0) {
        if (lastHi.i > lastLo.i) { // up-leg -> look for discount retracement
          const top = lastHi.price - 0.62 * range, bot = lastHi.price - 0.79 * range;
          if (k.l <= top && k.c >= bot) f.oteBull = 1;
          f.fibPos = (lastHi.price - k.c) / range; // 0 = at high, 1 = at low
        } else {
          const bot = lastLo.price + 0.62 * range, top = lastLo.price + 0.79 * range;
          if (k.h >= bot && k.c <= top) f.oteBear = 1;
          f.fibPos = (k.c - lastLo.price) / range;
        }
      }
    }

    // 7) CRT (candle range theory) on the higher timeframe: candle B sweeps candle A's high/low and closes back inside
    const hb = Math.floor(k.t / htfMs) * htfMs;
    if (!htfCur || htfCur.t !== hb) {
      if (htfCur) {
        if (htfPrev) {
          const Acan = htfPrev, B = htfCur;
          if (B.l < Acan.l && B.c > Acan.l && B.c < Acan.h) { crtActive = { i: i - 1, dir: 1, rangeHi: Acan.h, rangeLo: Acan.l, t: B.t }; crts.push(crtActive); }
          else if (B.h > Acan.h && B.c < Acan.h && B.c > Acan.l) { crtActive = { i: i - 1, dir: -1, rangeHi: Acan.h, rangeLo: Acan.l, t: B.t }; crts.push(crtActive); }
        }
        htfPrev = htfCur;
      }
      htfCur = { t: hb, o: k.o, h: k.h, l: k.l, c: k.c };
    } else { htfCur.h = Math.max(htfCur.h, k.h); htfCur.l = Math.min(htfCur.l, k.l); htfCur.c = k.c; }
    if (crtActive && i - crtActive.i <= crtHours) { if (crtActive.dir === 1) f.crtBull = 1; else f.crtBear = 1; }

    // 8) SMT divergence vs ETH: BTC takes a lookback extreme, ETH fails to confirm (or vice-versa)
    if (ethByT && i >= smtLookback) {
      const e = ethByT.get(k.t);
      if (e) {
        let bLo = Infinity, bHi = -Infinity, eLo = Infinity, eHi = -Infinity, ok = true;
        for (let j = i - smtLookback; j < i; j++) {
          const ej = ethByT.get(c[j].t); if (!ej) { ok = false; break; }
          bLo = Math.min(bLo, c[j].l); bHi = Math.max(bHi, c[j].h); eLo = Math.min(eLo, ej.l); eHi = Math.max(eHi, ej.h);
        }
        if (ok) {
          if ((k.l < bLo && e.l > eLo) || (e.l < eLo && k.l > bLo)) { smts.push({ i, dir: 1 }); f.smtBull = 1; }
          if ((k.h > bHi && e.h < eHi) || (e.h > eHi && k.h < bHi)) { smts.push({ i, dir: -1 }); f.smtBear = 1; }
        }
      }
    }

    f.session = session(k.t);
  }
  return { flags, atr: A, swingsHi, swingsLo, sweeps, fvgs, obs, structure, crts, smts, trend };
}

// Fibonacci levels for a leg (retracements + extensions)
export function fibLevels(lo, hi, up = true) {
  const r = hi - lo;
  const lv = [0, 0.236, 0.382, 0.5, 0.618, 0.705, 0.786, 1, -0.272, -0.618];
  return lv.map((x) => ({ ratio: x, price: up ? hi - x * r : lo + x * r }));
}

// Zones still relevant at the last bar (for drawing on the live chart)
export function activeZones(res, c, lookback = 400, { nFvg = 3, nOb = 2, nLiq = 3 } = {}) {
  const last = c.length - 1, from = last - lookback, px = c[last].c;
  const dist = (z) => Math.min(Math.abs(z.top - px), Math.abs(z.bot - px));
  // keep only the zones closest to price on each side (above/below) — what a trader actually reads
  const nearest = (arr, n) => {
    const above = arr.filter((z) => z.bot >= px).sort((a, b) => dist(a) - dist(b)).slice(0, n);
    const below = arr.filter((z) => z.top < px && z.bot < px).sort((a, b) => dist(a) - dist(b)).slice(0, n);
    const inside = arr.filter((z) => z.bot < px && z.top >= px);
    return [...inside, ...above, ...below];
  };
  return {
    fvgs: nearest(res.fvgs.filter((g) => !g.dead && g.i > from), nFvg),
    obs: nearest(res.obs.filter((o) => !o.dead && o.made > from), nOb),
    liquidity: [
      ...res.swingsHi.filter((s) => !s.swept && s.i > from && s.price > px).sort((a, b) => a.price - b.price).slice(0, nLiq).map((s) => ({ ...s, side: 'buy-side' })),
      ...res.swingsLo.filter((s) => !s.swept && s.i > from && s.price < px).sort((a, b) => b.price - a.price).slice(0, nLiq).map((s) => ({ ...s, side: 'sell-side' })),
    ],
    sweeps: res.sweeps.filter((s) => s.i > from),
    structure: res.structure.filter((s) => s.i > from),
    crts: res.crts.filter((s) => s.i > from),
    smts: res.smts.filter((s) => s.i > from),
  };
}

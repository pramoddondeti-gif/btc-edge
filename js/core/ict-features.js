// ICT / price-action confluences as numeric model inputs, on the 1-minute and 5-minute charts.
// No look-ahead: at 1-minute bar i we only use 1m bars ≤ i and 5m bars that had fully closed by then.
// Each group is "net": +1 per bullish signal, −1 per bearish signal.
import { analyze, aggregate } from './ict.js';

export const ICT_GROUPS = ['sweep', 'fvg', 'ob', 'ote', 'smt', 'struct', 'crt', 'trend'];

function nets(res, i, recentBars) {
  const F = res.flags, f = F[i];
  const recent = (k) => { for (let j = i; j > i - recentBars && j >= 0; j--) if (F[j][k]) return 1; return 0; };
  return {
    sweep: recent('sweepBull') - recent('sweepBear'),
    fvg: (f.inBullFVG || 0) + (f.inBullIFVG || 0) - (f.inBearFVG || 0) - (f.inBearIFVG || 0),
    ob: (f.inBullOB || 0) - (f.inBearOB || 0),
    ote: (f.oteBull || 0) - (f.oteBear || 0),
    smt: recent('smtBull') - recent('smtBear'),
    struct: recent('bosBull') + recent('chochBull') - recent('bosBear') - recent('chochBear'),
    crt: (f.crtBull || 0) - (f.crtBear || 0),
    trend: f.trend || 0,
  };
}

// returns, for every 1-minute bar, { m1: {...groups}, m5: {...groups} } (null while warming up)
export function ictSeries(bars, eth) {
  const r1 = analyze(bars, { eth, crtHours: 0.25, smtLookback: 15 });
  const b5 = aggregate(bars, 5 / 60), e5 = eth ? aggregate(eth, 5 / 60) : null;
  const r5 = analyze(b5, { eth: e5, crtHours: 1, smtLookback: 12 });
  const out = new Array(bars.length).fill(null);
  let j = -1;
  for (let i = 0; i < bars.length; i++) {
    const now = bars[i].t + 60e3;                                   // moment bar i closes
    while (j + 1 < b5.length && b5[j + 1].t + 5 * 60e3 <= now) j++; // last fully closed 5m bar
    if (i < 300 || j < 60) continue;
    out[i] = { m1: nets(r1, i, 5), m5: nets(r5, j, 2) };
  }
  return out;
}

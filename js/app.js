// BTC Edge — Kalshi 15-minute BTC dashboard (static site, all live data from public feeds).
import { LiveFeeds, FlowTracker, FLOW_VENUES, PRICE_VENUES, VENUE_NAMES } from './live/feeds.js';
import { currentMarket, quote, windowOf, relayBase, setRelay } from './live/kalshi.js';
import { modelBars, chartCandles, binance1m, srCandles } from './live/bars.js';
import * as F from './live/forward.js';
import { bestSignal, gradeSide, TIERS } from './core/signals.js';
import { extraSeries, harSigma } from './core/quant-features.js';
import { levelsFromTF, zonesAt, zoneFeatures } from './core/levels.js';
import { contextSeries, windowFeatures, dirFeatures, modelProb, pureProb, finalMinuteProb, contributions } from './core/kalshi-model.js';

const $ = (id) => document.getElementById(id);
const usd = (v, d = 2) => (Number.isFinite(v) ? '$' + v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—');
const pct = (v, d = 1) => (Number.isFinite(v) ? (v * 100).toFixed(d) + '%' : '—');
const big = (v) => (v >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(1) + 'K' : '$' + v.toFixed(0));
const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
const etDay = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' });

const st = { secs: new Map(), targets: {}, flowWin: 'window', tf: '15m', lastPx: null, kalshi: null, kalshiErr: null };

// ---------------- live feeds ----------------
const flow = new FlowTracker();
const feeds = new LiveFeeds({
  onTrade: (tr) => { flow.add(tr); queueFlow(); if (tr.venue === 'coinbase') liveCandle(tr.price, tr.t); },
});
feeds.start();
setInterval(() => { const p = feeds.price(); if (p) st.secs.set(Math.floor(Date.now() / 1000), p.price); }, 250);
setInterval(() => { const cut = Math.floor(Date.now() / 1000) - 3 * 3600; for (const k of st.secs.keys()) if (k < cut) st.secs.delete(k); }, 60e3);
const avgSecs = (from, to) => { const v = []; for (let s = Math.floor(from / 1000); s < Math.floor(to / 1000); s++) if (st.secs.has(s)) v.push(st.secs.get(s)); return v.length ? { mean: v.reduce((a, b) => a + b, 0) / v.length, n: v.length } : null; };

// ---------------- static model data ----------------
const K = await fetch('data/kalshi.json', { cache: 'no-store' }).then((r) => r.json());
const SIG = await fetch('data/signal.json', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);

// ---------------- model context (1-minute bars, refreshed every minute) ----------------
async function refreshBars() {
  try {
    const bars = await modelBars();
    const closed = bars.filter((b) => b.t + 60e3 <= Date.now());
    const ctx = contextSeries(closed);
    st.ctx = ctx[ctx.length - 1];
    const ex = extraSeries(closed, null, ctx);
    st.sigHar = ex[ex.length - 1] ? harSigma(K.har, ex[ex.length - 1], K.seasonality, st.ctx.t) : st.ctx.sigma;
    st.bars = closed;
    renderPreds();
  } catch (e) { console.error('bars', e); }
}
await refreshBars();
setTimeout(function loop() { refreshBars(); setTimeout(loop, 60e3 - (Date.now() % 60e3) + 2500); }, 60e3 - (Date.now() % 60e3) + 2500);

// ---------------- support / resistance zones (15m, 1h, 4h; refreshed every 5 minutes) ----------------
async function refreshZones() {
  try { st.levels = levelsFromTF(await srCandles()); st.zones = zonesAt(st.levels, Date.now()); drawZones(); } catch (e) { console.warn('zones', e); }
}
refreshZones(); setInterval(refreshZones, 5 * 60e3);

// ---------------- Kalshi market ----------------
// Find this window's market once (list endpoint), then poll just that market every 0.5s (fast endpoint).
// Kalshi only streams live prices to logged-in API users, so fast polling is the fastest keyless option.
async function pollKalshi() {
  if (!relayBase()) { st.kalshi = null; st.kalshiErr = 'no relay'; return renderRelayStatus(); }
  try {
    const now = Date.now(), cur = st.kalshi;
    const next = cur && cur.open <= now && now < cur.close ? await quote(cur.ticker) : await currentMarket();
    const changed = !cur || !next || cur.yesBid !== next?.yesBid || cur.yesAsk !== next?.yesAsk || cur.ticker !== next?.ticker;
    const lq = st.live.q;
    st.kalshi = next ? (liveFresh() && lq.ticker === next.ticker ? { ...next, yesBid: lq.yesBid, yesAsk: lq.yesAsk, at: lq.at, live: true } : { ...next, at: Date.now() }) : null; st.kalshiErr = null;
    if (changed) tick();                       // redraw Kalshi box / lean comparison / signals immediately
  } catch (e) { st.kalshiErr = e.message; }
  renderRelayStatus();
}
// Live push (local server with a read-only Kalshi key): every orderbook change arrives instantly.
st.live = { on: false };
if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) && 'EventSource' in window) {
  const es = new EventSource('/kalshi-live');
  es.addEventListener('status', (e) => { const x = JSON.parse(e.data); st.live.on = x.enabled && x.status === 'live'; st.live.status = x.status; });
  es.onmessage = (e) => {
    const q = JSON.parse(e.data); st.live.q = q;
    if (st.kalshi && st.kalshi.ticker === q.ticker) { st.kalshi = { ...st.kalshi, yesBid: q.yesBid, yesAsk: q.yesAsk, at: q.at, live: true }; tick(); }
  };
}
const liveFresh = () => st.live.on && st.live.q && Date.now() - st.live.q.at < 60e3;
(async function loop() {
  await pollKalshi();
  // with the live stream, poll only occasionally (target / window changes); otherwise every 0.5s
  setTimeout(loop, liveFresh() ? 3000 : 500);
})();

async function targetFor(w) {
  if (st.kalshi && st.kalshi.open === w.open && st.kalshi.target) return (st.targets[w.open] = { value: st.kalshi.target, src: 'official' });
  const cached = st.targets[w.open];
  if (cached && cached.src === 'estimated') return cached;
  // same method as Kalshi: average of the 60 seconds before the window opened
  const a = avgSecs(w.open - 60e3, w.open);
  if (a && a.n >= 40) return (st.targets[w.open] = { value: a.mean, src: 'estimated' });
  if (!cached || cached.src !== 'rough') {
    st.targets[w.open] = { value: null, src: 'loading' };
    try {
      const r = await fetch(`https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=${new Date(w.open - 60e3).toISOString()}&end=${new Date(w.open).toISOString()}`).then((r) => r.json());
      const k = r.find((x) => x[0] * 1000 === w.open - 60e3);
      if (k) st.targets[w.open] = { value: (k[1] + k[2] + k[3] + k[4]) / 4, src: 'rough' };
    } catch {}
  }
  return st.targets[w.open];
}

// ---------------- the lean ----------------
function computeLean(w, S, Kp) {
  const now = Date.now(), tau = (w.close - now) / 60e3, c = st.ctx;
  if (!c || !S || !Kp) return null;
  if (tau < 1) {
    const obs = avgSecs(w.close - 60e3, now);
    return { p: finalMinuteProb(S, Kp, c.sigma, (w.close - now) / 1000, obs?.mean ?? S), pure: null, x: null, final: true };
  }
  const zf = st.zones ? zoneFeatures(st.zones, S, Kp, c.sigma, tau) : null;
  const x = windowFeatures(c, S, Kp, tau, st.sigHar, zf);
  return { zf, p: modelProb(K.windowModel, x), pure: pureProb(S, Kp, c.sigma, tau), x, tau };
}
const LABELS = { zBetween: 'levels between price & target', zNet: 'support vs resistance nearby', zAt: 'pressing into a key level', zHar: 'volatility forecast', flow5s: 'buy/sell flow (5m)', flow15s: 'buy/sell flow (15m)', mom5s: 'momentum (5m)', mom15s: 'momentum (15m)', accels: 'acceleration', stretchs: 'stretch from 1h average', volRatio: 'volatility shift', zVol: 'volatility shift' };

// ---------------- render: header + hero (every second) ----------------
async function tick() {
  if (st.ticking) return; st.ticking = true;
  try { await tickInner(); } finally { st.ticking = false; }
}
async function tickInner() {
  const p = feeds.price(), now = Date.now(), w = windowOf(now);
  if (p) {
    const el = $('px'); el.textContent = usd(p.price);
    if (st.lastPx) { el.classList.toggle('tick-up', p.price > st.lastPx); el.classList.toggle('tick-down', p.price < st.lastPx); }
    st.lastPx = p.price;
    $('px-sub').innerHTML = PRICE_VENUES.map((v) => `<span><span class="dot ${feeds.status[v] || ''}"></span>${VENUE_NAMES[v]}</span>`).join(' ') + ` · spread across exchanges $${p.spread.toFixed(2)}`;
  }
  // window header
  $('win-label').textContent = `${et.format(w.open)} – ${et.format(w.close)} ET · ${etDay.format(w.open)}`;
  const left = Math.max(0, w.close - now), mm = Math.floor(left / 60e3), ss = Math.floor((left % 60e3) / 1000);
  $('countdown').textContent = `${mm}:${String(ss).padStart(2, '0')}`;
  $('countdown').classList.toggle('urgent', left < 60e3);

  const tg = await targetFor(w);
  $('target').textContent = tg?.value ? usd(tg.value) : '—';
  $('target-src').textContent = tg?.src === 'official' ? '✓ Kalshi official' : tg?.src === 'estimated' ? '≈ estimated' : tg?.src === 'rough' ? '≈ rough estimate' : '';
  $('target-src').className = 'src ' + (tg?.src === 'official' ? 'official' : 'est');
  if (p) {
    $('now').textContent = usd(p.price);
    if (tg?.value) { const d = p.price - tg.value; $('dist').innerHTML = `<span class="${d >= 0 ? 'up' : 'down'}">${d >= 0 ? '+' : '−'}${usd(Math.abs(d))} (${d >= 0 ? '+' : '−'}${Math.abs((d / tg.value) * 100).toFixed(3)}%) ${d >= 0 ? 'above' : 'below'}</span>`; }
  }
  const km = st.kalshi && st.kalshi.open === w.open ? st.kalshi : null;
  st.mid = km && km.yesBid != null && km.yesAsk != null && km.yesAsk > 0 && km.yesAsk - km.yesBid <= 0.2 ? (km.yesBid + km.yesAsk) / 2 : null;
  const L = p && tg?.value ? computeLean(w, p.price, tg.value) : null;
  // The lean is 100% our own model. Kalshi's price is only displayed for comparison, never used in the calculation.
  if (L) L.model = L.p;
  st.lean = L;
  if (L) {
    const up = L.p >= 0.5;
    $('lean').innerHTML = `<span class="${up ? 'up' : 'down'}">${up ? '▲ UP' : '▼ DOWN'} ${pct(up ? L.p : 1 - L.p)}</span>`;
    const strength = Math.abs(L.p - 0.5);
    $('lean-sub').innerHTML = (strength < 0.05 ? 'Toss-up' : strength < 0.15 ? 'Slight lean' : strength < 0.3 ? 'Leaning' : 'Strong lean') +
      (L.final ? ' · final minute: Kalshi is averaging the last 60s' : '');
    $('meter-fill').style.width = (L.p * 100).toFixed(1) + '%';
    $('p-up').textContent = pct(L.p); $('p-down').textContent = pct(1 - L.p);
    // why
    if (L.x) {
      const cs = contributions(K.windowModel, L.x).filter((c) => !['z', 'zHar', 'zBetween', 'zNet', 'zAt'].includes(c.feature) && LABELS[c.feature]).sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect)).slice(0, 3);
      const d = p.price - tg.value;
      $('why').innerHTML = `<span class="chip ${d >= 0 ? 'pos' : 'neg'}">price ${d >= 0 ? 'above' : 'below'} target by ${(Math.abs(Math.log(p.price / tg.value)) / (st.ctx.sigma * Math.sqrt(Math.max(L.tau - 2 / 3, 0.01)))).toFixed(2)}σ</span>` +
        cs.map((c) => `<span class="chip ${c.effect > 0.02 ? 'pos' : c.effect < -0.02 ? 'neg' : ''}">${LABELS[c.feature]} ${c.effect > 0.02 ? '▲' : c.effect < -0.02 ? '▼' : '·'}</span>`).join('') +
        levelChip(p.price) + `<span class="chip">volatility ${(st.ctx.sigma * Math.sqrt(525600) * 100).toFixed(0)}%/yr</span>`;
    } else $('why').innerHTML = '<span class="chip">Final minute: Kalshi is averaging the last 60 seconds now, so the odds are firming up</span>';
  }
  // Kalshi market price
  if (st.mid != null) {
    const mid = st.mid;
    $('kalshi-pct').innerHTML = mid >= 0.5 ? `▲ UP ${pct(mid, 0)}` : `▼ DOWN ${pct(1 - mid, 0)}`;
    $('kalshi-sub').textContent = `Yes ${Math.round(km.yesBid * 100)}¢/${Math.round(km.yesAsk * 100)}¢ · No ${Math.round((1 - km.yesAsk) * 100)}¢/${Math.round((1 - km.yesBid) * 100)}¢ · ${km.live ? '⚡ live stream' : ((Date.now() - km.at) / 1000).toFixed(1) + 's ago'}`;
    $('meter-kalshi').style.display = 'block'; $('meter-kalshi').style.left = `calc(${(mid * 100).toFixed(1)}% - 1px)`;
    const edge = L ? L.model - mid : null;
    $('kalshi-line').innerHTML = edge != null ? `blue mark = Kalshi · our lean ${edge >= 0 ? '+' : ''}${(edge * 100).toFixed(1)} pts vs Kalshi (Kalshi is never used in our lean)` : '';
  } else { $('kalshi-pct').textContent = '—'; $('kalshi-sub').textContent = relayBase() ? 'loading…' : 'connect relay below'; $('meter-kalshi').style.display = 'none'; $('kalshi-line').textContent = relayBase() ? 'Kalshi market: loading…' : 'Kalshi market: connect the relay below to show it'; }

  // forward test checkpoints
  if (L && tg?.value) {
    const e = Math.floor((now - w.open) / 60e3);
    if (F.CHECKPOINTS.includes(e)) F.record({ ticker: km?.ticker || 'est-' + w.open, open: w.open, close: w.close, e, p: +L.p.toFixed(4), model: +L.model.toFixed(4), mkt: st.mid != null ? +st.mid.toFixed(3) : null, target: tg.value, tsrc: tg.src });
  }
  if (L && tg?.value && p) checkSignal(w, now, L, p.price, tg, km);
  renderFlow();
}
setInterval(tick, 1000); tick();

// ---------------- signals ----------------
// 1) SETUPS: an A−, A or A+ trade (js/core/signals.js, Kalshi under 85¢) flashes the moment it appears
//    (strong triple flash), and again if its grade improves or after it disappears and returns (60s cooldown).
// 2) CHECK-INS: at minutes 0, 3, 6, 9 and 12 of every window, a soft flash for the side our lean favors,
//    with its grade if it qualifies (B− or better) or "no edge" otherwise.
st.sig = {};   // window open -> { list: [...], setup: {above, below}, checkins: {} , active }
const RANK = Object.fromEntries(TIERS.map((t, i) => [t, TIERS.length - i])), A_MINUS = RANK['A-'];
const CHECK_MINUTES = [0, 3, 6, 9, 12];
function checkSignal(w, now, L, S, tg, km) {
  const ws = (st.sig[w.open] ||= { list: [], setup: {}, checkins: {}, active: null });
  const e = Math.floor((now - w.open) / 60e3), c = st.ctx;
  const hasK = km && km.yesBid != null && km.yesAsk != null;
  const x = c && hasK ? { p: L.p, yesBid: km.yesBid, yesAsk: km.yesAsk, z: S - tg.value, f5: c.flow5, f15: c.flow15, m5: c.mom5, ac: c.accel, zn: L.zf ? L.zf.zNet : 0, e } : null;
  ws.active = null;
  // --- setups (A− or better) ---
  if (x && !L.final) {
    const g = bestSignal(x);
    if (g && RANK[g.tier] >= A_MINUS) {
      ws.active = { ...g, at: now };
      const k = g.up ? 'above' : 'below', s0 = (ws.setup[k] ||= { best: 0, live: false, lastAt: 0 });
      const isNew = !s0.live && now - s0.lastAt > 60e3, better = RANK[g.tier] > s0.best;
      if (isNew || better) {
        s0.best = Math.max(s0.best, RANK[g.tier]); s0.lastAt = now;
        const sig = { kind: 'setup', ...g, at: now, target: tg.value, ticker: km.ticker };
        ws.list.unshift(sig); fire(sig, true);
        F.record({ kind: 'signal', ticker: km.ticker, open: w.open, close: w.close, e: 'signal-' + now, side: k, tier: g.tier, cost: +g.cost.toFixed(3), fee: g.fee, p: +L.p.toFixed(4), target: tg.value });
      }
      s0.live = true;
    }
    for (const k of ['above', 'below']) if (ws.setup[k] && !(ws.active && (ws.active.up ? 'above' : 'below') === k)) ws.setup[k].live = false;
  }
  // --- 3-minute check-ins ---
  // wait (up to 45s into the minute) for Kalshi's price so the check-in can show it
  const waitForKalshi = relayBase() && !hasK && now - w.open - e * 60e3 < 45e3;
  if (CHECK_MINUTES.includes(e) && !ws.checkins[e] && now - w.open - e * 60e3 >= 2000 && !waitForKalshi) {
    const up = L.p >= 0.5, g = x ? gradeSide(x, up) : null;
    const cost = hasK ? (up ? km.yesAsk : 1 - km.yesBid) : null;
    const why = !hasK ? 'Kalshi price not connected' : cost >= 0.85 ? `Kalshi already charges ${Math.round(cost * 100)}¢` : g ? '' : 'our model does not beat Kalshi\'s price by 6¢+';
    const ci = { kind: 'checkin', minute: e, up, prob: up ? L.p : 1 - L.p, cost, tier: g?.tier || null, why, g, at: now, target: tg.value };
    ws.checkins[e] = ci; ws.list.unshift(ci); fire(ci, false);
    F.record({ kind: 'checkin', ticker: km?.ticker || 'est-' + w.open, open: w.open, close: w.close, e: 'checkin-' + e, side: up ? 'above' : 'below', tier: ci.tier, cost: cost != null ? +cost.toFixed(3) : null, p: +L.p.toFixed(4), target: tg.value });
  }
  renderSignal(w);
}
function fire(sig, strong) {
  if (sig.kind === 'setup') autoTrade(sig);
  const fl = $('flash'); fl.className = 'flash'; void fl.offsetWidth;
  fl.className = 'flash ' + (sig.up ? 'go-above' : 'go-below') + (strong ? '' : ' soft');
  drawMarkers();
}
function drawMarkers() {
  const ws = st.sig[windowOf().open];
  if (!lastBar || !ws) return series.setMarkers([]);
  const m = [...ws.list].reverse().map((s) => ({
    time: Math.min(Math.floor(s.at / tfMs) * tfMs / 1000, lastBar.t / 1000),
    position: s.up ? 'belowBar' : 'aboveBar', color: s.up ? '#22c55e' : '#ef4444',
    shape: s.kind === 'setup' ? (s.up ? 'arrowUp' : 'arrowDown') : 'circle',
    text: s.kind === 'setup' ? `${s.tier} ${s.up ? 'ABOVE' : 'BELOW'} ${Math.round(s.cost * 100)}¢` : `m${s.minute} ${s.up ? '▲' : '▼'}${s.tier ? ' ' + s.tier : ''}`,
  })).sort((a, b) => a.time - b.time);
  series.setMarkers(m);
}
const tierStats = (t) => SIG.tiers[t]?.newer || SIG.tiers[t]?.all;
function renderSignal(w) {
  const ws = st.sig[w.open], el = $('signal'), pop = $('chart-pop');
  if (!ws || !ws.list.length) { el.hidden = true; pop.hidden = true; return; }
  const setup = ws.active || ws.list.find((s) => s.kind === 'setup'), ci = ws.list.find((s) => s.kind === 'checkin');
  const tgt = usd(st.targets[w.open]?.value);
  let html = '';
  if (setup) {
    const live = setup === ws.active, ts = tierStats(setup.tier);
    html += `<div class="sig-row"><span class="big"><span class="tier">${setup.tier}</span> SETUP ${setup.up ? '▲' : '▼'} BID ${setup.up ? 'ABOVE' : 'BELOW'} ${tgt} · Kalshi ${Math.round(setup.cost * 100)}¢</span>
      <span class="small">${live ? 'live now' : 'fired ' + et.format(setup.at) + ' ET (no longer qualifies)'} · Kalshi charges ${Math.round(setup.cost * 100)}¢ for ${setup.up ? 'UP' : 'DOWN'}, our model gives ${pct(setup.prob, 0)} → +${(setup.edge * 100).toFixed(1)}¢ value after fees · ${setup.conf}/5 confluences: ${Object.entries(setup.checks).map(([k, v]) => (v ? '✓ ' : '✗ ') + k).join(', ')}<br>
      Past ${setup.tier} setups: won ${pct(ts.winRate, 0)}, avg ${ts.avgPnl >= 0 ? '+' : ''}${(ts.avgPnl * 100).toFixed(1)}¢ per $1 (n=${ts.n})</span></div>`;
  }
  if (ci) {
    const cs = SIG.checkins?.[ci.minute];
    html += `<div class="sig-row checkin ${ci.up ? 'up' : 'down'}"><span class="ci-title">⏱ Minute ${ci.minute} check-in: ${ci.up ? '▲ UP' : '▼ DOWN'} ${pct(ci.prob, 0)}${ci.cost != null ? ` · Kalshi ${Math.round(ci.cost * 100)}¢` : ''} · ${ci.tier ? `<b>grade ${ci.tier}</b>` : `<b>no edge</b> (${ci.why})`}</span>
      ${cs ? `<span class="small">At minute ${ci.minute} our lean has been right ${pct(cs.winRate, 0)} of the time${cs.avgCost != null ? `, but Kalshi usually prices it about the same (${Math.round(cs.avgCost * 100)}¢), so check-ins are a read on direction, not a trade on their own` : ''}.</span>` : ''}</div>`;
  }
  el.hidden = false; el.className = 'signal ' + ((setup || ci).up ? 'above' : 'below') + (setup && setup !== ws.active ? ' stale' : '');
  el.innerHTML = html;
  const top = setup && setup === ws.active ? setup : ci || setup;
  pop.hidden = false; pop.className = 'chart-pop ' + (top.up ? 'above' : 'below');
  pop.textContent = top.kind === 'setup' ? `${top.tier} SETUP · ${top.up ? '▲' : '▼'} BID ${top.up ? 'ABOVE' : 'BELOW'} @ ${Math.round(top.cost * 100)}¢` : `m${top.minute} check-in · ${top.up ? '▲ UP' : '▼ DOWN'} ${pct(top.prob, 0)} · ${top.tier || 'no edge'}`;
}
// test hook (verifies flashes and banners without waiting for live conditions)
window.__testSignal = (kind = 'setup', up = true, tier = 'A') => { const w = windowOf(), now = Date.now(); const ws = (st.sig[w.open] ||= { list: [], setup: {}, checkins: {}, active: null });
  const sig = kind === 'setup' ? { kind, up, tier, ticker: st.kalshi?.ticker, score: 5, edge: 0.1, prob: 0.6, cost: 0.5, fee: 0.02, conf: 4, checks: { 'Price vs target': true, '5m order flow': true, '15m order flow': true, '5m momentum': true, Acceleration: false }, at: now }
    : { kind, minute: 6, up, prob: 0.72, cost: 0.74, tier: null, why: 'our model does not beat Kalshi\'s price by 6¢+', at: now };
  ws.list.unshift(sig); if (kind === 'setup') ws.active = sig; fire(sig, kind === 'setup'); renderSignal(w); };
// clear markers when a new window starts
setInterval(() => { const w = windowOf(); if (st.markerWindow !== w.open) { st.markerWindow = w.open; drawMarkers(); } }, 1000);
setInterval(() => F.resolve((close) => avgSecs(close - 60e3, close)?.mean ?? null).then(renderRecord), 30e3);

// ---------------- auto-trading (local server only; all limits enforced by the server) ----------------
const AT = { token: null, status: null };
async function atCall(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Trade-Token': AT.token }, body: JSON.stringify(body || {}) });
  return r.json();
}
function renderAT() {
  const s = AT.status; if (!s || !s.tiers) return;
  $('autotrade').hidden = false;
  const btn = $('at-btn'), live = s.env === 'live';
  btn.textContent = `AUTO-TRADE: ${s.enabled ? 'ON' : 'OFF'}${live ? '' : ` (${s.env.toUpperCase()})`}`;
  btn.className = 'at-btn ' + (s.enabled ? 'on' : 'off') + (live ? ' live' : '');
  const last = s.recent?.[0];
  $('at-sub').innerHTML = (s.keyCheck ? `<span class="${s.keyCheck.ok ? 'up' : s.keyCheck.ok === false ? 'down' : ''}">${s.keyCheck.msg}</span><br>` : '') + `${s.tiers.join('/')} · auto-trades from minute ${s.minMinute} · ${s.minConfluences}/5+ confluences · $${s.maxDollarsPerTrade}/trade · stop at −$${s.dailyLossLimit}/day · today ${s.realizedToday >= 0 ? '+' : '−'}$${Math.abs(s.realizedToday).toFixed(2)}, at risk $${s.openRisk.toFixed(2)}` +
    (s.note ? `<br>${s.note}` : last ? `<br>last: ${last.side} ${last.filled}/${last.count} @ ${Math.round(last.price * 100)}¢ (${last.tier}) ${last.pnl != null ? (last.pnl >= 0 ? '+' : '−') + '$' + Math.abs(last.pnl).toFixed(2) : last.status}` : '');
}
async function autoTrade(sig) {
  if (!AT.status?.enabled || !AT.status.tiers.includes(sig.tier) || !sig.ticker) return;
  const r = await atCall('/trade/signal', { ticker: sig.ticker, side: sig.up ? 'above' : 'below', tier: sig.tier, cost: sig.cost, conf: sig.conf,
    conf5: Object.entries(sig.checks || {}).filter(([k, v]) => k !== 'Key levels' && v).length }).catch(() => null);
  if (r) { AT.status = r.status; sig.trade = r.placed ? r.trade : { status: r.why || r.trade?.status }; renderAT(); }
}
if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) (async () => {
  try {
    const t = await fetch('/trade/token').then((r) => (r.ok ? r.json() : null)); if (!t) return;
    AT.token = t.token; AT.status = await atCall('/trade/status'); renderAT();
    setInterval(async () => { AT.status = await atCall('/trade/status').catch(() => AT.status); renderAT(); }, 5000);
    $('at-btn').addEventListener('click', async () => {
      const on = !AT.status.enabled;
      if (on && AT.status.env === 'live' && !confirm(`Turn ON auto-trading with REAL money?\n\nGrades ${AT.status.tiers.join('/')} · up to $${AT.status.maxDollarsPerTrade} per trade · stops itself at −$${AT.status.dailyLossLimit} for the day.\nKeep this page open; it trades only while open.`)) return;
      try {
        const r = await atCall('/trade/toggle', { on });
        if (r && r.error) { $('at-sub').innerHTML = `couldn't switch: ${r.error}. Open the site at http://localhost:8000 (not a file or another address) and restart the server.`; return; }
        AT.status = r; renderAT();
        if (on && !r.enabled) $('at-sub').innerHTML += `<br><b>stayed OFF:</b> ${r.note || 'unknown reason'}`;
      } catch (e) { $('at-sub').innerHTML = `couldn't reach the local server (${e.message}). Is the PowerShell window still running?`; }
    });
  } catch {}
})();

// ---------------- key-level chip + chart zones ----------------
const tfName = (z) => [...z.tfs].sort((a, b) => b - a).map((t) => ({ 15: '15m', 60: '1h', 240: '4h' })[t]).join('+');
function levelChip(S) {
  const L = st.lean?.zf; if (!L || !st.zones) return '';
  const below = st.zones.filter((z) => z.mid < S).sort((a, b) => b.mid - a.mid)[0], above = st.zones.filter((z) => z.mid > S).sort((a, b) => a.mid - b.mid)[0];
  const net = L.zNet, cls = net > 0.3 ? 'pos' : net < -0.3 ? 'neg' : '';
  const part = (z, w) => (z ? `${w} ${usd(z.mid, 0)} (${tfName(z)})` : `no ${w}`);
  return `<span class="chip ${cls}" title="Swing levels from 15m, 1h and 4h charts; higher timeframes count more">key levels: ${part(below, 'support')} · ${part(above, 'resistance')} ${net > 0.3 ? '▲' : net < -0.3 ? '▼' : '·'}</span>`;
}
let zoneLines = [];
function drawZones() {
  zoneLines.forEach((l) => series.removePriceLine(l)); zoneLines = [];
  const S = st.lastPx || feeds.price()?.price; if (!S || !st.zones) return;
  const near = st.zones.filter((z) => Math.abs(z.mid / S - 1) < 0.015).sort((a, b) => b.strength - a.strength).slice(0, 6);
  for (const z of near) {
    const has4h = z.tfs.has(240), has1h = z.tfs.has(60);
    zoneLines.push(series.createPriceLine({ price: z.mid, color: has4h ? '#a855f7' : has1h ? '#3b82f6' : '#94a3b8', lineWidth: has4h ? 2 : 1, lineStyle: has4h || has1h ? 0 : 1, axisLabelVisible: has4h || has1h,
      title: `${z.mid < S ? 'S' : 'R'} ${tfName(z)}` }));
  }
}
setInterval(drawZones, 60e3);

// ---------------- track record ----------------
function renderRecord() {
  const s = K.summary, fw = F.stats();
  const days = Math.round((K.data.lastWindow - K.data.firstWindow) / 86400e3);
  let html = `<b>Backtest</b> (${K.data.windows.toLocaleString()} real Kalshi windows, ${days} days, out-of-sample): right <b>${pct(s.model.acc)}</b> of the time · Brier ${s.model.brier.toFixed(3)} (pure math ${s.pure.brier.toFixed(3)}, lower is better)`;
  if (s.vsMarket.n) html += `<br><b>Compared with Kalshi's own price</b> (${s.vsMarket.n.toLocaleString()} snapshots): our lean ${s.vsMarket.model.brier.toFixed(4)}, Kalshi ${s.vsMarket.market.brier.toFixed(4)} (Brier, lower is better). The lean never uses Kalshi's price.`;
  if (SIG) {
    const top = ['A+', 'A', 'A-'].map((t) => tierStats(t)).filter(Boolean), n = top.reduce((a, x) => a + x.n, 0);
    const win = top.reduce((a, x) => a + x.winRate * x.n, 0) / n, pnl = top.reduce((a, x) => a + x.avgPnl * x.n, 0) / n, cost = top.reduce((a, x) => a + x.avgCost * x.n, 0) / n;
    html += `<br><b>A− to A+ setups</b> (Kalshi under 85¢): on never-seen windows they won ${pct(win, 0)} at an average price of ${Math.round(cost * 100)}¢, avg +${(pnl * 100).toFixed(1)}¢ per $1 after fees (n=${n}; A+ ${(tierStats('A+').avgPnl * 100).toFixed(1)}¢, A ${(tierStats('A').avgPnl * 100).toFixed(1)}¢, A− ${(tierStats('A-').avgPnl * 100).toFixed(1)}¢). Not yet statistically proven. <b>3-minute check-ins</b> are a read on direction: right ${CHECK_MINUTES.map((m) => SIG.checkins?.[m] ? `m${m} ${pct(SIG.checkins[m].winRate, 0)}` : '').filter(Boolean).join(' · ')}, but usually already priced in by Kalshi.` +
      (fw.signals ? ` · <b>On this device</b>: ${fw.signals.n} setups, won ${pct(fw.signals.hit, 0)}, avg ${(fw.signals.avgPnl * 100).toFixed(1)}¢` : '') + (fw.checkins ? ` · ${fw.checkins.n} check-ins, right ${pct(fw.checkins.hit, 0)}` : '');
  }
  html += fw.model ? `<br><b>Forward test on this device</b>: ${fw.windows} windows · right ${pct(fw.model.acc)} · Brier ${fw.model.brier.toFixed(3)}` + (fw.vsMarket ? ` (Kalshi ${fw.vsMarket.market.brier.toFixed(3)})` : '') : '<br><b>Forward test on this device</b>: starts logging now. Results appear after the first windows settle.';
  $('record').innerHTML = html;
}
renderRecord();

// ---------------- 5m / 15m / 1h predictions ----------------
function renderPreds() {
  if (!st.ctx) return;
  const x = dirFeatures(st.ctx);
  for (const h of [5, 15, 60]) {
    const d = K.direction[h], p = modelProb(d.model, x), up = p >= 0.5;
    $('pred-' + h).innerHTML = `<div class="kicker">Next ${h === 60 ? '1 hour' : h + ' minutes'}</div>
      <div class="p ${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${pct(up ? p : 1 - p)} <span class="small muted">${up ? 'up' : 'down'}</span></div>
      <div class="bar"><span style="width:${(p * 100).toFixed(1)}%"></span></div>
      <div class="s">Chance BTC is higher ${h === 60 ? 'an hour' : h + ' min'} from now. Tested on the last 12 months: right ${pct(d.test.acc)} overall, ${pct(d.test.confident.acc)} when it leans 3+ pts.</div>`;
  }
}

// ---------------- order flow ----------------
// Live: the bar shows the last 60 seconds and redraws up to 4 times a second as trades arrive.
let flowQueued = false;
function queueFlow() { if (flowQueued) return; flowQueued = true; setTimeout(() => { flowQueued = false; renderFlow(); }, 250); }
function renderFlow() {
  const now = Date.now(), w = windowOf(now), from = now - 60e3;
  const f = flow.window(from, now), fw = flow.window(w.open, now);
  const share = f.total ? f.buy / f.total : 0.5;
  $('fb-buy').style.width = (share * 100).toFixed(2) + '%';
  $('fb-buy-l').textContent = `▲ Buyers ${pct(share)} · ${big(f.buy)}`;
  $('fb-sell-l').textContent = `${big(f.sell)} · ${pct(1 - share)} Sellers ▼`;
  const net = f.buy - f.sell;
  $('fb-note').innerHTML = `last 60s: net <b class="${net >= 0 ? 'up' : 'down'}">${net >= 0 ? '+' : '−'}${big(Math.abs(net))}</b> · this window: buyers ${pct(fw.share, 0)} (${fw.buy >= fw.sell ? '+' : '−'}${big(Math.abs(fw.buy - fw.sell))})`;
  $('fb-venues').innerHTML = FLOW_VENUES.map((v) => {
    const x = f.by[v], s = x && x.buy + x.sell ? x.buy / (x.buy + x.sell) : null, since = flow.firstLive[v];
    const partial = since && since > from + 5000 && !(st.backfilled?.[v] && st.backfilled[v] <= from + 5000);
    return `<span title="${partial ? 'counted since ' + new Date(since).toLocaleTimeString() : ''}"><span class="dot ${feeds.status[v] || ''}"></span>${VENUE_NAMES[v]} ${s == null ? '—' : pct(s, 0) + ' buy'}${partial ? '*' : ''}</span>`;
  }).join('') + '<span class="muted">* counted since you opened the page</span>';
}
// backfill the current window so the bar is complete from the start (Binance + Coinbase history APIs)
(async function backfill() {
  const w = windowOf(), loadT = Date.now(); st.backfilled = {};
  try {
    let start = w.open - 300e3;
    for (let k = 0; k < 40 && start < loadT; k++) {
      const r = await fetch(`https://data-api.binance.vision/api/v3/aggTrades?symbol=BTCUSDT&startTime=${start}&endTime=${loadT}&limit=1000`).then((r) => r.json());
      if (!r.length) break;
      for (const a of r) if (a.T < (flow.firstLive.binance || loadT)) flow.add({ venue: 'binance', t: a.T, price: +a.p, size: +a.q, usd: +a.p * +a.q, buy: !a.m, backfill: true });
      start = r[r.length - 1].T + 1;
      if (r.length < 1000) break;
    }
    st.backfilled.binance = w.open - 300e3;
  } catch (e) { console.warn('binance backfill', e); }
  try {
    let after = null, oldest = Infinity;
    for (let k = 0; k < 15 && oldest > w.open - 300e3; k++) {
      const r = await fetch(`https://api.exchange.coinbase.com/products/BTC-USD/trades?limit=1000${after ? '&after=' + after : ''}`).then((r) => r.json());
      if (!Array.isArray(r) || !r.length) break;
      for (const tr of r) {
        const t = Date.parse(tr.time); oldest = Math.min(oldest, t);
        // REST "side" is the maker side too: maker sell => taker buy
        if (t < (flow.firstLive.coinbase || loadT)) flow.add({ venue: 'coinbase', t, price: +tr.price, size: +tr.size, usd: +tr.price * +tr.size, buy: tr.side === 'sell', backfill: true });
      }
      after = r[r.length - 1].trade_id;
    }
    st.backfilled.coinbase = oldest;
  } catch (e) { console.warn('coinbase backfill', e); }
})();

// ---------------- chart ----------------
const chart = LightweightCharts.createChart($('chart'), {
  layout: { background: { color: '#11161f' }, textColor: '#8b94a7', fontFamily: 'ui-monospace, Menlo, monospace' },
  grid: { vertLines: { color: '#171d28' }, horzLines: { color: '#171d28' } },
  rightPriceScale: { borderColor: '#222a38' },
  timeScale: { borderColor: '#222a38', timeVisible: true, rightOffset: 6, tickMarkFormatter: (t) => et.format(t * 1000) },
  localization: { timeFormatter: (t) => `${etDay.format(t * 1000)} ${et.format(t * 1000)} ET` },
  crosshair: { mode: 0 }, autoSize: true,
});
const series = chart.addCandlestickSeries({ upColor: '#22c55e', downColor: '#ef4444', borderVisible: false, wickUpColor: '#22c55e', wickDownColor: '#ef4444', priceFormat: { type: 'price', precision: 0, minMove: 1 } });
let targetLine = null, lastBar = null, tfMs = 15 * 60e3;
async function loadChart() {
  const c = await chartCandles(st.tf);
  tfMs = { '1m': 1, '3m': 3, '7m': 7, '15m': 15, '1h': 60, '4h': 240 }[st.tf] * 60e3;
  series.setData(c.map((k) => ({ time: k.t / 1000, open: k.o, high: k.h, low: k.l, close: k.c })));
  lastBar = c.length ? { ...c[c.length - 1] } : null;
  drawMarkers();
  chart.timeScale().setVisibleLogicalRange({ from: c.length - 120, to: c.length + 4 });
}
function liveCandle(price, t) {
  if (!lastBar) return;
  const b = Math.floor(t / tfMs) * tfMs;
  if (b > lastBar.t) lastBar = { t: b, o: price, h: price, l: price, c: price };
  else if (b === lastBar.t) { lastBar.h = Math.max(lastBar.h, price); lastBar.l = Math.min(lastBar.l, price); lastBar.c = price; }
  else return;
  series.update({ time: lastBar.t / 1000, open: lastBar.o, high: lastBar.h, low: lastBar.l, close: lastBar.c });
}
setInterval(() => {
  const tg = st.targets[windowOf().open];
  if (tg?.value && (!targetLine || targetLine.options().price !== tg.value)) {
    if (targetLine) series.removePriceLine(targetLine);
    targetLine = series.createPriceLine({ price: tg.value, color: '#f7931a', lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: 'Kalshi target' });
  }
}, 1000);
$('tf').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; st.tf = b.dataset.tf; document.querySelectorAll('#tf button').forEach((x) => x.classList.toggle('active', x === b)); loadChart(); });
loadChart(); setInterval(loadChart, 5 * 60e3);

// ---------------- TradingView cross-check quote ----------------
(function tradingView() {
  const wrap = $('tv-wrap');
  wrap.innerHTML = '<div class="tradingview-widget-container"><div class="tradingview-widget-container__widget"></div></div>';
  const s = document.createElement('script');
  s.src = 'https://s3.tradingview.com/external-embedding/embed-widget-single-quote.js'; s.async = true;
  s.textContent = JSON.stringify({ symbol: 'COINBASE:BTCUSD', width: '100%', isTransparent: false, colorTheme: 'dark', locale: 'en' });
  wrap.firstChild.appendChild(s);
})();

// ---------------- relay settings ----------------
function renderRelayStatus() {
  const el = $('relay-status');
  if (!relayBase()) { el.innerHTML = '<span style="color:#eab308">● not connected (target estimated)</span>'; return; }
  el.innerHTML = st.kalshiErr ? `<span class="down">● relay error: ${st.kalshiErr}</span>` : '<span class="up">● connected to Kalshi</span>';
}
$('relay').value = (() => { try { return localStorage.getItem('kalshiRelay') || relayBase(); } catch { return relayBase(); } })();
$('relay-save').addEventListener('click', () => { setRelay($('relay').value); pollKalshi(); });

// ---------------- how it works ----------------
(function about() {
  const s = K.summary, d = K.direction;
  const rows = K.byMinute.filter((r) => [0, 3, 7, 10, 12, 14].includes(r.elapsed)).map((r) => `<tr><td>${r.minutesLeft} min left</td><td>${pct(r.model.acc)}</td><td>${r.model.brier.toFixed(3)}</td><td>${r.pure.brier.toFixed(3)}</td><td>${r.vsMarket ? r.vsMarket.market.brier.toFixed(3) : '—'}</td></tr>`).join('');
  $('about').innerHTML = `
  <p><b>1. Price.</b> Kalshi settles on CF Benchmarks' BRTI, an index of USD exchanges. The site rebuilds it live from the median of Coinbase, Kraken, Bitstamp and Gemini. Checked against Kalshi's official target for a real window, it was off by $0.18.</p>
  <p><b>The lean uses only our own data and math: live exchange prices, order flow and the model below. Kalshi's price is never an input.</b></p>
  <p><b>2. Target.</b> The average BRTI price over the 60 seconds before the window opened. It's taken straight from Kalshi when the relay is connected; otherwise it's computed the same way from the live feeds.</p>
  <p><b>3. The math.</b> Price is modeled as Brownian motion. Kalshi settles on the <i>average</i> of the last 60 seconds, so the variance of the final value seen τ minutes out is <code>σ²(τ − 2/3)</code> (an integral of the Brownian covariance over the averaging minute). That gives the pure-math chance <code>Φ(ln(S/K) / σ√(τ − 2/3))</code>. Volatility σ is a blend of a 20-minute exponentially weighted estimate and the 24-hour level, plus a <b>HAR-RV forecast</b> (Corsi 2009) of the next 15 minutes built from 15-minute, 1-hour, 4-hour and 24-hour realized volatility and time-of-day effects.</p>
  <p><b>4. Calibration.</b> A logistic model adds buy/sell order flow, momentum, acceleration (derivatives of smoothed price), mean-reversion stretch and volatility shifts, fitted on ${K.data.windows.toLocaleString()} real Kalshi windows and tested week by week on windows it had never seen.</p>
  <table><tr><th>Snapshot</th><th>Right</th><th>Brier model</th><th>Brier pure math</th><th>Brier Kalshi price</th></tr>${rows}</table>
  <p><b>Where each kind of math is used in the lean</b></p>
  <ul>
    <li><b>Calc 1:</b> momentum = 1st derivative and acceleration = 2nd derivative of smoothed log price (model inputs).</li>
    <li><b>Calc 3:</b> the settlement-averaging variance <code>σ²(τ − 2/3)</code> is a double integral of Brownian covariance over Kalshi's 60-second window; the model is fitted with Newton's method using the multivariable gradient and Hessian.</li>
    <li><b>Linear algebra:</b> each Newton step solves <code>H·Δw = ∇</code> with a Cholesky decomposition; the HAR volatility forecast is least squares via <code>(XᵀX)β = Xᵀy</code>; the final score is a dot product <code>w·x</code>.</li>
    <li><b>Differential equations:</b> price follows the stochastic differential equation <code>d ln S = μdt + σdW</code>, and the probability formula is its solution; EWMA volatility solves a first-order linear difference equation.</li>
    <li><b>Statistics:</b> logistic calibration, Brier score, paired t-tests and walk-forward validation on real Kalshi windows.</li>
  </ul>
  <p><b>Key levels (support / resistance):</b> swing highs and lows from the 15-minute, 1-hour and 4-hour charts, counted only once confirmed and dropped once a candle closes through them. Higher timeframes weigh more (15m = 1, 1h = 2, 4h = 3), and levels within 0.1% merge into zones. They feed the lean (zones between price and target, support vs resistance nearby, pressing into a zone) and are the 6th confluence in signal grades. In the walk-forward test they were neutral for accuracy (74.46% with or without), so they are included without making the lean worse.</p>
  <p><b>Tested and rejected</b> (no reliable out-of-sample gain): trade intensity (Hawkes-style), Kyle's lambda, VPIN, ETH lead-lag, 4h/24h trend regime, time of day, gradient-boosted trees (they overfit and did worse in every test week), and the ICT confluences on 1m and 5m charts: liquidity sweeps (made it worse), FVG/iFVG, order blocks, fib OTE, SMT, BOS/CHoCH, CRT and a combined confluence score; an Ornstein–Uhlenbeck mean-reversion drift (differential equation) and a Kalman-filter trend (linear algebra), which duplicated the existing stretch and momentum inputs. An earlier single-timeframe version of key levels (5m swings, previous day/4h highs and lows, round numbers, 24h volume POC) made the lean slightly worse, which is why the 15m/1h/4h zone version above is used instead. Recent 30–60 minute support/resistance (30m/60m highs and lows, unbroken 1-minute swings from the last hour, position in the recent range) was tested separately too: no reliable gain (best t = −0.40, 5 of 8 weeks), because the stretch-from-1h-average and momentum inputs already carry that information. EMA signals (9/21 cross, price vs 21 EMA, 21/50 trend, on 1m and 5m charts) were also tested: no meaningful gain (best: +0.02 points accuracy, t = −0.82), since EMAs are smoothed momentum the model already measures. Order-book imbalance can't be backtested on free data.</p>
  <p><b>5. Forward test.</b> Your browser logs the lean at minutes 1, 5, 10 and 14 of every window and scores it against the official result after settlement.</p>
  <p><b>6. Next 5m / 15m / 1h.</b> Separate models trained on two years of 1-minute data. Tested on the last 12 months they're right ${pct(d[5].test.acc)}, ${pct(d[15].test.acc)} and ${pct(d[60].test.acc)} of the time. Short-term direction is close to a coin flip, so treat these as a mild tilt.</p>
  <p class="muted small">Out-of-sample overall: model Brier ${s.model.brier.toFixed(4)}, pure math ${s.pure.brier.toFixed(4)}${s.vsMarket.n ? `, Kalshi market ${s.vsMarket.market.brier.toFixed(4)}` : ''}. Model data updated ${new Date(K.generated).toLocaleString()}.</p>`;
})();

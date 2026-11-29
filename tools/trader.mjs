// Auto-trader for Kalshi KXBTC15M — runs ONLY inside the local dev server on your own computer.
// The web page can only ASK for a trade; every rule below is enforced here, and none can be changed from the page.
//
// Config: ~/.kalshi/trading.json  (never inside the project)
//   { "env": "demo" | "live", "keyId": "...", "keyFile": "~/.kalshi/trading-demo.pem",
//     "tiers": ["A+","A"], "maxDollarsPerTrade": 5, "dailyLossLimit": 5, "maxTradesPerWindow": 2 }
// Trade log: ~/.kalshi/trades-<env>.json
//
// Safety rules (server-side):
//  - Starts OFF every time the server starts. On/off and trade requests need the per-session token AND must come
//    from this page's origin (blocks other websites and DNS-rebinding tricks).
//  - Only the configured grades; Kalshi price for the side must be under 85¢ and no worse than the signal's price + 1¢,
//    re-checked by the server against Kalshi right before ordering.
//  - Immediate-or-cancel limit orders only: fills at that price or better, or cancels. Nothing is left resting.
//  - Only from minute 8 of the window (minMinute) and with at least 3 of the 5 core confluences agreeing (minConfluences).
//    These apply to automatic orders only; the website's flashes and check-ins are unaffected.
//  - Max dollars per trade, max trades per window, at least 60 seconds left in the window.
//  - Daily loss limit counts realized losses PLUS the full cost of unsettled trades; reaching it switches trading off.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sign, KEY_DIR } from './kalshi-auth.mjs';
import { kalshiFee } from '../js/core/kalshi-model.js';

// paper = fake money, no key: real Kalshi prices + results from the public API (same markets the page shows),
// fills simulated at Kalshi's current ask. Default when trading.json is missing.
const BASES = { paper: 'https://api.elections.kalshi.com', demo: 'https://external-api.demo.kalshi.co', live: 'https://external-api.kalshi.com' };
const API = '/trade-api/v2';
const expand = (p) => (p && p.startsWith('~') ? path.join(process.env.HOME || process.env.USERPROFILE || '', p.slice(1)) : p);

export function loadTradingConfig(file = path.join(KEY_DIR, 'trading.json')) {
  const c = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { env: 'paper' };
  if (!['paper', 'demo', 'live'].includes(c.env)) throw new Error('trading.json: env must be "paper", "demo" or "live"');
  const key = c.env === 'paper' ? null : crypto.createPrivateKey(fs.readFileSync(expand(c.keyFile), 'utf8'));
  return {
    env: c.env, cred: key && { id: c.keyId, key, type: key.asymmetricKeyType },
    tiers: c.tiers || ['A+', 'A'], maxDollarsPerTrade: +(c.maxDollarsPerTrade ?? 5), dailyLossLimit: +(c.dailyLossLimit ?? 5),
    maxTradesPerWindow: +(c.maxTradesPerWindow ?? 2), maxPrice: 0.85, minSecondsLeft: 60,
    minMinute: +(c.minMinute ?? 8), minConfluences: +(c.minConfluences ?? 3),
    base: c.baseUrl || BASES[c.env], logFile: path.join(KEY_DIR, `trades-${c.env}.json`),
  };
}

export class Trader {
  constructor(cfg, { log = console.log, fetchImpl = fetch } = {}) {
    this.cfg = cfg; this.log = log; this.fetch = fetchImpl;
    this.enabled = false;                                     // always OFF at start
    this.token = crypto.randomBytes(24).toString('hex');      // per-session secret for the page
    this.trades = fs.existsSync(cfg.logFile) ? JSON.parse(fs.readFileSync(cfg.logFile, 'utf8')) : [];
    this.busy = false; this.note = '';
    setInterval(() => this.settle().catch(() => {}), 30e3);
    this.keyCheck = { ok: null, msg: 'checking key…' };
    this.verify(); setInterval(() => this.verify(), 10 * 60e3);
  }
  // read-only login check: proves Kalshi accepts the key (never trades)
  async verify() {
    try {
      if (this.cfg.env === 'paper') {   // no key: just confirm Kalshi's public market data is reachable
        const r = await this.fetch(this.cfg.base + API + '/exchange/status');
        this.keyCheck = r.ok ? { ok: true, msg: 'paper mode ✓ · fake money, live Kalshi prices (no key needed)' } : { ok: false, msg: `Kalshi public data unavailable (${r.status})` };
        return this.log('Kalshi paper: ' + this.keyCheck.msg);
      }
      const r = await this.api('GET', '/portfolio/balance');
      if (r.ok) {
        const bal = r.j.balance_dollars != null ? +r.j.balance_dollars : r.j.balance / 100;
        this.keyCheck = { ok: true, msg: `key verified ✓ · ${this.cfg.env} balance $${bal.toFixed(2)}` };
      } else this.keyCheck = { ok: false, msg: `Kalshi rejected the key (${r.status} ${r.j.error?.details || r.j.error?.code || ''}). Check keyId in trading.json and that the key is from the ${this.cfg.env} site.` };
    } catch (e) { this.keyCheck = { ok: false, msg: 'could not reach Kalshi: ' + e.message }; }
    this.log('Kalshi ' + this.cfg.env + ': ' + this.keyCheck.msg);
  }
  save() { fs.mkdirSync(path.dirname(this.cfg.logFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(this.cfg.logFile, JSON.stringify(this.trades, null, 1), { mode: 0o600 }); }
  today() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }
  // realized P&L today and the money still at risk in unsettled trades
  risk() {
    const t = this.trades.filter((x) => x.day === this.today() && x.filled > 0);
    const realized = t.filter((x) => x.pnl != null).reduce((a, x) => a + x.pnl, 0);
    const open = t.filter((x) => x.pnl == null).reduce((a, x) => a + x.cost, 0);
    return { realized, open, worstCase: realized - open };
  }
  status() {
    const r = this.risk();
    return { enabled: this.enabled, env: this.cfg.env, tiers: this.cfg.tiers, maxDollarsPerTrade: this.cfg.maxDollarsPerTrade, dailyLossLimit: this.cfg.dailyLossLimit,
      minMinute: this.cfg.minMinute, minConfluences: this.cfg.minConfluences, keyCheck: this.keyCheck,
      realizedToday: +r.realized.toFixed(2), openRisk: +r.open.toFixed(2), note: this.note,
      recent: this.trades.slice(-8).reverse().map(({ at, ticker, side, tier, count, filled, price, cost, pnl, status }) => ({ at, ticker, side, tier, count, filled, price, cost, pnl, status })) };
  }
  // the stop is hit once realized losses leave less than 50¢ of room under the daily limit
  stopHit() { return this.cfg.dailyLossLimit + this.risk().realized < 0.5; }
  setEnabled(on) {
    if (on && this.keyCheck?.ok === false) { this.note = 'cannot turn on: ' + this.keyCheck.msg; return this.status(); }
    if (on && this.stopHit()) { this.note = `daily loss limit reached ($${(-this.risk().realized).toFixed(2)} lost today); resets tomorrow`; return this.status(); }
    this.enabled = !!on; this.note = on ? '' : 'turned off'; this.log(`auto-trading ${on ? 'ON' : 'OFF'} (${this.cfg.env})`);
    return this.status();
  }
  async api(method, p, body) {
    if (this.cfg.env === 'paper') {   // simulated immediate-or-cancel order: fills in full at the re-checked Kalshi price
      if (method !== 'POST' || p !== '/portfolio/events/orders') return { ok: false, status: 400, j: {} };
      return { ok: true, status: 201, j: { order_id: 'paper-' + crypto.randomUUID(), fill_count: body.count, average_fill_price: body.price } };
    }
    const r = await this.fetch(this.cfg.base + API + p, { method, headers: { 'Content-Type': 'application/json', ...sign(this.cfg.cred, method, API + p) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, j };
  }
  async quote(ticker) {
    const r = await this.fetch(`${this.cfg.base}${API}/markets/${ticker}`); const m = (await r.json()).market;
    return { yesBid: +m.yes_bid_dollars, yesAsk: +m.yes_ask_dollars, open: Date.parse(m.open_time), close: Date.parse(m.close_time), status: m.status };
  }

  // A trade request from the page: { ticker, side: 'above'|'below', tier, cost }
  async request(sig) {
    const no = (why) => { this.note = why; return { placed: false, why }; };
    if (!this.enabled) return no('auto-trading is off');
    if (this.busy) return no('another order is in progress');
    if (!this.cfg.tiers.includes(sig.tier)) return no(`grade ${sig.tier} is not in your auto-trade list`);
    // counted on the 5 core confluences (price vs target, 5m flow, 15m flow, 5m momentum, acceleration)
    if (!(+sig.conf5 >= this.cfg.minConfluences)) return no(`only ${+sig.conf5 || 0} of 5 confluences agree (need ${this.cfg.minConfluences}+)`);
    if (!/^KXBTC15M-[A-Z0-9-]+$/.test(sig.ticker || '') || !['above', 'below'].includes(sig.side)) return no('bad request');
    this.busy = true;
    try {
      const q = await this.quote(sig.ticker);
      if (q.status !== 'active' && q.status !== 'open') return no('market not open');
      if (q.close - Date.now() < this.cfg.minSecondsLeft * 1000) return no('less than 60s left in the window');
      const elapsed = (Date.now() - (Number.isFinite(q.open) ? q.open : q.close - 15 * 60e3)) / 60e3;
      if (elapsed < this.cfg.minMinute) return no(`only ${elapsed.toFixed(1)} min into the window (auto-trades start at minute ${this.cfg.minMinute})`);
      const up = sig.side === 'above', price = up ? q.yesAsk : 1 - q.yesBid;            // what we'd pay per contract
      if (!(price > 0.03 && price < this.cfg.maxPrice)) return no(`Kalshi price ${Math.round(price * 100)}¢ is outside 3–85¢`);
      if (price > (+sig.cost || 0) + 0.01) return no(`price moved to ${Math.round(price * 100)}¢ (signal was ${Math.round(sig.cost * 100)}¢)`);
      const inWindow = this.trades.filter((x) => x.ticker === sig.ticker && x.filled > 0).length;
      if (inWindow >= this.cfg.maxTradesPerWindow) return no('max trades for this window reached');
      const fee = kalshiFee(price), perContract = price + fee;
      const room = this.cfg.dailyLossLimit + this.risk().worstCase;                       // money left before the daily stop
      const count = Math.floor(Math.min(this.cfg.maxDollarsPerTrade, room) / perContract);
      if (count < 1) {
        const r = this.risk();
        return no(`no room under your $${this.cfg.dailyLossLimit} daily loss limit right now ($${Math.max(0, -r.realized).toFixed(2)} lost, $${r.open.toFixed(2)} still at risk); waiting for trades to settle`);
      }
      // immediate-or-cancel limit order; buying NO = selling YES at (1 − price)
      const order = { ticker: sig.ticker, side: up ? 'bid' : 'ask', count: count.toFixed(2), price: (up ? price : 1 - price).toFixed(4),
        time_in_force: 'immediate_or_cancel', self_trade_prevention_type: 'taker_at_cross', reduce_only: false, client_order_id: 'btcedge-' + crypto.randomUUID() };
      const r = await this.api('POST', '/portfolio/events/orders', order);
      const filled = r.ok ? +(r.j.fill_count || 0) : 0, avg = r.j.average_fill_price != null ? +r.j.average_fill_price : null;
      const paid = filled ? (up ? avg ?? price : 1 - (avg ?? (1 - price))) : price;
      const rec = { at: Date.now(), day: this.today(), env: this.cfg.env, ticker: sig.ticker, side: sig.side, tier: sig.tier, count, filled, price: +paid.toFixed(4),
        cost: +(filled * (paid + kalshiFee(paid))).toFixed(4), pnl: null, status: r.ok ? (filled ? 'filled' : 'not filled') : 'rejected ' + r.status + ' ' + (r.j.error?.code || '') + (r.j.error?.code === 'insufficient_shard_balance' ? ' (your Kalshi cash is on a different exchange shard than this market; move it on kalshi.com, or set "env": "paper" in ~/.kalshi/trading.json)' : ''), orderId: r.j.order_id || null, clientId: order.client_order_id };
      this.trades.push(rec); this.save();
      this.log(`order ${rec.status}: ${sig.side} ${sig.ticker} ${filled}/${count} @ ${Math.round(paid * 100)}¢ (${sig.tier}, ${this.cfg.env})`);
      this.note = rec.status;
      return { placed: r.ok && filled > 0, trade: rec };
    } catch (e) { return no('error: ' + e.message); } finally { this.busy = false; }
  }

  // settle finished trades from Kalshi's public market result; switch off if the daily limit is hit
  async settle() {
    let changed = false;
    for (const t of this.trades.filter((x) => x.filled > 0 && x.pnl == null)) {
      const r = await this.fetch(`${this.cfg.base}${API}/markets/${t.ticker}`).then((x) => x.json()).catch(() => null);
      const res = r?.market?.result; if (res !== 'yes' && res !== 'no') continue;
      const won = (res === 'yes') === (t.side === 'above');
      t.pnl = +((won ? t.filled : 0) - t.cost).toFixed(4); t.result = res; changed = true;
    }
    if (changed) this.save();
    if (this.enabled && this.stopHit()) { this.enabled = false; this.note = 'daily loss limit reached; auto-trading switched off until you turn it on tomorrow'; this.log(this.note); }
  }
}

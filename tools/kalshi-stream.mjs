// Live Kalshi prices for the current KXBTC15M market via Kalshi's authenticated WebSocket
// (orderbook_delta channel: a snapshot, then every single change). Runs inside the local dev server only.
// Best Yes bid = highest Yes price level; best Yes ask = $1 − highest No price level.
import { sign } from './kalshi-auth.mjs';

const WS_URL = 'wss://api.elections.kalshi.com/trade-api/ws/v2', WS_PATH = '/trade-api/ws/v2';
const REST = 'https://api.elections.kalshi.com/trade-api/v2';

export class KalshiStream {
  constructor(cred, onQuote, log = console.log) {
    this.cred = cred; this.onQuote = onQuote; this.log = log;
    this.books = new Map();        // ticker -> { yes: Map(price->size), no: Map(price->size) }
    this.status = 'starting'; this.ticker = null; this.lastSeq = null; this.sid = null; this.attempt = 0; this.msgId = 1;
  }
  start() { this.connect(); this.timer = setInterval(() => this.followWindow().catch(() => {}), 1000); }
  stop() { clearInterval(this.timer); this.stopped = true; try { this.ws.close(); } catch {} }

  connect() {
    if (this.stopped) return;
    this.status = 'connecting';
    const headers = sign(this.cred, 'GET', WS_PATH);
    this.ws = new WebSocket(WS_URL, { headers });
    this.ws.onopen = () => { this.status = 'live'; this.attempt = 0; this.sid = null; this.lastSeq = null; this.subscribed = new Set(); this.log('Kalshi live stream connected'); this.followWindow(true).catch(() => {}); };
    this.ws.onmessage = (e) => this.handle(JSON.parse(e.data));
    this.ws.onerror = () => {};
    this.ws.onclose = (e) => {
      this.status = this.attempt > 3 ? 'failed' : 'reconnecting';
      if (this.attempt === 3) this.log('Kalshi live stream: login keeps failing. Check the key ID / key file in ~/.kalshi/ (the site falls back to fast polling meanwhile).');
      if (!this.stopped) setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.attempt++));
    };
  }
  send(obj) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ id: this.msgId++, ...obj })); }

  // keep the subscription on the market of the window that is open right now
  async followWindow(force = false) {
    const now = Date.now();
    if (!force && this.ticker && this.close > now) return;
    const r = await fetch(`${REST}/markets?series_ticker=KXBTC15M&status=open&limit=20`).then((x) => x.json());
    const m = (r.markets || []).find((x) => Date.parse(x.open_time) <= now && now < Date.parse(x.close_time));
    if (!m) return;
    this.close = Date.parse(m.close_time);
    if (m.ticker === this.ticker && !force) return;
    this.ticker = m.ticker;
    if (!this.subscribed?.has(m.ticker)) {
      this.subscribed?.add(m.ticker);
      this.send({ cmd: 'subscribe', params: { channels: ['orderbook_delta'], market_tickers: [m.ticker] } });
    }
  }

  handle(d) {
    if (d.type === 'subscribed') { this.sid = d.msg?.sid ?? this.sid; return; }
    if (d.type === 'error') { this.log('Kalshi stream error', d.msg?.code, d.msg?.msg); return; }
    if (d.type !== 'orderbook_snapshot' && d.type !== 'orderbook_delta') return;
    // sequence check: on a gap, ask for a fresh snapshot
    if (d.seq != null) {
      if (this.lastSeq != null && d.seq !== this.lastSeq + 1 && this.ticker) this.send({ cmd: 'update_subscription', params: { sids: [d.sid], market_tickers: [this.ticker], action: 'get_snapshot' } });
      this.lastSeq = d.seq;
    }
    const m = d.msg, t = m.market_ticker;
    if (d.type === 'orderbook_snapshot') {
      const lv = (a) => new Map((a || []).map(([p, q]) => [p, +q]));
      this.books.set(t, { yes: lv(m.yes_dollars_fp), no: lv(m.no_dollars_fp) });
    } else {
      const b = this.books.get(t); if (!b) return;
      const side = m.side === 'yes' ? b.yes : b.no, q = (side.get(m.price_dollars) || 0) + +m.delta_fp;
      if (q > 1e-9) side.set(m.price_dollars, q); else side.delete(m.price_dollars);
    }
    if (t === this.ticker) this.emit(t, m.ts_ms || Date.now());
  }
  emit(t, ts) {
    const b = this.books.get(t), best = (mp) => { let x = null; for (const [p, q] of mp) if (q > 0 && (x == null || +p > x)) x = +p; return x; };
    const yb = best(b.yes), nb = best(b.no);
    const q = { ticker: t, yesBid: yb ?? 0, yesAsk: nb != null ? Math.round((1 - nb) * 10000) / 10000 : null, at: Date.now(), exchangeTs: ts };
    if (this.last && this.last.yesBid === q.yesBid && this.last.yesAsk === q.yesAsk && this.last.ticker === q.ticker) return;
    this.last = q; this.onQuote(q);
  }
}

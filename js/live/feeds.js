// Live BTC price + order flow from exchange WebSockets (works in browsers and Node 22+).
//
// PRICE: Kalshi settles on CF Benchmarks' BRTI, a USD index built from USD spot exchanges.
//        We mirror it with the MEDIAN of the live bid/ask midpoints on Coinbase, Kraken, Bitstamp and Gemini.
//        (Binance trades BTC/USDT, which sits at a premium to USD, so it is NOT used for price.)
// FLOW:  every trade on those exchanges plus Binance, classified by which side was the aggressor
//        (the taker). Taker buy = buyers paying the ask = buying pressure.

export const PRICE_VENUES = ['coinbase', 'kraken', 'bitstamp', 'gemini'];
export const FLOW_VENUES = ['coinbase', 'kraken', 'bitstamp', 'gemini', 'binance'];
export const VENUE_NAMES = { coinbase: 'Coinbase', kraken: 'Kraken', bitstamp: 'Bitstamp', gemini: 'Gemini', binance: 'Binance' };

const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export class LiveFeeds {
  constructor({ onTrade, onQuote, staleMs = 15000 } = {}) {
    this.onTrade = onTrade || (() => {});
    this.onQuote = onQuote || (() => {});
    this.staleMs = staleMs;
    this.q = {};          // venue -> { bid, ask, t }
    this.status = {};     // venue -> 'connecting' | 'live' | 'down'
    this.sockets = {};
    this.lastMsg = {};
    this.stopped = false;
  }

  start() {
    this._open('coinbase', 'wss://ws-feed.exchange.coinbase.com',
      [{ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['ticker', 'matches'] }], (m) => {
        if (m.type === 'ticker') this._quote('coinbase', +m.best_bid, +m.best_ask, Date.parse(m.time) || Date.now());
        // "side" on Coinbase is the MAKER's side: maker sell => the taker bought
        else if (m.type === 'match') this._trade('coinbase', Date.parse(m.time), +m.price, +m.size, m.side === 'sell');
      });
    this._open('kraken', 'wss://ws.kraken.com/v2', [
      { method: 'subscribe', params: { channel: 'ticker', symbol: ['BTC/USD'], event_trigger: 'bbo' } },
      { method: 'subscribe', params: { channel: 'trade', symbol: ['BTC/USD'], snapshot: false } },
    ], (m) => {
      if (m.channel === 'ticker' && m.data) for (const d of m.data) this._quote('kraken', +d.bid, +d.ask, Date.now());
      // Kraken reports the TAKER's side directly
      if (m.channel === 'trade' && m.type === 'update') for (const d of m.data) this._trade('kraken', Date.parse(d.timestamp), +d.price, +d.qty, d.side === 'buy');
    });
    this._open('bitstamp', 'wss://ws.bitstamp.net', [
      { event: 'bts:subscribe', data: { channel: 'live_trades_btcusd' } },
      { event: 'bts:subscribe', data: { channel: 'order_book_btcusd' } },
    ], (m) => {
      if (m.event === 'data' && m.channel === 'order_book_btcusd' && m.data.bids?.length) this._quote('bitstamp', +m.data.bids[0][0], +m.data.asks[0][0], +m.data.microtimestamp / 1000);
      // Bitstamp "type": 0 = buy, 1 = sell, from the taker's point of view
      if (m.event === 'trade' && m.channel === 'live_trades_btcusd') this._trade('bitstamp', +m.data.microtimestamp / 1000, +m.data.price, +m.data.amount, m.data.type === 0);
    });
    this._open('gemini', 'wss://api.gemini.com/v1/marketdata/BTCUSD?trades=true&top_of_book=true&bids=true&offers=true', [], (m) => {
      if (!m.events) return;
      for (const e of m.events) {
        if (e.type === 'change') {
          const cur = this.q.gemini || {};
          if (e.side === 'bid') cur.bid = +e.price; else cur.ask = +e.price;
          if (cur.bid && cur.ask) this._quote('gemini', cur.bid, cur.ask, m.timestampms || Date.now()); else this.q.gemini = cur;
        }
        // Gemini gives the MAKER side: maker on the ask => taker bought
        if (e.type === 'trade') this._trade('gemini', m.timestampms || Date.now(), +e.price, +e.amount, e.makerSide === 'ask');
      }
    });
    this._open('binance', 'wss://data-stream.binance.vision/ws/btcusdt@aggTrade', [], (m) => {
      // m = true means the buyer was the maker => the taker SOLD
      if (m.e === 'aggTrade') this._trade('binance', m.T, +m.p, +m.q, !m.m);
    });
    this._watchdog = setInterval(() => {
      const now = Date.now();
      for (const v of Object.keys(this.sockets)) if (now - (this.lastMsg[v] || now) > 30000) { try { this.sockets[v].close(); } catch {} }
    }, 10000);
  }

  stop() { this.stopped = true; clearInterval(this._watchdog); for (const s of Object.values(this.sockets)) try { s.close(); } catch {} }

  _open(venue, url, subs, handler, attempt = 0) {
    if (this.stopped) return;
    this.status[venue] = 'connecting';
    let ws;
    try { ws = new WebSocket(url); } catch { this.status[venue] = 'down'; return; }
    this.sockets[venue] = ws;
    ws.onopen = () => { attempt = 0; this.lastMsg[venue] = Date.now(); for (const s of subs) ws.send(JSON.stringify(s)); };
    ws.onmessage = (e) => {
      this.lastMsg[venue] = Date.now(); this.status[venue] = 'live';
      let m; try { m = JSON.parse(e.data); } catch { return; }
      try { handler(m); } catch (err) { /* ignore malformed message */ }
    };
    ws.onclose = () => {
      this.status[venue] = 'down';
      if (!this.stopped) setTimeout(() => this._open(venue, url, subs, handler, attempt + 1), Math.min(30000, 1000 * 2 ** attempt));
    };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }
  _quote(venue, bid, ask, t) {
    if (!(bid > 0 && ask > 0 && ask >= bid)) return;
    this.q[venue] = { bid, ask, t: Math.min(t || Date.now(), Date.now()), seen: Date.now() };
    this.onQuote(venue, this.q[venue]);
  }
  _trade(venue, t, price, size, buy) {
    if (!(price > 0 && size > 0)) return;
    this.onTrade({ venue, t: Number.isFinite(t) ? t : Date.now(), price, size, usd: price * size, buy });
  }

  // Composite USD price = median of fresh mids on the USD venues
  price() {
    const now = Date.now(), mids = [], used = [];
    for (const v of PRICE_VENUES) {
      const q = this.q[v];
      if (q && now - q.seen < this.staleMs) { mids.push((q.bid + q.ask) / 2); used.push(v); }
    }
    if (!mids.length) return null;
    return { price: median(mids), venues: used, spread: Math.max(...mids) - Math.min(...mids), mids: Object.fromEntries(used.map((v, i) => [v, mids[i]])) };
  }
}

// Rolling order-flow book-keeping in 1-second buckets (light enough to keep hours of data)
export class FlowTracker {
  constructor(keepMs = 2 * 3600e3) { this.b = new Map(); this.keepMs = keepMs; this.firstLive = {}; }
  add(tr) {
    const s = Math.floor(tr.t / 1000);
    let x = this.b.get(s);
    if (!x) { x = { buy: 0, sell: 0, by: {} }; this.b.set(s, x); }
    if (tr.buy) x.buy += tr.usd; else x.sell += tr.usd;
    const v = (x.by[tr.venue] ||= { buy: 0, sell: 0 });
    if (tr.buy) v.buy += tr.usd; else v.sell += tr.usd;
    if (!tr.backfill && !this.firstLive[tr.venue]) this.firstLive[tr.venue] = tr.t;
    if (this.b.size % 500 === 0) this.prune();
  }
  prune() { const cut = Math.floor((Date.now() - this.keepMs) / 1000); for (const k of this.b.keys()) if (k < cut) this.b.delete(k); }
  // totals between two times (ms)
  window(from, to = Date.now()) {
    const a = Math.floor(from / 1000), z = Math.floor(to / 1000);
    let buy = 0, sell = 0; const by = {};
    for (const [s, x] of this.b) {
      if (s < a || s > z) continue;
      buy += x.buy; sell += x.sell;
      for (const [v, y] of Object.entries(x.by)) { const t = (by[v] ||= { buy: 0, sell: 0 }); t.buy += y.buy; t.sell += y.sell; }
    }
    return { buy, sell, total: buy + sell, share: buy + sell ? buy / (buy + sell) : 0.5, imbalance: buy + sell ? (buy - sell) / (buy + sell) : 0, by };
  }
}

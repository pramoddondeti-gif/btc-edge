// Kalshi KXBTC15M client (through the relay) + helpers for the current 15-minute window.
export const WINDOW_MS = 15 * 60e3;
export const windowOf = (t = Date.now()) => { const open = Math.floor(t / WINDOW_MS) * WINDOW_MS; return { open, close: open + WINDOW_MS }; };

// Your Cloudflare relay (worker/kalshi-relay.js). Used automatically on the hosted site, so no setup per browser.
export const DEFAULT_RELAY = 'https://kalshi-relay.pramoddondeti.workers.dev';

export function relayBase() {
  let r = '';
  try { r = new URLSearchParams(location.search).get('relay') || localStorage.getItem('kalshiRelay') || ''; } catch {}
  if (!r) r = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? location.origin + '/kalshi' : DEFAULT_RELAY;   // dev server has its own relay
  return r.replace(/\/+$/, '');
}
export function setRelay(url) { try { localStorage.setItem('kalshiRelay', url.trim()); } catch {} }

async function get(path) {
  const base = relayBase();
  if (!base) throw new Error('no relay');
  const r = await fetch(base + path, { cache: 'no-store' });
  if (!r.ok) throw new Error('Kalshi ' + r.status);
  return r.json();
}
const num = (x) => (x == null || x === '' ? null : +x);

// The market for the window that is open right now
export async function currentMarket(now = Date.now()) {
  const j = await get('/trade-api/v2/markets?series_ticker=KXBTC15M&status=open&limit=20');
  const ms = (j.markets || []).map((m) => ({
    ticker: m.ticker, open: Date.parse(m.open_time), close: Date.parse(m.close_time),
    target: num(m.floor_strike), yesBid: num(m.yes_bid_dollars), yesAsk: num(m.yes_ask_dollars),
    last: num(m.last_price_dollars), volume: num(m.volume_fp), status: m.status,
  }));
  return ms.find((m) => m.open <= now && now < m.close) || null;
}
// Fast path: one market's live quote (~45ms; the list endpoint is ~8x slower)
export async function quote(ticker) {
  const m = (await get('/trade-api/v2/markets/' + ticker)).market;
  return { ticker: m.ticker, open: Date.parse(m.open_time), close: Date.parse(m.close_time), target: num(m.floor_strike),
    yesBid: num(m.yes_bid_dollars), yesAsk: num(m.yes_ask_dollars), last: num(m.last_price_dollars), volume: num(m.volume_fp), status: m.status, at: Date.now() };
}
export async function market(ticker) {
  const j = await get('/trade-api/v2/markets/' + ticker);
  const m = j.market;
  return { ticker: m.ticker, status: m.status, result: m.result, settle: num(m.expiration_value), target: num(m.floor_strike) };
}

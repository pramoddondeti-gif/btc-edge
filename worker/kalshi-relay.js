// Kalshi relay — a Cloudflare Worker (free tier is plenty).
// Kalshi's API rejects requests coming from web pages, so the site asks this relay instead.
// It ONLY forwards read-only (GET) public market-data requests for the KXBTC15M series, and adds CORS.
// No keys, no accounts, no trading.
//
// Deploy: dash.cloudflare.com -> Workers & Pages -> Create -> Worker -> paste this file -> Deploy.
// Then paste the worker URL (https://<name>.<you>.workers.dev) into the site's "Kalshi relay" box.

const UPSTREAM = 'https://api.elections.kalshi.com';
const ALLOWED = [
  /^\/trade-api\/v2\/markets$/,                                         // list (series_ticker=KXBTC15M required)
  /^\/trade-api\/v2\/markets\/KXBTC15M-[A-Z0-9-]+$/,                    // one market
  /^\/trade-api\/v2\/markets\/KXBTC15M-[A-Z0-9-]+\/orderbook$/,          // its order book
  /^\/trade-api\/v2\/series\/KXBTC15M\/markets\/KXBTC15M-[A-Z0-9-]+\/candlesticks$/,
];
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Max-Age': '86400' };

export async function handle(request) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: CORS });
  const url = new URL(request.url);
  const p = url.pathname.replace(/\/+$/, '');
  if (!ALLOWED.some((re) => re.test(p))) return new Response('Not allowed', { status: 403, headers: CORS });
  if (p.endsWith('/markets') && url.searchParams.get('series_ticker') !== 'KXBTC15M') return new Response('Only KXBTC15M', { status: 403, headers: CORS });
  const r = await fetch(UPSTREAM + p + url.search, { headers: { Accept: 'application/json' } });
  const h = new Headers(CORS);
  h.set('Content-Type', 'application/json');
  h.set('Cache-Control', 'no-store');
  return new Response(r.body, { status: r.status, headers: h });
}

export default { fetch: handle };

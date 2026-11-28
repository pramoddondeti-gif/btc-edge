// Local server: serves the site, runs the Kalshi relay at /kalshi/*, and (if you have a read-only Kalshi
// API key in ~/.kalshi/) streams live Kalshi prices to the page at /kalshi-live.
// Listens on 127.0.0.1 only, so no other device on your network can reach it.
// Your key is read from ~/.kalshi/ (or KALSHI_KEY_ID + KALSHI_KEY_FILE); it is only used to sign Kalshi's login
// and is never sent to the web page, never logged and never written into this project.
// Usage: node tools/dev-server.mjs [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from '../worker/kalshi-relay.js';
import { loadCredentials } from './kalshi-auth.mjs';
import { KalshiStream } from './kalshi-stream.mjs';
import { loadTradingConfig, Trader } from './trader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');const PORT = +(process.argv[2] || 8000), HOST = '127.0.0.1';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

// ---- optional live Kalshi stream ----
const clients = new Set();
let stream = null, lastQuote = null, keyNote = 'no key (using fast polling)';
try {
  const cred = loadCredentials();
  if (cred) {
    if (cred.file.startsWith(ROOT)) console.warn('WARNING: your Kalshi key file is inside the project folder. Move it to ~/.kalshi/ so it can never be committed.');
    stream = new KalshiStream(cred, (q) => { lastQuote = q; const s = `data: ${JSON.stringify(q)}\n\n`; for (const c of clients) c.write(s); });
    stream.start();
    keyNote = `key ${cred.id.slice(0, 6)}… (${cred.type})`;
  }
} catch (e) { keyNote = 'key error: ' + e.message; }

// ---- optional auto-trader (only if ~/.kalshi/trading.json exists); always starts OFF ----
let trader = null, tradeNote = 'not set up';
try {
  const cfg = loadTradingConfig();
  if (cfg) { trader = new Trader(cfg); tradeNote = `${cfg.env.toUpperCase()} · starts OFF · grades ${cfg.tiers.join('/')} · minute ${cfg.minMinute}+ · ${cfg.minConfluences}/5+ confluences · $${cfg.maxDollarsPerTrade}/trade · $${cfg.dailyLossLimit}/day stop`; }
} catch (e) { tradeNote = 'config error: ' + e.message; }

const LOCAL_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const LOCAL_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const readBody = (req) => new Promise((ok) => {
  let b = '';
  req.on('data', (c) => { b += c; if (b.length > 4096) b = '{}'; });
  req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch { ok({}); } });
});
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  try {
    // every request must be addressed to this computer by name (defeats DNS-rebinding attacks)
    if (!LOCAL_HOSTS.has(req.headers.host)) { res.writeHead(421); return res.end('wrong host'); }
    if (req.url.startsWith('/trade/')) {
      if (!trader) return json(res, 404, { error: 'auto-trading not set up' });
      // the token can be read only by a page served from this computer (no CORS headers are ever sent)
      if (req.url === '/trade/token' && req.method === 'GET') return json(res, 200, { token: trader.token });
      if (req.method !== 'POST' || !LOCAL_ORIGINS.has(req.headers.origin) || req.headers['x-trade-token'] !== trader.token) return json(res, 403, { error: 'forbidden' });
      const body = await readBody(req);
      if (req.url === '/trade/status') return json(res, 200, trader.status());
      if (req.url === '/trade/toggle') return json(res, 200, trader.setEnabled(!!body.on));
      if (req.url === '/trade/signal') { const r = await trader.request(body); return json(res, 200, { ...r, status: trader.status() }); }
      return json(res, 404, { error: 'unknown' });
    }
    if (req.url === '/kalshi-live') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: status\ndata: ${JSON.stringify({ enabled: !!stream, status: stream?.status || 'off' })}\n\n`);
      if (lastQuote) res.write(`data: ${JSON.stringify(lastQuote)}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(`event: status\ndata: ${JSON.stringify({ enabled: !!stream, status: stream?.status || 'off' })}\n\n`), 5000);
      req.on('close', () => { clients.delete(res); clearInterval(ping); });
      return;
    }
    if (req.url.startsWith('/kalshi/')) {
      const r = await handle(new Request('http://relay' + req.url.slice('/kalshi'.length), { method: req.method }));
      res.writeHead(r.status, Object.fromEntries(r.headers));
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    let f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (!f.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  } catch (e) { res.writeHead(502); res.end(String(e)); }
}).listen(PORT, HOST, () => console.log(`BTC Edge on http://localhost:${PORT}  (Kalshi relay at /kalshi · live Kalshi: ${keyNote} · auto-trading: ${tradeNote})`));

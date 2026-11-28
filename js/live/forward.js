// Forward test: the site records its own live predictions at fixed checkpoints in every window,
// then scores them against the official Kalshi result once the window settles.
// Stored in this browser only (localStorage).
import { market } from './kalshi.js';

const KEY = 'btcedge.forward.v1';
export const CHECKPOINTS = [1, 5, 10, 14];   // minutes elapsed in the window

function load() { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } }
function save(a) { try { localStorage.setItem(KEY, JSON.stringify(a.slice(-3000))); } catch {} }

export function record(entry) {
  const a = load();
  if (a.some((x) => x.ticker === entry.ticker && x.e === entry.e)) return;
  a.push(entry); save(a);
}

// Resolve finished windows: official Kalshi result when the relay works, otherwise our own price average
export async function resolve(ownSettle) {
  const a = load(); let changed = false;
  const pending = [...new Set(a.filter((x) => x.y == null && Date.now() > x.close + 90e3).map((x) => x.ticker))].slice(0, 5);
  for (const t of pending) {
    let y = null, source = null;
    try { const m = await market(t); if (m.result === 'yes' || m.result === 'no') { y = m.result === 'yes' ? 1 : 0; source = 'kalshi'; } } catch {}
    if (y == null) {
      const any = a.find((x) => x.ticker === t), est = ownSettle(any.close);
      if (est != null && any.target) { y = est >= any.target ? 1 : 0; source = 'estimated'; }
      else if (Date.now() > any.close + 3600e3) { y = -1; source = 'unknown'; }
    }
    if (y != null) { a.forEach((x) => { if (x.ticker === t) { x.y = y; x.src = source; } }); changed = true; }
  }
  if (changed) save(a);
}

export function stats() {
  const all = load().filter((x) => x.y === 0 || x.y === 1);
  const sigs = all.filter((x) => x.kind === 'signal'), cis = all.filter((x) => x.kind === 'checkin'), done = all.filter((x) => !x.kind);
  const sc = (rows, k) => rows.length ? { n: rows.length, acc: rows.filter((r) => (r[k] >= 0.5) === (r.y === 1)).length / rows.length, brier: rows.reduce((s, r) => s + (r[k] - r.y) ** 2, 0) / rows.length } : null;
  const withMkt = done.filter((x) => x.mkt != null);
  const won = (x) => (x.side === 'above') === (x.y === 1);
  const signals = sigs.length ? { n: sigs.length, hit: sigs.filter(won).length / sigs.length,
    avgPnl: sigs.reduce((a, x) => a + (won(x) ? 1 : 0) - (x.cost ?? 0) - (x.fee ?? 0), 0) / sigs.length } : null;
  const checkins = cis.length ? { n: cis.length, hit: cis.filter(won).length / cis.length } : null;
  return { signals, checkins, windows: new Set(done.map((x) => x.ticker)).size, model: sc(done, 'p'), vsMarket: withMkt.length ? { model: sc(withMkt, 'p'), market: sc(withMkt, 'mkt') } : null };
}

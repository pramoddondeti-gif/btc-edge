// Creates a TRADING-ONLY Kalshi API key (scopes: read + write::trade → can read prices and place/cancel orders,
// but can NOT withdraw, transfer money or create other keys), saves it privately in ~/.kalshi/, and writes
// ~/.kalshi/trading.json with your auto-trading limits. Uses a temporary full-access key ONE time; delete that key after.
//
// Usage:
//   node tools/make-trading-key.mjs demo <temp-key-id> <temp-private-key-file>     (Kalshi demo, fake money; do this first)
//   node tools/make-trading-key.mjs live <temp-key-id> <temp-private-key-file>     (real money)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sign, KEY_DIR } from './kalshi-auth.mjs';

const [env, id, file] = process.argv.slice(2);
const BASES = { demo: 'https://external-api.demo.kalshi.co', live: 'https://external-api.kalshi.com' };
if (!BASES[env] || !id || !file) { console.log('Usage: node tools/make-trading-key.mjs <demo|live> <temp-key-id> <temp-private-key-file>'); process.exit(1); }
const home = process.env.HOME || process.env.USERPROFILE || '';
const key = crypto.createPrivateKey(fs.readFileSync(file.replace(/^~/, home), 'utf8'));
const cred = { id, key, type: key.asymmetricKeyType };
const urlPath = '/trade-api/v2/api_keys/generate';
const r = await fetch(BASES[env] + urlPath, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...sign(cred, 'POST', urlPath) },
  body: JSON.stringify({ name: `btc-edge trading (${env})`, key_type: 'ed25519', scopes: ['read', 'write::trade'] }),
});
const j = await r.json().catch(() => ({}));
if (!r.ok) { console.log('Kalshi refused:', r.status, j.error?.code || '', j.error?.details || j.error?.message || ''); process.exit(1); }
fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
const pem = path.join(KEY_DIR, `trading-${env}.pem`);
fs.writeFileSync(pem, j.private_key, { mode: 0o600 });
const cfgFile = path.join(KEY_DIR, 'trading.json');
const prev = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
const cfg = { tiers: ['A+', 'A'], maxDollarsPerTrade: 5, dailyLossLimit: 5, maxTradesPerWindow: 2, minMinute: 8, minConfluences: 3, ...prev, env, keyId: j.api_key_id, keyFile: pem };
fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });
console.log(`Created trading key ${j.api_key_id} on Kalshi ${env.toUpperCase()} (read + trade only; cannot withdraw or transfer).`);
console.log(`Saved privately in ${KEY_DIR}. Limits: grades ${cfg.tiers.join('/')} · $${cfg.maxDollarsPerTrade} per trade · $${cfg.dailyLossLimit} daily loss stop.`);
console.log('NOW: delete the temporary full-access key on Kalshi (Account → API Keys) and delete its file.');

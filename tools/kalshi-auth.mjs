// Kalshi API key loading + request signing (local server only; never used in the browser).
// Spec (docs.kalshi.com/getting_started/api_keys): headers KALSHI-ACCESS-KEY / -TIMESTAMP (ms) / -SIGNATURE,
// signature = base64( sign( timestamp + METHOD + path-without-query ) )
//   Ed25519 keys: Ed25519 over the text.  RSA keys: RSA-PSS, SHA-256, MGF1-SHA-256, salt length = digest length.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const KEY_DIR = path.join(os.homedir(), '.kalshi');
const expand = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

// Credentials come from (1) env vars KALSHI_KEY_ID + KALSHI_KEY_FILE, or (2) ~/.kalshi/readonly.json
export function loadCredentials() {
  let id = process.env.KALSHI_KEY_ID, file = expand(process.env.KALSHI_KEY_FILE);
  const cfg = path.join(KEY_DIR, 'readonly.json');
  if ((!id || !file) && fs.existsSync(cfg)) { const c = JSON.parse(fs.readFileSync(cfg, 'utf8')); id = c.keyId; file = expand(c.keyFile); }
  if (!id || !file) return null;
  if (!fs.existsSync(file)) throw new Error(`Kalshi key file not found: ${file}`);
  const key = crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
  return { id, key, type: key.asymmetricKeyType, file };
}

export function sign(cred, method, urlPath, ts = Date.now()) {
  const text = String(ts) + method.toUpperCase() + urlPath.split('?')[0];
  const sig = cred.type === 'ed25519'
    ? crypto.sign(null, Buffer.from(text), cred.key)
    : crypto.sign('sha256', Buffer.from(text), { key: cred.key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST });
  return { 'KALSHI-ACCESS-KEY': cred.id, 'KALSHI-ACCESS-TIMESTAMP': String(ts), 'KALSHI-ACCESS-SIGNATURE': sig.toString('base64') };
}

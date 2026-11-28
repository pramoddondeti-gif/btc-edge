// Creates a READ-ONLY Kalshi API key (cannot trade, cancel or move money) and saves it privately
// in ~/.kalshi/ on this computer. Uses a temporary full-access key ONE time, then you delete that key.
//
// Usage:
//   node tools/make-readonly-key.mjs <full-access-key-id> <path-to-full-access-private-key-file>
//
// Result: ~/.kalshi/readonly.pem (private key, readable only by you) and ~/.kalshi/readonly.json (key ID + file path).
// Nothing is printed except the new key ID; the private key is never shown or sent anywhere except Kalshi's reply to you.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sign, KEY_DIR } from './kalshi-auth.mjs';

const [id, file] = process.argv.slice(2);
if (!id || !file) { console.log('Usage: node tools/make-readonly-key.mjs <full-access-key-id> <private-key-file>'); process.exit(1); }
const key = crypto.createPrivateKey(fs.readFileSync(file.replace(/^~/, process.env.HOME || ''), 'utf8'));
const cred = { id, key, type: key.asymmetricKeyType };
const urlPath = '/trade-api/v2/api_keys/generate';
const r = await fetch('https://api.elections.kalshi.com' + urlPath, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...sign(cred, 'POST', urlPath) },
  body: JSON.stringify({ name: 'btc-edge read-only', key_type: 'ed25519', scopes: ['read'] }),
});
const j = await r.json().catch(() => ({}));
if (!r.ok) { console.log('Kalshi refused:', r.status, j.error?.code || '', j.error?.details || j.error?.message || ''); process.exit(1); }
fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
const pem = path.join(KEY_DIR, 'readonly.pem');
fs.writeFileSync(pem, j.private_key, { mode: 0o600 });
fs.writeFileSync(path.join(KEY_DIR, 'readonly.json'), JSON.stringify({ keyId: j.api_key_id, keyFile: pem }, null, 2), { mode: 0o600 });
console.log('Created read-only Kalshi key', j.api_key_id);
console.log('Saved privately in', KEY_DIR, '(only your user account can read it).');
console.log('NOW: delete the temporary full-access key on kalshi.com (Account → API Keys) and delete its file.');

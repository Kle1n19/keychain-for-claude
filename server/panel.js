'use strict';
// The same keys screen, shown as a panel inside the Claude chat (MCP Apps).
// Panel messages pass through the Claude app, so they arrive encrypted to a key that only
// this computer holds. They also carry a token that is in the panel's page and not in the chat.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./core');
const win = require('./window');

const URI = 'ui://claude-keys/panel.html';
const MIME = 'text/html;profile=mcp-app';
const keyFile = path.join(core.configDir, 'panel.key');
const SPKI = Buffer.from('302a300506032b656e032100', 'hex'); // x25519 public key header
const used = new Set();
let id = null;

function identity() {
  if (id) return id;
  let saved;
  try { saved = JSON.parse(fs.readFileSync(keyFile, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    saved = { key: crypto.generateKeyPairSync('x25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), token: crypto.randomBytes(24).toString('base64') };
    fs.mkdirSync(core.configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyFile, JSON.stringify(saved), { mode: 0o600 });
  }
  const priv = crypto.createPrivateKey(saved.key);
  const pub = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).subarray(SPKI.length);
  id = { priv, pub, token: saved.token };
  return id;
}

function page() {
  const { pub, token } = identity();
  const bundle = fs.readFileSync(path.join(__dirname, 'panel.bundle.js'), 'utf8').replace(/<\/(script)/gi, '<\\/$1');
  const cfg = JSON.stringify({ pub: pub.toString('base64'), token });
  return win.html.replace('<!--PANEL-->', () => `<script>window.KEYS_CFG=${cfg}</script><script>${bundle}</script>`);
}

function unseal(sealed) {
  const bad = new Error('This tool is only for the keys panel. Use open_keys instead.');
  if (typeof sealed !== 'string' || sealed.length > 40000) throw bad;
  let msg;
  const [epk, ct] = sealed.split('.').map((s) => Buffer.from(s, 'base64'));
  try {
    const { priv, pub } = identity();
    const shared = crypto.diffieHellman({ privateKey: priv, publicKey: crypto.createPublicKey({ key: Buffer.concat([SPKI, epk]), format: 'der', type: 'spki' }) });
    const key = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([epk, pub]), 'claude-keys-panel', 32));
    const d = crypto.createDecipheriv('chacha20-poly1305', key, Buffer.alloc(12), { authTagLength: 16 });
    d.setAuthTag(ct.subarray(-16));
    msg = JSON.parse(Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]).toString('utf8'));
  } catch { throw bad; }
  const a = Buffer.from(String(msg.token)), b = Buffer.from(identity().token);
  const once = epk.toString('base64');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || used.has(once)) throw bad;
  used.add(once);
  return msg;
}

let lastCall = 0;
// The panel asks for its data as soon as it loads, so a call after `since` means it is on screen.
async function visible(since, ms = 4000) {
  while (Date.now() - since < ms && lastCall < since) await new Promise((r) => { setTimeout(r, 100); });
  return lastCall >= since;
}
async function call(sealed) {
  const { action, body } = unseal(sealed);
  lastCall = Date.now();
  return JSON.stringify(await win.dispatch(action, body || {}));
}

module.exports = { URI, MIME, page, call, visible };

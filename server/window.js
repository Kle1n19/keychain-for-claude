'use strict';
// The keys window, used when the chat panel can't be shown: a page served on 127.0.0.1 only and opened in the user's browser.
// Its one-time code is never given to Claude, so Claude can't approve anything itself.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const core = require('./core');

const IDLE_MS = 10 * 60e3;
const PENDING_MS = 30 * 60e3;
const codes = new Map(); // one-time code -> expiry
const sessions = new Map(); // session -> last user action
const pending = new Map(); // id -> { id, items, created, status }
let server = null;
let port = 0;

const token = () => randomBytes(24).toString('base64url');
const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');

async function start() {
  if (server) return;
  const s = http.createServer(onRequest);
  await new Promise((ok, bad) => { s.once('error', bad); s.listen(0, '127.0.0.1', ok); });
  server = s;
  port = s.address().port;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, t] of sessions) if (now - t > IDLE_MS) sessions.delete(k);
  for (const [k, t] of codes) if (now > t) codes.delete(k);
  for (const [k, p] of pending) if (now - p.created > PENDING_MS) pending.delete(k);
  if (server && !sessions.size && !codes.size) { server.close(); server.closeAllConnections(); server = null; }
}, 15000).unref();

async function open() {
  await start();
  const code = token();
  codes.set(code, Date.now() + 2 * 60e3);
  const r = await core.run(core.isMac ? 'open' : 'xdg-open', [`http://127.0.0.1:${port}/#${code}`], { timeout: 8000 });
  // Some openers stay running while the browser does, so a timeout is not a failure.
  if (r.missing || (r.code !== 0 && r.code !== null)) { codes.delete(code); throw new Error(`Could not open a browser window on the computer: ${(r.missing ? 'xdg-open is not installed' : r.err.split(code).join('***').slice(0, 300)) || `exit code ${r.code}`}`); }
}

function ask(items) {
  const sig = (l) => l.map((i) => `${i.key}|${i.vm}|${i.target}`).sort().join();
  for (const p of pending.values()) if (p.status === 'waiting' && sig(p.items) === sig(items)) return p;
  const p = { id: token(), items, created: Date.now(), status: 'waiting' };
  pending.set(p.id, p);
  return p;
}

const actions = {
  async state() {
    const targets = {};
    const d = core.describe();
    await Promise.all(d.machines.map(async (m) => { targets[m] = await core.target(m).catch(() => 'unknown to SSH'); }));
    return { ...d, targets, cli: core.cliState(), problem: await core.keychainProblem(),
      pending: [...pending.values()].filter((p) => p.status === 'waiting').map(({ id, items }) => ({ id, items })) };
  },
  async save({ name, value }) { await core.addKey(name, value); },
  async remove({ name }) { await core.deleteKey(name); },
  async allow({ key, vm, on }) {
    if (!on) return core.revoke(key, vm);
    core.requireKnown(key, vm);
    const t = await core.target(vm);
    await core.testVm(vm);
    core.grant(key, vm, t, 'always');
  },
  async decide({ id, scope, picks }) {
    const p = pending.get(id);
    if (!p || p.status !== 'waiting') throw new Error('This request has expired');
    if (scope === 'deny') { p.status = 'denied'; return; }
    if (!['once', 'session', 'always'].includes(scope)) throw new Error('Unknown choice');
    const chosen = p.items.filter((_, i) => Array.isArray(picks) && picks.includes(i));
    if (!chosen.length) throw new Error('Tick at least one row, or choose Deny');
    for (const i of chosen) core.grant(i.key, i.vm, i.target, scope);
    p.status = 'approved';
  },
  async cli() { core.installCli(); },
};

function onRequest(req, res) {
  const headers = {
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  };
  const reply = (status, body) => { res.writeHead(status, { ...headers, 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const self = `127.0.0.1:${port}`;
  if (req.headers.host !== self) return reply(403, { error: 'Forbidden' });
  if (req.method === 'GET' && req.url === '/') { res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html); }
  if (req.method !== 'POST' || !req.url.startsWith('/api/')) return reply(404, { error: 'Not found' });
  if (req.headers.origin !== `http://${self}` || req.headers['content-type'] !== 'application/json') return reply(403, { error: 'Forbidden' });
  let raw = '';
  req.on('data', (d) => { raw += d; if (raw.length > 32768) req.destroy(); });
  req.on('end', async () => {
    try {
      const body = JSON.parse(raw || '{}');
      const name = req.url.slice(5);
      if (name === 'session') {
        const until = codes.get(body.code);
        codes.delete(body.code);
        if (!until || until < Date.now()) return reply(401, { error: 'expired' });
        const s = token();
        sessions.set(s, Date.now());
        return reply(200, { session: s });
      }
      const s = req.headers['x-keys-session'];
      if (!sessions.has(s)) return reply(401, { error: 'expired' });
      if (!Object.hasOwn(actions, name)) return reply(404, { error: 'Not found' });
      if (name !== 'state') sessions.set(s, Date.now());
      return reply(200, await dispatch(name, body));
    } catch (e) {
      return reply(400, { error: e.message });
    }
  });
}

async function dispatch(name, body) {
  if (!Object.hasOwn(actions, name)) throw new Error('Not found');
  return (await actions[name](body)) || {};
}

module.exports = { open, ask, dispatch, html };

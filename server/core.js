'use strict';
// Storage, rules and SSH. Key values live only in the system keychain;
// state.json holds names, machines and approvals, never values.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const VM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Names that would change how programs run instead of just carrying a key.
const RESERVED_RE = /^(PATH|HOME|SHELL|USER|IFS|ENV|BASH_ENV|PS[0-9]|PROMPT_COMMAND|LD_.*|DYLD_.*|PYTHON.*|PERL.*|RUBY.*|NODE_.*|GIT_.*|SSH_.*|.*_PROXY|.*_proxy)$/;
const SESSION_MS = 8 * 3600e3;
const ONCE_MS = 10 * 60e3;
const SERVICE = 'claude-keys';
const isMac = process.platform === 'darwin';

const configDir = isMac
  ? path.join(os.homedir(), 'Library', 'Application Support', 'claude-keys')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude-keys');
const stateFile = path.join(configDir, 'state.json');

// The Claude app starts extensions with a nearly empty environment. The browser, the
// keychain and ssh-agent need these values, so take them from the user's login session.
const SESSION_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'SSH_AUTH_SOCK'];
let envReady = null;
async function prepareEnv() {
  if (process.platform !== 'linux') return;
  const dir = `/run/user/${process.getuid()}`;
  // The app can pass "disabled:". A browser started with that can't be reached by later opens.
  if ((process.env.DBUS_SESSION_BUS_ADDRESS || '').startsWith('disabled')) delete process.env.DBUS_SESSION_BUS_ADDRESS;
  if (!process.env.XDG_RUNTIME_DIR && fs.existsSync(dir)) process.env.XDG_RUNTIME_DIR = dir;
  const r = await exec('systemctl', ['--user', 'show-environment'], { timeout: 5000 });
  for (const line of r.out.split('\n')) {
    const i = line.indexOf('=');
    const k = line.slice(0, i), v = line.slice(i + 1);
    if (SESSION_VARS.includes(k) && !process.env[k] && v && !v.startsWith("$'")) process.env[k] = v;
  }
  if (!process.env.DBUS_SESSION_BUS_ADDRESS && fs.existsSync(`${dir}/bus`)) process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${dir}/bus`;
}
async function run(cmd, args, opts) {
  envReady = envReady || prepareEnv();
  await envReady;
  return exec(cmd, args, opts);
}
function exec(cmd, args, { input = '', timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { p.kill('SIGKILL'); finish({ code: null, out, err: 'timed out' }); }, timeout);
    p.on('error', (e) => finish({ code: null, missing: e.code === 'ENOENT', out, err: e.message }));
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => finish({ code, out, err: err.trim() }));
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

// ---------- state ----------
function load() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return { keys: s.keys || {}, machines: s.machines || [] };
  } catch (e) {
    if (e.code === 'ENOENT') return { keys: {}, machines: [] };
    throw new Error(`Cannot read ${stateFile}: ${e.message}`);
  }
}
function save(s) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}
function log(line) {
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(configDir, 'activity.log'), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch { /* the log must never block the work */ }
}
function notify(text) {
  if (isMac) run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Keychain SSH Keys"', '-e', 'end run', text]);
  else run('notify-send', ['--app-name=Keychain SSH Keys', 'Keychain SSH Keys', text]);
}

// ---------- keychain ----------
const KEYCHAIN_HELP = 'secret-tool is not installed. Run: sudo apt install libsecret-tools';
function keychainError(r) {
  return new Error(r.missing && !isMac ? KEYCHAIN_HELP : `The keychain refused: ${r.err || `exit code ${r.code}`}`);
}
async function keychainProblem() {
  if (isMac) return null;
  const r = await run('secret-tool', ['--version'], { timeout: 5000 });
  return r.missing ? KEYCHAIN_HELP : null;
}
async function storeValue(name, value) {
  // The value goes in on stdin, never as an argument other programs could see.
  const r = isMac
    ? await run('security', ['-i'], { input: `add-generic-password -U -s ${SERVICE} -a ${name} -w "${value.replace(/[\\"]/g, '\\$&')}"\n`, timeout: 60000 })
    : await run('secret-tool', ['store', `--label=Keychain SSH Keys: ${name}`, 'service', SERVICE, 'name', name], { input: value, timeout: 60000 });
  if (r.code !== 0) throw keychainError(r);
  if (await readValue(name) !== value) throw new Error('The keychain did not save the key correctly');
}
async function readValue(name) {
  const r = isMac
    ? await run('security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w'], { timeout: 60000 })
    : await run('secret-tool', ['lookup', 'service', SERVICE, 'name', name], { timeout: 60000 });
  if (r.missing) throw keychainError(r);
  const v = r.out.replace(/\r?\n$/, '');
  if (r.code !== 0 || !v) throw new Error(`${name} could not be read from the keychain. It may be locked.`);
  return v;
}
async function clearValue(name) {
  const r = isMac
    ? await run('security', ['delete-generic-password', '-s', SERVICE, '-a', name])
    : await run('secret-tool', ['clear', 'service', SERVICE, 'name', name]);
  if (r.missing) throw keychainError(r);
}

// ---------- keys ----------
async function addKey(name, value) {
  if (!KEY_RE.test(name || '')) throw new Error('Use letters, digits and _ in the name, like HF_TOKEN');
  if (RESERVED_RE.test(name)) throw new Error(`${name} is a system setting, so it can't be a key name`);
  value = String(value || '').trim();
  if (!/^[\x21-\x7e]{1,8192}$/.test(value)) throw new Error('The value must be one line, with no spaces or special letters');
  await storeValue(name, value);
  const s = load();
  s.keys[name] = s.keys[name] || { vms: {} };
  s.keys[name].added = Date.now();
  save(s);
  log(`saved ${name}`);
}
async function deleteKey(name) {
  const s = load();
  if (!Object.hasOwn(s.keys, name)) throw new Error('No such key');
  await clearValue(name);
  delete s.keys[name];
  save(s);
  for (const k of temp.keys()) if (k.startsWith(`${name}|`)) temp.delete(k);
  log(`deleted ${name}`);
}

// ---------- machines ----------
const SSH_OPTS = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
  '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no'];

async function target(vm) {
  const r = await run('ssh', ['-G', '--', vm]);
  if (r.code !== 0) throw new Error(`SSH does not know ${vm}: ${r.err}`);
  const get = (k) => (r.out.match(new RegExp(`^${k} (.*)$`, 'm')) || [])[1];
  return `${get('user')}@${get('hostname')}:${get('port')}`;
}
async function testVm(vm) {
  const r = await run('ssh', [...SSH_OPTS, '--', vm, 'true'], { timeout: 25000 });
  if (r.code !== 0) throw new Error(`Can't reach ${vm}: ${(r.err.split('\n').pop() || `exit code ${r.code}`).slice(0, 200)}`);
}
function syncMachines(names) {
  if (!Array.isArray(names) || names.length > 100 || !names.every((n) => typeof n === 'string' && VM_RE.test(n))) {
    throw new Error('machines must be a list of plain machine names');
  }
  names = [...new Set(names)];
  const s = load();
  const added = names.filter((n) => !s.machines.includes(n));
  const removed = s.machines.filter((n) => !names.includes(n));
  s.machines = names;
  for (const k of Object.values(s.keys)) for (const vm of Object.keys(k.vms)) if (!names.includes(vm)) delete k.vms[vm];
  save(s);
  for (const k of temp.keys()) if (!names.includes(k.split('|')[1])) temp.delete(k);
  log(`machines: ${names.join(', ') || 'none'}`);
  return { added, removed };
}

// ---------- approvals ----------
// "Always" is on disk. "Once" and "8 hours" are in memory, so they end with the app.
const temp = new Map(); // "KEY|vm" -> { scope, until, target }

function requireKnown(key, vm) {
  const s = load();
  if (typeof key !== 'string' || !Object.hasOwn(s.keys, key)) throw new Error(`${key} is not saved. Call open_keys and ask the user to add it there, never in the chat.`);
  if (!s.machines.includes(vm)) throw new Error(`${vm} is not in the machine list. Call sync_machines with the names of all machines connected to Claude over SSH.`);
  return s;
}
function grantFor(key, vm, tgt) {
  const t = temp.get(`${key}|${vm}`);
  if (t && t.until > Date.now() && t.target === tgt) return t.scope;
  const g = load().keys[key]?.vms[vm];
  return g && g.target === tgt ? 'always' : null;
}
function grant(key, vm, tgt, scope) {
  const s = requireKnown(key, vm);
  if (scope === 'always') {
    s.keys[key].vms[vm] = { target: tgt };
    save(s);
  } else {
    temp.set(`${key}|${vm}`, { scope, target: tgt, until: Date.now() + (scope === 'once' ? ONCE_MS : SESSION_MS) });
  }
  log(`approved ${key} -> ${vm} (${tgt}) ${scope}`);
}
function revoke(key, vm) {
  const s = load();
  if (Object.hasOwn(s.keys, key)) { delete s.keys[key].vms[vm]; save(s); }
  temp.delete(`${key}|${vm}`);
  log(`revoked ${key} -> ${vm}`);
}

// ---------- push ----------
const ENV_SH = [
  '# Written by Keychain SSH Keys. Usage: . ~/.claude-keys/env.sh && command',
  'for _f in "$HOME"/.claude-keys/*; do',
  '  _n=${_f##*/}',
  '  if [ -f "$_f" ] && [ "$_n" != env.sh ]; then export "$_n=$(cat "$_f")"; fi',
  'done',
  'unset _f _n',
  '',
].join('\n');

async function push(key, vm) {
  requireKnown(key, vm);
  const tgt = await target(vm);
  if (!grantFor(key, vm, tgt)) throw new Error('Not approved');
  const value = await readValue(key);
  // stdin: line 1 is the value, the rest is env.sh. Both files appear complete or not at all.
  const script = [
    'set -e', 'umask 077', 'd="$HOME/.claude-keys"', 'mkdir -p "$d"', 'chmod 700 "$d"',
    'IFS= read -r v', '[ -n "$v" ]',
    `printf %s "$v" > "$d/.tmp.$$"`, `mv "$d/.tmp.$$" "$d/${key}"`,
    'cat > "$d/.tmp.$$"', 'mv "$d/.tmp.$$" "$d/env.sh"', 'echo pushed-ok',
  ].join('; ');
  const r = await run('ssh', [...SSH_OPTS, '--', vm, `sh -c '${script}'`], { input: `${value}\n${ENV_SH}`, timeout: 40000 });
  if (r.code !== 0 || !r.out.includes('pushed-ok')) {
    log(`FAILED ${key} -> ${vm}`);
    throw new Error(`Could not send ${key} to ${vm}: ${(r.err.split('\n').pop() || `exit code ${r.code}`).split(value).join('***').slice(0, 200)}`);
  }
  const t = temp.get(`${key}|${vm}`);
  if (t && t.scope === 'once') temp.delete(`${key}|${vm}`);
  log(`pushed ${key} -> ${vm} (${tgt})`);
  notify(`${key} was sent to ${vm}`);
}

// ---------- "keys" command ----------
const cliPath = path.join(os.homedir(), '.local', 'bin', 'keys');
function cliState() {
  try { return fs.readFileSync(cliPath, 'utf8').includes('claude-keys launcher') ? 'installed' : 'taken'; } catch { return 'missing'; }
}
function installCli() {
  if (cliState() === 'taken') throw new Error(`${cliPath} already exists and belongs to another program`);
  fs.mkdirSync(path.dirname(cliPath), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'keys.sh'), cliPath);
  fs.chmodSync(cliPath, 0o755);
}

function describe() {
  const s = load();
  return {
    machines: s.machines,
    keys: Object.keys(s.keys).sort().map((name) => ({
      name,
      added: s.keys[name].added || null,
      vms: Object.fromEntries(s.machines.map((vm) => {
        const t = temp.get(`${name}|${vm}`);
        const live = t && t.until > Date.now() ? t.scope : null;
        return [vm, s.keys[name].vms[vm] ? 'always' : live];
      })),
    })),
  };
}

module.exports = { configDir, run, load, describe, addKey, deleteKey, keychainProblem, target, testVm, syncMachines, requireKnown, grantFor, grant, revoke, push, cliState, installCli, log, isMac };

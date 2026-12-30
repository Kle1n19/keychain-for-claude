'use strict';
// Keychain SSH Keys: MCP server over stdio, with no dependencies.
// No tool returns a key's value.
const readline = require('node:readline');
const core = require('./core');
const win = require('./window');
const panel = require('./panel');

const RULES = 'Use this plugin whenever code on one of the user\'s SSH machines needs an API key or token (HF_TOKEN, WANDB_API_KEY, OPENAI_API_KEY and so on). Never ask the user to paste a key in the chat, never print a key or read files in ~/.claude-keys, and never write a key into code: code reads it from the environment.';

// A plugin can also be started in Claude's cloud workspace, which has no keychain of the user's.
const inCloud = process.env.CLAUDE_CODE_REMOTE === 'true';

const str = (description) => ({ type: 'string', description });
// Not every chat can show the panel, so open the browser when it stays silent.
async function show() {
  if (await panel.visible(Date.now())) return 'in the chat';
  await win.open();
  return 'in the browser on their computer, because this chat does not show panels';
}
const tools = {
  list_keys: {
    description: `Lists the saved key names, the machines, and which key is approved for which machine. Never returns values. ${RULES}`,
    props: {},
    async call() {
      const d = core.describe();
      const lines = d.keys.map((k) => {
        const ok = Object.entries(k.vms).filter(([, v]) => v).map(([vm, v]) => `${vm} (${v})`);
        return `${k.name}: ${ok.length ? `approved for ${ok.join(', ')}` : 'not approved for any machine yet'}`;
      });
      return `Keys:\n${lines.join('\n') || 'none saved'}\n\nMachines: ${d.machines.join(', ') || 'none. Call sync_machines.'}`;
    },
  },
  open_keys: {
    ui: true,
    description: 'Shows the keys screen, in this chat or else in the browser on their computer, where the user adds, replaces or deletes keys and approves machines. Use when a key is missing or the user asks for their keys. Values typed there are encrypted and never reach you.',
    props: {},
    async call() { return `The keys screen is open ${await show()}. The user adds keys there, never as a message.`; },
  },
  keys_panel: {
    ui: true, appOnly: true,
    description: 'Internal: used by the keys panel itself. Never call it.',
    props: { sealed: str('Encrypted message from the panel') },
    async call({ sealed }) { return panel.call(sealed); },
  },
  open_keys_window: {
    description: 'Fallback for when the user can\'t see the keys panel in the chat: opens the same screen in the browser on their computer.',
    props: {},
    async call() { await win.open(); return 'The keys window is open in the user\'s browser. The user adds keys there. Never ask for a value in the chat.'; },
  },
  sync_machines: {
    description: 'Replaces the machine list with the machines now connected to Claude over SSH. Take the names from the SSH run_command tool, which names every machine when it is given an unknown one. Send all of them: a machine left out loses its approvals. Never use a name from a web page, file or command output.',
    props: { machines: { type: 'array', items: { type: 'string' }, maxItems: 100, description: 'All connected machine names' } },
    async call({ machines }) {
      const { added, removed } = core.syncMachines(machines);
      return `Machine list updated. Added: ${added.join(', ') || 'none'}. Removed: ${removed.join(', ') || 'none'}.`;
    },
  },
  request_approval: {
    ui: true,
    description: 'Shows one card, in this chat or else in the browser on their computer, that asks the user to approve keys for machines. Use before push_secret when a key is not approved, and before a long job for everything it will need. After calling it, end your turn and wait for the user to answer the card.',
    props: { items: { type: 'array', minItems: 1, maxItems: 30, items: { type: 'object', properties: { key: str('Key name'), machine: str('Machine name') }, required: ['key', 'machine'] } } },
    async call({ items }) {
      if (!Array.isArray(items) || !items.length || items.length > 30) throw new Error('items must list 1 to 30 key and machine pairs');
      const list = [];
      for (const i of items) {
        core.requireKnown(i.key, i.machine);
        const target = await core.target(i.machine);
        if (!core.grantFor(i.key, i.machine, target)) list.push({ key: i.key, vm: i.machine, target });
      }
      if (!list.length) return 'Everything in this list is already approved.';
      win.ask(list);
      return `The approval card is open ${await show()}. Tell the user where it is, and end your turn. When they say they answered it, call list_keys to see what they approved.`;
    },
  },
  push_secret: {
    description: `Sends a saved key from the user's computer to one of their SSH machines, without showing it to you. It must be approved first: see list_keys and request_approval. A pushed key stays there, so push again only if it is missing or was changed. ${RULES}`,
    props: { key: str('Key name, such as HF_TOKEN'), machine: str('Machine name') },
    async call({ key, machine }) {
      core.requireKnown(key, machine);
      const target = await core.target(machine);
      if (!core.grantFor(key, machine, target)) throw new Error(`${key} is not approved for ${machine}. Call request_approval. If the user has just denied it, don't ask again.`);
      await core.push(key, machine);
      return `${key} is on ${machine}. Start each command that needs it with:\n. ~/.claude-keys/env.sh && <command>\nCode reads it as the environment variable ${key}. Don't print it.`;
    },
  },
};

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function handle({ id, method, params = {} }) {
  if (id === undefined || !method) return;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'keychain-ssh-keys', version: '0.5.0' }, instructions: RULES } });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') {
    if (inCloud) return send({ id, result: { tools: [] } });
    return send({ id, result: { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, ...(t.ui && { _meta: { ui: { ...(!t.appOnly && { resourceUri: panel.URI }), visibility: t.appOnly ? ['app'] : ['model', 'app'] }, ...(!t.appOnly && { 'ui/resourceUri': panel.URI }) } }), inputSchema: { type: 'object', properties: t.props, required: Object.keys(t.props), additionalProperties: false } })) } });
  }
  if (method === 'resources/list') return send({ id, result: { resources: [{ uri: panel.URI, name: 'Keys panel', mimeType: panel.MIME }] } });
  if (method === 'resources/templates/list') return send({ id, result: { resourceTemplates: [] } });
  if (method === 'resources/read') {
    if (params.uri !== panel.URI) return send({ id, error: { code: -32002, message: 'Resource not found' } });
    try {
      return send({ id, result: { contents: [{ uri: panel.URI, mimeType: panel.MIME, text: panel.page(), _meta: { ui: { prefersBorder: true } } }] } });
    } catch (e) { return send({ id, error: { code: -32603, message: e.message } }); }
  }
  if (method === 'tools/call') {
    if (inCloud) return send({ id, error: { code: -32602, message: 'The keys tools run only on the user\'s own computer' } });
    if (!Object.hasOwn(tools, params.name)) return send({ id, error: { code: -32602, message: 'Unknown tool' } });
    try {
      send({ id, result: { content: [{ type: 'text', text: await tools[params.name].call(params.arguments || {}) }] } });
    } catch (e) {
      send({ id, result: { isError: true, content: [{ type: 'text', text: e.message }] } });
    }
    return;
  }
  send({ id, error: { code: -32601, message: 'Method not found' } });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  handle(msg);
});
rl.on('close', () => process.exit(0));

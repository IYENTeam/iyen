// Official Pi extension API only. No RPC client, session writer, or process discovery.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const required = (value, label) => { if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw Error(`${label} required`); return value; };
const hash = value => createHash('sha256').update(value).digest('hex');
function atomic(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`, fd = openSync(temp, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file);
  const dir = openSync(dirname(file), 'r'); try { fsyncSync(dir); } finally { closeSync(dir); }
}
function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid() || realpathSync(path) !== path) throw Error('Unsafe native Pi control path');
}
const textOf = message => typeof message.content === 'string' ? message.content : message.content?.filter(part => part.type === 'text').map(part => part.text).join('');

/** Exported for contract tests with an official-API-shaped context. */
export function installNativePi(pi, spec) {
  for (const key of ['instance', 'key', 'cwd', 'controlDir', 'model', 'effort']) required(spec[key], key);
  if (![spec.cwd, spec.controlDir].every(isAbsolute)) throw Error('Native Pi paths must be absolute');
  const dir = spec.controlDir, manifest = join(dir, 'host.json'), stateFile = join(dir, 'native-state.json');
  privateDir(dir); for (const name of ['requests', 'responses', 'sessions']) privateDir(join(dir, name));
  // A prepared identity is single-use. A stale manifest is evidence to reconcile, never permission to restart.
  if (existsSync(manifest) || existsSync(stateFile)) throw Error('Native Pi instance already prepared; reconcile exact target');
  const lease = openSync(join(dir, 'native-lease.json'), 'wx', 0o600);
  try { writeFileSync(lease, JSON.stringify({ instance: spec.instance })); fsyncSync(lease); } finally { closeSync(lease); }
  const bootId = randomUUID(), operations = Object.create(null), controls = Object.create(null), prompts = new Map();
  const claimedMessages = new Map();
  let ctx, identity, timer, stopped = false, failed = false, held = false, serial = Promise.resolve(), activeInput;
  const processing = new Set();
  const persist = () => atomic(stateFile, { instance: spec.instance, bootId, held, operations, controls });
  const exclusive = fn => { const result = serial.then(fn); serial = result.catch(() => {}); return result; };
  const caps = () => ({ inspect: true, input: typeof pi.sendUserMessage === 'function', operation: true,
    hold: typeof ctx?.abort === 'function', release: true, stop: typeof ctx?.shutdown === 'function',
    approvals: true, approvalReply: false, control: true, clearQueue: false });
  function check() {
    if (!ctx || ctx.mode !== 'tui' || ctx.sessionManager.getSessionId() !== identity.sessionId || ctx.sessionManager.getSessionFile() !== identity.sessionFile ||
        realpathSync(ctx.cwd) !== spec.cwd) throw Error('Native Pi session identity changed or unavailable');
    if (stopped) throw Error('Native Pi stopped');
  }
  function snapshot() {
    check();
    const running = !ctx.isIdle(), pending = ctx.hasPendingMessages();
    return { ...identity, threadId: identity.sessionId, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      effort: pi.getThinkingLevel(), state: failed ? 'failed' : prompts.size ? 'waiting_approval' : running || pending ? 'running' : 'idle',
      goal: null, held, inputReady: !held && !failed && !running && !pending && !prompts.size && !activeInput,
      capabilities: caps(), native: true };
  }
  function reconcile(operationId, text) {
    check(); const op = operations[required(operationId, 'operationId')]; if (!op) return {};
    if (text !== undefined && hash(text) !== op.hash) throw Error('operationId reused with different text');
    if (!op.entryId) {
      const message = claimedMessages.get(operationId);
      const matches = message ? ctx.sessionManager.getEntries().filter(entry => entry.type === 'message' && entry.message === message && !op.before.includes(entry.id)) : [];
      if (matches.length !== 1) return {}; // Never infer ownership from matching text in the session log.
      op.entryId = matches[0].id; persist(); claimedMessages.delete(operationId);
    }
    if (!existsSync(identity.sessionFile)) return {};
    const bytes = readFileSync(identity.sessionFile, 'utf8');
    if (!bytes.endsWith('\n')) throw Error('Incomplete Pi session record');
    const entries = bytes.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (entries[0]?.type !== 'session' || entries[0].id !== identity.sessionId || realpathSync(entries[0].cwd) !== spec.cwd) throw Error('Pi session file identity mismatch');
    const matches = entries.filter(entry => entry.id === op.entryId && entry.type === 'message' && entry.message.role === 'user' && hash(textOf(entry.message)) === op.hash);
    if (matches.length !== 1) throw Error('Native input receipt missing or changed');
    const fd = openSync(identity.sessionFile, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
    const turnId = `pi-entry:${identity.sessionId}:${op.entryId}`;
    if (!op.turnId) { op.turnId = turnId; persist(); }
    return { turnId };
  }
  async function input(args) {
    check(); const id = required(args.operationId, 'operationId'), text = required(args.text, 'text');
    if (operations[id]) { const result = reconcile(id, text); if (result.turnId) return result; throw Error('Native input outcome unknown; never replay'); }
    if (!caps().input || !snapshot().inputReady) throw Error('Native Pi held, busy, failed or awaiting local input');
    if (Object.keys(operations).some(id => !reconcile(id).turnId)) throw Error('Unresolved native input prevents dispatch');
    const op = operations[id] = { hash: hash(text), before: ctx.sessionManager.getEntries().map(entry => entry.id), expiresAt: Date.now() + 30_000 };
    persist(); activeInput = { id, text, envelope: `[iyen-native:${randomUUID()}]\n${text}`, claimed: false };
    try {
      // The one-use envelope proves which extension input was ours. The official input hook removes it before persistence/provider delivery.
      pi.sendUserMessage(activeInput.envelope, { expandPromptTemplates: false });
      while (Date.now() < op.expiresAt && !stopped) {
        const result = reconcile(id, text); if (result.turnId) return result;
        await sleep(20);
      }
      throw Error('Native input outcome unknown; reconcile operation, never replay');
    } finally { activeInput = undefined; }
  }
  function pruneControls() {
    let changed = false;
    for (const request of Object.values(controls)) if (!request.done && request.expiresAt <= Date.now()) { request.done = true; request.error = 'Scoped control expired'; changed = true; }
    if (changed) persist();
  }
  async function control(args, signal) {
    check(); const id = required(args.id || randomUUID(), 'id'), action = required(args.action, 'action');
    if (!args.args || typeof args.args !== 'object' || Array.isArray(args.args)) throw Error('Invalid control args');
    const payload = { ...args.args, operationId: args.args.operationId || id };
    let request = controls[id];
    if (request && (request.action !== action || JSON.stringify(request.args) !== JSON.stringify(payload))) throw Error('Control ID reused with different payload');
    if (!request) { request = controls[id] = { id, action, args: payload, expiresAt: Date.now() + 115_000 }; persist(); }
    while (!request.done && !stopped) {
      pruneControls(); if (request.done) break;
      if (signal?.aborted) { request.done = true; request.error = 'Scoped control aborted'; persist(); break; }
      await sleep(25);
    }
    if (!request.done || request.error) throw Error(request.error || 'Native Pi stopped'); return request.result ?? null;
  }
  async function dispatch(action, args = {}) {
    check();
    if (action === 'inspect') return snapshot();
    if (action === 'operation') return reconcile(args.operationId, args.text);
    if (action === 'input') return exclusive(() => input(args));
    if (action === 'hold') {
      if (!caps().hold) throw Error('Native Pi abort unsupported'); held = true; persist(); ctx.abort();
      const deadline = Date.now() + 5000;
      while (!ctx.isIdle() && Date.now() < deadline) await sleep(20);
      if (!ctx.isIdle() || ctx.hasPendingMessages()) throw Error('Native Pi hold fenced input; idle/empty queue unconfirmed');
      return snapshot();
    }
    if (action === 'release') {
      if (failed || !ctx.isIdle() || ctx.hasPendingMessages() || prompts.size) throw Error('Native Pi cannot release while busy, failed or awaiting local approval');
      held = false; persist(); return snapshot();
    }
    if (action === 'approvals') return [...prompts.values()].filter(prompt => prompt.expiresAt > Date.now());
    if (action === 'approval') throw Error('Native TUI approval replies unsupported by official Pi API; answer in exact TUI');
    if (action === 'control') return control(args);
    if (action === 'take-control') { pruneControls(); return Object.values(controls).filter(request => !request.done).map(({ id, action, args, expiresAt }) => ({ id, action, args, expiresAt })); }
    if (action === 'finish-control') {
      pruneControls(); const request = controls[required(args.id, 'id')]; if (!request) throw Error('Unknown control request');
      const result = args.error !== undefined ? { error: String(args.error) } : { result: args.result ?? null };
      if (request.done && JSON.stringify(request.error !== undefined ? { error: request.error } : { result: request.result }) !== JSON.stringify(result)) throw Error('Expired or conflicting control completion');
      Object.assign(request, result, { done: true }); persist(); return { acknowledged: true };
    }
    if (action === 'stop') {
      if (!caps().stop) throw Error('Native Pi shutdown unsupported'); held = true; persist();
      // Flush the spool response before asking the TUI to gracefully exit.
      setTimeout(() => ctx.shutdown(), 50); return { stopped: true };
    }
    throw Error(`Unknown native Pi action: ${action}`);
  }
  function poll() {
    for (const name of readdirSync(join(dir, 'requests')).filter(name => /^[a-f0-9-]+\.json$/.test(name))) {
      if (processing.has(name)) continue; processing.add(name);
      const file = join(dir, 'requests', name);
      Promise.resolve().then(() => {
        const request = read(file);
        if (request.instance !== spec.instance || request.bootId !== bootId || lstatSync(file).mtimeMs + 30_000 <= Date.now() || request.expiresAt !== undefined && request.expiresAt <= Date.now()) throw Error('Native request identity or expiry mismatch');
        return dispatch(request.action, request.args || {});
      }).then(result => atomic(join(dir, 'responses', name), { ok: true, result }), error => atomic(join(dir, 'responses', name), { ok: false, error: error.message }))
        .catch(() => { failed = true; }).finally(() => { try { unlinkSync(file); } catch {} processing.delete(name); });
    }
  }
  pi.on('session_start', (_event, context) => {
    ctx = context;
    if (identity) { check(); return; }
    if (ctx.mode !== 'tui' || !ctx.hasUI || !['isIdle', 'hasPendingMessages', 'abort', 'shutdown'].every(name => typeof ctx[name] === 'function') ||
        !['sendUserMessage', 'getThinkingLevel'].every(name => typeof pi[name] === 'function') ||
        !['getSessionId', 'getSessionFile', 'getEntries'].every(name => typeof ctx.sessionManager?.[name] === 'function')) throw Error('Official native Pi TUI API unavailable');
    const sessionId = required(ctx.sessionManager.getSessionId(), 'official session ID'), sessionFile = required(ctx.sessionManager.getSessionFile(), 'official session file');
    if (!isAbsolute(sessionFile) || realpathSync(ctx.cwd) !== spec.cwd) throw Error('Native Pi persistent session or cwd unavailable');
    identity = { ...spec, sessionId, sessionFile, native: true };
    check(); persist(); atomic(manifest, { ...identity, pid: process.pid, bootId }); timer = setInterval(poll, 20);
  });
  // Fence session replacement while the address is bound to this exact identity.
  for (const event of ['session_before_switch', 'session_before_fork', 'session_before_tree']) pi.on(event, () => ({ cancel: true }));
  pi.on('session_shutdown', () => {
    stopped = true; clearInterval(timer);
    if (identity) atomic(manifest, { ...identity, pid: null, bootId, stopped: true });
  });
  pi.on('input', event => {
    if (held && event.source === 'extension') return { action: 'handled' };
    if (activeInput && event.source === 'extension' && event.text === activeInput.envelope && !activeInput.claimed) {
      activeInput.claimed = true; return { action: 'transform', text: activeInput.text };
    } else if (activeInput) return { action: 'handled' };
    return { action: 'continue' };
  });
  pi.on('message_end', (event, context) => {
    if (event.message.role === 'assistant' && event.message.stopReason === 'error') failed = true;
    if (!activeInput?.claimed || event.message.role !== 'user' || textOf(event.message) !== activeInput.text) return;
    // Pi persists after message_end hooks. Reconcile the exact object via the official manager after persistence.
    claimedMessages.set(activeInput.id, event.message);
  });
  pi.on('ui_prompt_start', event => {
    const id = randomUUID(); prompts.set(id, { id, request: { method: event.kind, title: event.title, native: true, replySupported: false }, expiresAt: Date.now() + 300_000 });
  });
  pi.on('ui_prompt_end', event => {
    const match = [...prompts].reverse().find(([, prompt]) => prompt.request.method === event.kind && prompt.request.title === event.title); if (match) prompts.delete(match[0]);
  });
  pi.registerTool({ name: 'iyen_control', label: 'Iyen control', description: 'Call the scoped Iyen service. Authority is enforced for this exact session.',
    parameters: { type: 'object', properties: { action: { type: 'string' }, args: { type: 'object', additionalProperties: true } }, required: ['action'], additionalProperties: false },
    async execute(id, args, signal) { const result = await control({ id, action: args.action, args: args.args || {} }, signal); return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }; } });
  return { dispatch, close: () => { clearInterval(timer); stopped = true; }, snapshot };
}

export default function nativePi(pi) {
  const bootstrap = required(process.env.IYEN_PI_NATIVE, 'native preparation bootstrap');
  installNativePi(pi, JSON.parse(Buffer.from(bootstrap, 'base64url').toString()));
}

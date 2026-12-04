// Official Pi extension API only. No RPC client, session writer, or process discovery.
import { createServiceController } from './host.mjs';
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
  const ticketFile = join(dir, 'native-reload.json'), leaseFile = join(dir, 'native-lease.json');
  const restoring = existsSync(manifest) || existsSync(stateFile);
  if (restoring) {
    if (!existsSync(ticketFile)) throw Error('Native Pi instance already prepared; reconcile exact target');
  } else {
    const lease = openSync(leaseFile, 'wx', 0o600);
    try { writeFileSync(lease, JSON.stringify({ instance: spec.instance })); fsyncSync(lease); } finally { closeSync(lease); }
  }
  const bootId = randomUUID(), operations = Object.create(null), controls = Object.create(null), prompts = new Map();
  const claimedMessages = new Map();
  let ctx, identity, timer, shutdownTimer, stopped = false, failed = false, held = false, activeInput;
  const processing = new Set();
  const durable = { controls };
  const saveState = () => atomic(stateFile, { instance: spec.instance, bootId, held, operations, ...durable });
  const persist = () => { if (!stopped) saveState(); };
  const publish = () => atomic(manifest, { ...identity, pid: stopped ? null : process.pid, stopped, bootId, serviceBinding: durable.serviceBinding ?? null });
  const ownership = createServiceController(durable, persist, () => { if (!stopped) publish(); }, () => stopped);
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
      goal: null, held, steerReady: !held && !failed && running && !pending && !prompts.size && !activeInput && !Object.values(operations).some(op => !op.turnId), inputReady: !held && !failed && !running && !pending && !prompts.size && !activeInput,
      capabilities: caps(), native: true, serviceBinding: durable.serviceBinding ?? null };
  }
  function reconcile(operationId, text) {
    check(); const op = operations[required(operationId, 'operationId')]; if (!op) return {};
    if (text !== undefined && hash(text) !== op.hash) throw Error('operationId reused with different text');
    if (!op.entryId) {
      const message = claimedMessages.get(operationId);
      const matches = ctx.sessionManager.getEntries().filter(entry => entry.type === 'message' && !op.before.includes(entry.id) &&
        (op.wireHash && op.claimed ? entry.message.role === 'user' && hash(textOf(entry.message)) === op.wireHash : message && entry.message === message));
      if (matches.length !== 1) return {}; // Never infer ownership from matching text in the session log.
      op.entryId = matches[0].id; persist(); claimedMessages.delete(operationId);
    }
    if (!existsSync(identity.sessionFile)) return {};
    const bytes = readFileSync(identity.sessionFile, 'utf8');
    if (!bytes.endsWith('\n')) throw Error('Incomplete Pi session record');
    const entries = bytes.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (entries[0]?.type !== 'session' || entries[0].id !== identity.sessionId || realpathSync(entries[0].cwd) !== spec.cwd) throw Error('Pi session file identity mismatch');
    const matches = entries.filter(entry => entry.id === op.entryId && entry.type === 'message' && entry.message.role === 'user' && hash(textOf(entry.message)) === (op.wireHash ?? op.hash));
    if (matches.length !== 1) throw Error('Native input receipt missing or changed');
    const fd = openSync(identity.sessionFile, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
    const turnId = `pi-entry:${identity.sessionId}:${op.entryId}`;
    if (!op.turnId) { op.turnId = turnId; persist(); }
    return { turnId };
  }
  async function input(args) {
    check(); const id = required(args.operationId, 'operationId'), text = required(args.text, 'text');
    if (operations[id]) { const result = reconcile(id, text); if (result.turnId) return result; throw Error('Native input outcome unknown; never replay'); }
    const state = snapshot(), correlated = args.steer === true, steer = correlated && state.steerReady;
    if (!caps().input || !state.inputReady && !steer) return { deferred: true, dispatched: false, operationId: id, reason: 'busy' };
    if (Object.keys(operations).some(id => !reconcile(id).turnId)) return { deferred: true, dispatched: false, operationId: id, reason: 'unresolved' };
    const envelope = `[iyen-native:${randomUUID()}]\n${text}`;
    const op = operations[id] = { hash: hash(text), ...(correlated ? { wireHash: hash(envelope), claimed: false } : {}),
      before: ctx.sessionManager.getEntries().map(entry => entry.id), expiresAt: Date.now() + 30_000 };
    persist(); activeInput = { id, text, envelope, claimed: false, correlated };
    try {
      // Ordinary idle inputs strip the envelope; correlated submissions retain it
      // for exact recovery after queuing, RPC expiry or a same-session reload.
      pi.sendUserMessage(activeInput.envelope, { expandPromptTemplates: false, ...(correlated ? { deliverAs: 'steer' } : {}) });
      while (Date.now() < op.expiresAt && !stopped) {
        const result = reconcile(id, text); if (result.turnId) return result;
        await sleep(20);
      }
      throw Error('Native input outcome unknown; reconcile operation, never replay');
    } finally { activeInput = undefined; }
  }
  async function dispatch(action, args = {}) {
    check();
    if (ownership.handles(action)) return ownership.dispatch(action, args);
    if (action === 'inspect') return snapshot();
    if (action === 'operation') return reconcile(args.operationId, args.text);
    if (action === 'failures') {
      const entries = new Map(ctx.sessionManager.getEntries().map(entry => [entry.id, entry]));
      const receipts = new Map(Object.values(operations).filter(op => op.turnId).map(op => [op.entryId, op.turnId]));
      const failures = [];
      for (const entry of entries.values()) {
        if (entry.message?.role !== 'assistant' || entry.message.stopReason !== 'error') continue;
        const seen = new Set();
        let parent = entries.get(entry.parentId);
        while (parent && parent.message?.role !== 'user' && !seen.has(parent.id)) {
          seen.add(parent.id);
          parent = entries.get(parent.parentId);
        }
        if (receipts.has(parent?.id)) failures.push({ turnId: receipts.get(parent.id), error: { message: 'Pi provider returned an error' } });
      }
      return failures;
    }
    if (action === 'approvals') return [...prompts.values()].filter(prompt => prompt.expiresAt > Date.now());
    return ownership.mutate(args, () => mutate(action, args));
  }
  async function mutate(action, args) {
    // Admission and the durable claim run synchronously before input's first await.
    // Deferring competitors immediately keeps scoped control responders live.
    if (action === 'input') return input(args);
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
    if (action === 'approval') throw Error('Native TUI approval replies unsupported by official Pi API; answer in exact TUI');
    if (action === 'stop') {
      if (!caps().stop) throw Error('Native Pi shutdown unsupported'); held = true; persist();
      // Flush the spool response before asking the TUI to gracefully exit.
      shutdownTimer = setTimeout(() => ctx.shutdown(), 50); return { stopped: true };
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
  pi.on('session_start', (event, context) => {
    ctx = context;
    if (identity) { check(); return; }
    if (ctx.mode !== 'tui' || !ctx.hasUI || !['isIdle', 'hasPendingMessages', 'abort', 'shutdown'].every(name => typeof ctx[name] === 'function') ||
        !['sendUserMessage', 'getThinkingLevel'].every(name => typeof pi[name] === 'function') ||
        !['getSessionId', 'getSessionFile', 'getEntries'].every(name => typeof ctx.sessionManager?.[name] === 'function')) throw Error('Official native Pi TUI API unavailable');
    const sessionId = required(ctx.sessionManager.getSessionId(), 'official session ID'), sessionFile = required(ctx.sessionManager.getSessionFile(), 'official session file');
    if (!isAbsolute(sessionFile) || realpathSync(ctx.cwd) !== spec.cwd) throw Error('Native Pi persistent session or cwd unavailable');
    if (restoring) {
      const previous = read(manifest), ticket = read(ticketFile), saved = read(stateFile);
      if (event.reason !== 'reload' || !previous.stopped || previous.pid !== null || ticket.pid !== process.pid ||
          !Number.isFinite(ticket.expiresAt) || ticket.expiresAt <= Date.now() ||
          previous.instance !== spec.instance || previous.controlDir !== dir || previous.cwd !== spec.cwd ||
          previous.sessionId !== sessionId || previous.sessionFile !== sessionFile || read(leaseFile).instance !== spec.instance ||
          ticket.instance !== spec.instance || ticket.sessionId !== sessionId || ticket.sessionFile !== sessionFile ||
          ticket.bootId !== previous.bootId || saved.bootId !== previous.bootId || saved.instance !== spec.instance) {
        throw Error('Native Pi reload identity mismatch');
      }
      unlinkSync(ticketFile);
      Object.assign(operations, saved.operations);
      Object.assign(controls, saved.controls);
      for (const key of ['serviceBinding', 'retiredBindings', 'executingControl']) {
        if (Object.hasOwn(saved,key)) durable[key] = saved[key];
      }
      held = saved.held;
    }
    identity = { ...spec, sessionId, sessionFile, native: true };
    check(); persist(); publish(); timer = setInterval(poll, 20);
  });
  // Fence session replacement while the address is bound to this exact identity.
  for (const event of ['session_before_switch', 'session_before_fork', 'session_before_tree']) pi.on(event, () => ({ cancel: true }));
  pi.on('session_shutdown', async event => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearTimeout(shutdownTimer);
    // Pi waits for this hook before installing the new extension. Drain requests
    // under their original boot so late callbacks cannot write the new manifest.
    while (processing.size) await sleep(20);
    if (!identity) return;
    saveState();
    if (identity && event.reason === 'reload') {
      atomic(ticketFile, { instance: spec.instance, bootId, sessionId: identity.sessionId, sessionFile: identity.sessionFile,
        pid: process.pid, expiresAt: Date.now() + 120_000 });
    }
    publish();
  });
  pi.on('input', event => {
    if (held && event.source === 'extension') return { action: 'handled' };
    if (activeInput && event.source === 'extension' && event.text === activeInput.envelope && !activeInput.claimed) {
      activeInput.claimed = true;
      // A busy steer can outlive this RPC or a reload. Persist the unique envelope
      // in the official user entry so recovery never guesses from ordinary text.
      if (activeInput.correlated) { operations[activeInput.id].claimed = true; persist(); return { action: 'continue' }; }
      return { action: 'transform', text: activeInput.text };
    } else if (activeInput && !activeInput.correlated) return { action: 'handled' };
    return { action: 'continue' };
  });
  pi.on('message_end', (event) => {
    // A provider error ends one turn. The TUI remains available for the next input.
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
    async execute(id, args, signal) { const result = await ownership.dispatch('control', { id, action: args.action, args: args.args || {}, _serviceBinding: durable.serviceBinding ?? null }); return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }; } });
  return { dispatch, close: () => { clearInterval(timer); stopped = true; }, snapshot };
}

export default function nativePi(pi) {
  const bootstrap = required(process.env.IYEN_PI_NATIVE, 'native preparation bootstrap');
  installNativePi(pi, JSON.parse(Buffer.from(bootstrap, 'base64url').toString()));
}

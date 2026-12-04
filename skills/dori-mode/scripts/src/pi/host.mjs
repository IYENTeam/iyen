#!/usr/bin/env node
// Standalone upstream Pi 1.8 RPC host. No Bun or repository imports on the target.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const TIMEOUT = 30_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = text => createHash('sha256').update(text).digest('hex');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const errorText = error => error instanceof Error ? error.message : String(error);
const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const put = (object, key, value) => { Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true }); return value; };
const required = (value, name) => { if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`); return value; };
function atomic(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const dir = openSync(dirname(path), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
// LF only: readline also splits legal Unicode line separators inside JSON strings.
function lines(stream, onLine, onError = () => {}) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    pending += chunk;
    if (pending.length > 16 * 1024 * 1024) { onError(new Error('Frame exceeds 16 MiB')); stream.destroy(); return; }
    let offset;
    while ((offset = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, offset).replace(/\r$/, ''); pending = pending.slice(offset + 1);
      if (line) { try { onLine(line); } catch (error) { onError(error); } }
    }
  });
}
export async function call(controlDir, instance, action, args = {}, timeout = TIMEOUT, signal) {
  controlDir = realpathSync(controlDir);
  const manifest = read(join(controlDir, 'host.json'));
  if (manifest.instance !== instance || !manifest.pid || manifest.stopped) throw new Error('Pi host instance mismatch or stopped');
  process.kill(manifest.pid, 0);
  // Capture once, before enqueueing: a handoff between this read and dispatch
  // must reject the old native submission rather than restamp it for its heir.
  if (action === 'control' && !Object.hasOwn(args, '_serviceBinding')) args = { ...args, _serviceBinding: manifest.serviceBinding ?? null };
  const id = randomUUID(), requests = join(controlDir, 'requests'), responses = join(controlDir, 'responses');
  const requestPath = join(requests, id + '.json'), responsePath = join(responses, id + '.json');
  atomic(requestPath, { instance, bootId: manifest.bootId, action, args });
  const deadline = Date.now() + timeout;
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Pi host call aborted; reconcile pending control before retry');
      if (existsSync(responsePath)) {
        const reply = read(responsePath);
        if (!reply.ok) throw new Error(reply.error || 'Pi host request failed');
        return reply.result;
      }
      await sleep(20);
    }
    throw new Error(`Pi host ${action} timed out; reconcile before retry`);
  } finally {
    for (const path of [requestPath, responsePath]) try { unlinkSync(path); } catch {}
  }
}
function upstream(binary) {
  required(binary, 'binary');
  let executable;
  if (binary.includes('/')) executable = realpathSync(resolve(binary));
  else for (const path of (process.env.PATH || '').split(':')) {
    try { executable = realpathSync(join(path, binary)); break; } catch {}
  }
  if (!executable) throw new Error('Configured upstream Pi executable unavailable');
  let root = dirname(executable);
  for (;;) {
    if (existsSync(join(root, 'package.json'))) {
      const pkg = read(join(root, 'package.json'));
      if (pkg.name !== '@earendil-works/pi-coding-agent' || !/^1\.8\.\d+$/.test(pkg.version))
        throw new Error('Only upstream @earendil-works/pi-coding-agent 1.8.x is supported; Senpi/OMP are rejected');
      const entry = realpathSync(join(root, pkg.bin?.pi || 'dist/bundle/cli.js'));
      if (entry !== executable) throw new Error('Configured Pi must be the upstream package CLI entry');
      return { executable, version: pkg.version };
    }
    const parent = dirname(root); if (parent === root) break; root = parent;
  }
  throw new Error('Cannot verify upstream Pi package identity');
}
function acquireLease(path) {
  const owner = { pid: process.pid, token: randomUUID() };
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd;
    try { fd = openSync(path, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = read(path); // An incomplete lease fails closed during concurrent startup.
      try { process.kill(previous.pid, 0); throw new Error('Pi host already owns this control directory'); }
      catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
      if (read(path).token === previous.token) unlinkSync(path);
      continue;
    }
    try { writeFileSync(fd, JSON.stringify(owner)); fsyncSync(fd); } finally { closeSync(fd); }
    const release = () => { try { if (read(path).token === owner.token) unlinkSync(path); } catch {} };
    process.once('exit', release);
    return release;
  }
  throw new Error('Could not acquire Pi host ownership');
}
function runtimeEnvironment(agentDir, controlDir, instance) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CODEX|OMP|SENPI|DORI|IYEN|NODE_OPTIONS$|BUN_OPTIONS$)/.test(key)));
  return { ...env, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: join(controlDir, 'sessions'),
    IYEN_PI_CONTROL_DIR: controlDir, IYEN_PI_INSTANCE: instance,
    PATH: `${join(controlDir, 'bin')}:${env.PATH || ''}` };
}
function writeBridge(controlDir, instance) {
  const extension = join(controlDir, 'iyen-extension.mjs');
  writeFileSync(extension, `import {call} from ${JSON.stringify(SELF)};\nexport default function(pi) {\n pi.registerTool({ name:'iyen_control', label:'Iyen control', description:'Call the scoped Iyen service. Use for lifecycle, reports, mailbox and messenger actions. Authorization is enforced by the service for this session.', parameters:{type:'object',properties:{action:{type:'string'},args:{type:'object',additionalProperties:true}},required:['action'],additionalProperties:false}, async execute(id,p,signal) { if(signal?.aborted) throw new Error('Aborted'); const result=await call(${JSON.stringify(controlDir)},${JSON.stringify(instance)},'control',{id,action:p.action,args:p.args||{}},120000,signal); return {content:[{type:'text',text:JSON.stringify(result)}],details:result}; } });\n}\n`, { mode: 0o600 });
  const bin = join(controlDir, 'bin'); mkdirSync(bin, { recursive: true, mode: 0o700 });
  const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
  writeFileSync(join(bin, 'iyen'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(SELF)} cli ${quote(controlDir)} ${quote(instance)} "$@"\n`, { mode: 0o700 });
  chmodSync(join(bin, 'iyen'), 0o700);
  return extension;
}

// Shared by the RPC host and the interactive native Pi extension. All queue
// ownership transitions are synchronous and persisted before yielding. A
// claimed dispatch blocks transfer until ACK; only its own lifecycle may retire
// it. A crashed service must reconcile its saved journal before transfer.
export function createServiceController(durable, persist, publishBinding = () => {}, isStopping = () => false) {
  const sameBinding = (a, b) => isDeepStrictEqual(a ?? null, b ?? null);
  const assertService = params => {
    if (Object.hasOwn(durable, 'serviceBinding') && (!durable.serviceBinding || !sameBinding(durable.serviceBinding, params._serviceBinding))) throw new Error('Pi service binding expired');
  };
  const assertMutation = params => { if (params._interactive !== true) assertService(params); };
  const expireControls = () => {
    for (const request of Object.values(durable.controls)) if (!request.done) Object.assign(request, { done: true, error: 'Pi service attachment expired' });
  };
  const prune = () => {
    let changed = false;
    for (const request of Object.values(durable.controls)) {
      if (!request.done && request.id !== durable.executingControl && request.expiresAt <= Date.now()) {
        Object.assign(request, { done: true, error: 'Scoped control expired' });
        changed = true;
      }
    }
    if (changed) persist();
  };
  let mutationsInFlight = 0;
  const mutate = async (params, effect) => {
    assertMutation(params); mutationsInFlight++;
    try { return await effect(); } finally { mutationsInFlight--; }
  };
  async function dispatch(action, params) {
    prune();
    if (action === 'bind-service') {
      const binding = params.binding;
      if (!binding || Object.keys(binding).sort().join(',') !== 'attachment,serviceId,token' || ![binding.serviceId, binding.attachment, binding.token].every(v => typeof v === 'string' && v.length > 0 && v.length < 1024)) throw new Error('Invalid Pi service binding');
      if (sameBinding(binding, durable.serviceBinding)) return { bound: true };
      if (mutationsInFlight) throw new Error('Pi mutation in progress; retry explicit transfer');
      if (own(durable.retiredBindings || {}, binding.token)) throw new Error('Pi service binding expired');
      if (durable.executingControl && !(params.controlId === durable.executingControl && binding.serviceId === durable.serviceBinding?.serviceId)) throw new Error('Pi control execution in progress; reconcile before transfer');
      durable.retiredBindings ??= {};
      if (durable.serviceBinding) put(durable.retiredBindings, durable.serviceBinding.token, true);
      expireControls(); durable.executingControl = undefined; durable.serviceBinding = binding;
      persist(); publishBinding(); return { bound: true };
    }
    if (action === 'unbind-service') {
      assertService(params);
      if (mutationsInFlight) throw new Error('Pi mutation in progress; retry explicit detach');
      if (durable.executingControl && params.controlId !== durable.executingControl) throw new Error('Pi control execution in progress; reconcile before detach');
      durable.retiredBindings ??= {};
      if (durable.serviceBinding) put(durable.retiredBindings, durable.serviceBinding.token, true);
      expireControls(); durable.executingControl = undefined; durable.serviceBinding = null;
      persist(); publishBinding(); return { detached: true };
    }
    if (action === 'control') {
      assertService(params);
      const id = params.id || randomUUID(), action = required(params.action, 'control action');
      if (typeof id !== 'string' || !params.args || typeof params.args !== 'object' || Array.isArray(params.args)) throw new Error('Invalid scoped control request');
      const args = { ...params.args };
      if (['launch', 'adopt', 'input', 'reply', 'work-start', 'recover', 'reopen', 'approval-respond'].includes(action)) args.operationId ??= id;
      let request = own(durable.controls, id);
      if (request && !sameBinding(request.binding, params._serviceBinding)) throw new Error('Pi control attachment expired');
      if (request && (request.action !== action || JSON.stringify(request.args) !== JSON.stringify(args))) throw new Error('Control ID reused with different payload');
      if (!request) { request = put(durable.controls, id, { id, action, args, expiresAt: Date.now() + 115_000, binding: params._serviceBinding ?? null }); persist(); }
      const deadline = Date.now() + 115_000;
      while (!request.done && !isStopping() && Date.now() < deadline) await sleep(25);
      if (!request.done) throw new Error('Scoped control pending; inspect the same request ID before retry');
      if (request.error) throw new Error(request.error); return request.result ?? null;
    }
    if (action === 'take-control') {
      assertService(params);
      return Object.values(durable.controls).filter(r => !r.done && sameBinding(r.binding, durable.serviceBinding)).map(({ id, action, args, binding }) => ({ id, action, args, binding }));
    }
    if (action === 'claim-control') {
      assertService(params);
      const id = required(params.id, 'id'), request = own(durable.controls, id);
      if (!request || request.done || !sameBinding(request.binding, params._serviceBinding)) throw new Error('Pi control attachment expired');
      if (durable.executingControl && durable.executingControl !== id) throw new Error('Another Pi control is executing');
      durable.executingControl = id; persist(); return { claimed: true };
    }
    if (action === 'finish-control') {
      assertService(params);
      const request = own(durable.controls, required(params.id, 'id')); if (!request) throw new Error('Unknown control request');
      if (!sameBinding(request.binding, params._serviceBinding)) throw new Error('Pi control attachment expired');
      const result = { done: true, ...(params.error !== undefined ? { error: String(params.error) } : { result: params.result ?? null }) };
      if (request.done && JSON.stringify({ done: true, ...(request.error !== undefined ? { error: request.error } : { result: request.result }) }) !== JSON.stringify(result)) throw new Error('Control result conflicts with acknowledged result');
      Object.assign(request, result); if (durable.executingControl === request.id) durable.executingControl = undefined;
      persist(); return { acknowledged: true };
    }
    throw new Error(`Unknown Pi service control: ${action}`);
  }
  const actions = new Set(['bind-service', 'unbind-service', 'control', 'take-control', 'claim-control', 'finish-control']);
  return { handles: action => actions.has(action), dispatch, assertMutation, mutate };
}

async function serve(raw) {
  const spec = { ...raw };
  for (const key of ['key', 'instance', 'cwd', 'binary', 'model', 'effort', 'controlDir']) required(spec[key], key);
  for (const key of ['cwd', 'controlDir']) if (!isAbsolute(spec[key])) throw new Error(`${key} must be absolute`);
  spec.cwd = realpathSync(spec.cwd);
  if (!['lead', 'lane'].includes(spec.role)) throw new Error('role must be lead or lane');
  if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(spec.effort)) throw new Error('Invalid Pi thinking effort');
  const controlDir = realpathSync((mkdirSync(spec.controlDir, { recursive: true, mode: 0o700 }), spec.controlDir));
  chmodSync(controlDir, 0o700);
  const manifestPath = join(controlDir, 'host.json'), statePath = join(controlDir, 'state.json');
  const prior = existsSync(manifestPath) ? read(manifestPath) : undefined;
  if (prior && (prior.instance !== spec.instance || prior.key !== spec.key || prior.cwd !== spec.cwd)) throw new Error('Control directory belongs to another Pi identity');
  // A live PID is a fence even while its request spool is starting.
  if (prior?.pid) { try { process.kill(prior.pid, 0); throw new Error('Pi host already owns this control directory'); } catch (e) { if (e.code !== 'ESRCH') throw e; } }
  const verified = upstream(spec.binary);
  const releaseLease = acquireLease(join(controlDir, 'owner.json'));
  // The native upstream profile owns provider auth, models and extensions. The
  // host/control/session identity is private; never fork credentials per host.
  const agentDir = resolve(spec.agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'));
  const env = runtimeEnvironment(agentDir, controlDir, spec.instance);
  const version = spawnSync(process.execPath, [verified.executable, '--version'], { cwd: spec.cwd, env, encoding: 'utf8', timeout: TIMEOUT });
  if (version.status !== 0 || version.stdout.trim() !== verified.version) throw new Error('Upstream Pi CLI version verification failed');
  const extension = writeBridge(controlDir, spec.instance);
  let durable = existsSync(statePath) ? read(statePath) : { instance: spec.instance, held: false, operations: {}, controls: {} };
  if (durable.instance !== spec.instance) throw new Error('Persisted state belongs to another instance');
  const persist = () => atomic(statePath, durable);
  const serviceController = createServiceController(durable, persist, () => {
    if (existsSync(manifestPath)) atomic(manifestPath, { ...read(manifestPath), serviceBinding: durable.serviceBinding });
  }, () => stopping);
  const { assertMutation } = serviceController;
  persist();
  const sessionFile = spec.sessionFile || prior?.sessionFile;
  if (spec.sessionFile && !existsSync(spec.sessionFile)) throw new Error('Requested Pi session file is missing');
  if (sessionFile && !isAbsolute(sessionFile)) throw new Error('sessionFile must be absolute');
  const instructions = join(controlDir, 'instructions.md');
  const args = [verified.executable, '--mode', 'rpc', '--agent-dir', agentDir, '--session-dir', join(controlDir, 'sessions'),
    '--extension', extension, '--model', spec.model, '--thinking', spec.effort,
    '--append-system-prompt', spec.role === 'lead' && existsSync(instructions) ? instructions : `You are Iyen ${spec.role} ${spec.key}. Use the iyen_control tool or scoped iyen CLI for service actions. Follow your assigned brief; lifecycle and messenger authority is enforced by the service. Do not start unregistered workers.`,
    ...(sessionFile && existsSync(sessionFile) ? ['--session', sessionFile] : spec.sessionId || prior?.sessionId ? ['--session-id', spec.sessionId || prior.sessionId] : [])];
  const child = spawn(process.execPath, args, { cwd: spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map(), approvals = new Map();
  let identity, running = false, failed = false, stopping = false, activeTurnId, poller, closing;
  let serial = Promise.resolve();
  const exclusive = fn => { const pending = serial.then(fn); serial = pending.catch(() => {}); return pending; };
  const writeRpc = data => { if (!child.stdin.writable || child.exitCode !== null || child.signalCode !== null) throw new Error('Pi runtime unavailable'); child.stdin.write(JSON.stringify(data) + '\n'); };
  const rpc = (type, fields = {}) => new Promise((resolveRpc, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`Pi RPC ${type} timed out`)); }, TIMEOUT);
    waiting.set(id, { resolve: value => { clearTimeout(timer); resolveRpc(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    try { writeRpc({ id, type, ...fields }); } catch (e) { waiting.delete(id); clearTimeout(timer); reject(e); }
  });
  const output = text => process.stdout.write(text);
  lines(child.stdout, line => {
    const event = JSON.parse(line);
    if (event.type === 'response') {
      const pending = waiting.get(event.id); if (!pending) return; waiting.delete(event.id);
      event.success ? pending.resolve(event.data) : pending.reject(new Error(event.error || `Pi ${event.command} failed`));
    } else if (event.type === 'extension_ui_request') {
      if (['select', 'confirm', 'input', 'editor'].includes(event.method)) approvals.set(event.id, { request: event, expires: event.timeout ? Date.now() + event.timeout : undefined });
      output(`\n[Pi UI] ${JSON.stringify(event)}\n`);
    } else if (event.type === 'agent_start') { running = true; failed = false; }
    else if (event.type === 'agent_settled') { running = false; activeTurnId = undefined; approvals.clear(); }
    else if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') output(event.assistantMessageEvent.delta);
    else if (event.type === 'message_end' && event.message?.role === 'assistant') {
      output('\n'); if (event.message.stopReason === 'error') { failed = true; output(`[Pi error] ${event.message.errorMessage || 'Assistant failed'}\n`); }
    } else if (event.type === 'tool_execution_start') output(`\n[Pi tool] ${event.toolName}\n`);
    else if (event.type === 'extension_error') { failed = true; output(`[Pi extension error] ${JSON.stringify(event)}\n`); }
  }, error => { failed = true; process.stderr.write(errorText(error) + '\n'); child.kill(); });
  child.stderr.on('data', chunk => process.stderr.write(chunk));
  child.stdin.on('error', () => { if (!stopping) failed = true; });
  const exited = new Promise(resolveExit => {
    child.on('error', error => { failed = true; for (const p of waiting.values()) p.reject(error); waiting.clear(); resolveExit(); });
    child.on('exit', () => { failed = !stopping; running = false; for (const p of waiting.values()) p.reject(new Error('Pi runtime exited')); waiting.clear(); resolveExit(); });
  });
  function entries() {
    if (!identity?.sessionFile || !existsSync(identity.sessionFile)) return [];
    const bytes = readFileSync(identity.sessionFile, 'utf8');
    if (!bytes.endsWith('\n')) throw new Error('Pi session has an incomplete JSONL record');
    const all = bytes.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (all[0]?.type !== 'session' || all[0]?.id !== identity.sessionId || all[0]?.cwd !== spec.cwd) throw new Error('Pi session JSONL identity mismatch');
    return all.slice(1);
  }
  function failures() {
    const origin = new Map(), failedTurns = new Map();
    for (const entry of entries()) {
      const message = entry.type === 'message' ? entry.message : undefined;
      const user = message?.role === 'user' ? entry.id : origin.get(entry.parentId);
      if (!user) continue;
      origin.set(entry.id, user);
      if (message?.role === 'assistant' && message.stopReason === 'error') {
        // Provider errors may contain request bodies or credentials. Only the
        // durable native outcome and exact originating entry leave the host.
        const turnId = `pi-entry:${identity.sessionId}:${user}`;
        failedTurns.set(turnId, { turnId, error:{ message:'Pi provider returned an error' } });
      }
    }
    return [...failedTurns.values()];
  }
  function reconcile(operationId, text) {
    const op = own(durable.operations, required(operationId, 'operationId'));
    if (!op) return {};
    if (text !== undefined && (typeof text !== 'string' || hash(text) !== op.hash)) throw new Error('operationId reused with different text');
    const candidates = entries().filter(entry => entry.type === 'message' && entry.message?.role === 'user' && !op.before.includes(entry.id) &&
      (typeof entry.message.content === 'string' ? entry.message.content : entry.message.content?.filter(c => c.type === 'text').map(c => c.text).join('')) === op.text);
    // Later operations with the same text are excluded by their known receipts.
    const owned = new Set(Object.entries(durable.operations).filter(([id]) => id !== operationId).map(([, other]) => other.entryId).filter(Boolean));
    const exact = op.entryId ? candidates.filter(e => e.id === op.entryId) : candidates.filter(e => !owned.has(e.id));
    if (exact.length > 1) throw new Error('Ambiguous Pi session receipt; explicit reconciliation required');
    if (!exact.length) { if (op.entryId) throw new Error('Previously accepted Pi receipt is absent from session JSONL'); return {}; }
    const turnId = `pi-entry:${identity.sessionId}:${exact[0].id}`;
    if (!op.entryId) {
      const fd = openSync(identity.sessionFile, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      op.entryId = exact[0].id; op.turnId = turnId; persist();
    }
    return { turnId };
  }
  const refresh = async () => {
    const state = await rpc('get_state');
    if (state.sessionId !== identity.sessionId || state.sessionFile !== identity.sessionFile) throw new Error('Live Pi session identity changed');
    running = Boolean(state.isStreaming || state.isCompacting); return state;
  };
  function pruneApprovals() { for (const [id, value] of approvals) if (value.expires && value.expires <= Date.now()) approvals.delete(id); }
  function snapshot() {
    pruneApprovals();
    return { ...identity, threadId: identity.sessionId, state: stopping ? 'stopped' : failed ? 'failed' : approvals.size ? 'waiting_approval' : running ? 'running' : 'idle',
      steerReady: running && !durable.held && !failed && !approvals.size && !stopping && !Object.values(durable.operations).some(op => !op.entryId),
      activeTurnId, goal: null, serviceBinding: durable.serviceBinding ?? null, held: durable.held, inputReady: !durable.held && !failed && !running && !approvals.size && !stopping };
  }
  async function input(params) {
    const operationId = required(params.operationId, 'operationId'), text = required(params.text, 'text');
    if (Object.hasOwn(durable.operations, operationId)) {
      const receipt = reconcile(operationId, text); if (receipt.turnId) return receipt;
      throw new Error('Input outcome unknown; operation will not be replayed');
    }
    await refresh();
    assertMutation(params);
    const canSteer = params.steer === true && snapshot().steerReady;
    if (!snapshot().inputReady && !canSteer) throw new Error('Pi runtime is held, busy, failed or awaiting approval');
    if (Object.entries(durable.operations).some(([id, op]) => !op.entryId && !reconcile(id).turnId)) throw new Error('An unresolved input prevents further dispatch');
    put(durable.operations, operationId, { text, hash: hash(text), before: entries().map(e => e.id) }); persist();
    const accepted = await rpc('prompt', { message: text, ...(canSteer ? {streamingBehavior:'steer'} : {}) });
    if (canSteer && accepted?.disposition === 'queued') return reconcile(operationId, text);
    if (accepted?.disposition && accepted.disposition !== 'started') throw new Error('Pi prompt did not start a user turn; inspect operation before recovery');
    const deadline = Date.now() + TIMEOUT;
    do {
      const receipt = reconcile(operationId, text);
      if (receipt.turnId) { activeTurnId = running ? receipt.turnId : undefined; return receipt; }
      if (child.exitCode !== null) break;
      await sleep(20);
    } while (Date.now() < deadline);
    throw new Error('Pi accepted input without a durable user entry; outcome unknown, never replay automatically');
  }
  function shutdown() {
    if (closing) return closing;
    closing = (async () => {
    stopping = true; durable.held = true; persist();
    let abortTimer;
    try { await Promise.race([(async () => { await rpc('clear_queue'); await rpc('abort'); })(), new Promise(r => { abortTimer = setTimeout(r, 1000); })]); } catch {} finally { clearTimeout(abortTimer); }
    child.kill('SIGTERM');
    let killTimer;
    try { await Promise.race([exited, new Promise(r => { killTimer = setTimeout(r, 1500); })]); } finally { clearTimeout(killTimer); }
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    clearInterval(poller);
    if (existsSync(manifestPath) && read(manifestPath).pid === process.pid) atomic(manifestPath, { ...identity, pid: null, stopped: true });
    releaseLease();
    process.stdin.destroy();
    })();
    return closing;
  }
  async function dispatch(action, params, guarded = false) {
    if (!guarded && ['input', 'hold', 'release', 'stop', 'approval'].includes(action)) {
      return serviceController.mutate(params, () => dispatch(action, params, true));
    }
    if (serviceController.handles(action)) return serviceController.dispatch(action, params);
    if (['input', 'hold', 'release', 'stop', 'approval'].includes(action)) assertMutation(params);
    if (action === 'failures') return failures();
    if (action === 'operation') return reconcile(params.operationId, params.text);
    if (action === 'approvals') { pruneApprovals(); return [...approvals].map(([id, { request, expires }]) => ({ id, request, ...(expires ? {expiresAt: new Date(expires).toISOString()} : {}) })); }
    if (action === 'approval') {
      pruneApprovals(); const request = approvals.get(params.id)?.request; if (!request) throw new Error('Unknown or expired Pi UI request');
      if (params.expectedRequest && !isDeepStrictEqual(params.expectedRequest, request)) throw new Error('Native dialog changed');
      let response = params.response;
      if (typeof response === 'boolean') response = { confirmed: response };
      else if (typeof response === 'string') response = { value: response };
      if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error('Invalid Pi UI response');
      if (!response.cancelled && (request.method === 'confirm' ? typeof response.confirmed !== 'boolean' : typeof response.value !== 'string')) throw new Error('Pi UI response does not match request method');
      if (request.method === 'select' && !response.cancelled && !request.options.includes(response.value)) throw new Error('Invalid Pi UI selection');
      writeRpc({ ...response, type: 'extension_ui_response', id: params.id }); approvals.delete(params.id); return { applied: true };
    }
    if (action === 'inspect') { if (!failed && !stopping) await refresh(); return snapshot(); }
    if (action === 'input') return exclusive(() => input(params));
    if (action === 'hold') {
      // Fence synchronously before waiting for an in-flight input receipt.
      durable.held = true; persist();
      return exclusive(async () => { assertMutation(params); await rpc('clear_queue'); await rpc('abort'); await refresh(); approvals.clear(); return snapshot(); });
    }
    if (action === 'release') return exclusive(async () => { await refresh(); assertMutation(params); if (failed) throw new Error('Failed Pi runtime cannot be released'); durable.held = false; persist(); return snapshot(); });
    if (action === 'stop') { await shutdown(); return { stopped: true }; }
    throw new Error(`Unknown Pi host action: ${action}`);
  }
  try {
    const state = await rpc('get_state');
    if (!state.sessionId || !state.sessionFile || !isAbsolute(state.sessionFile)) throw new Error('Pi did not return a persistent session identity');
    const nativeModel = state.model;
    if (!nativeModel || (nativeModel.id !== spec.model && `${nativeModel.provider}/${nativeModel.id}` !== spec.model) || state.thinkingLevel !== spec.effort)
      throw new Error('Upstream Pi selected a different model or thinking level');
    const expectedId = spec.sessionId || prior?.sessionId;
    if (expectedId && state.sessionId !== expectedId) throw new Error('Pi resumed a different session ID');
    if (sessionFile && existsSync(sessionFile) && state.sessionFile !== sessionFile) throw new Error('Pi resumed a different session file');
    identity = { key: spec.key, instance: spec.instance, cwd: spec.cwd, sessionId: state.sessionId, sessionFile: state.sessionFile,
      model: spec.model, effort: spec.effort, binary: verified.executable, binaryVersion: verified.version, controlDir, agentDir, role: spec.role };
    entries();
    const bootId = randomUUID(), requests = join(controlDir, 'requests'), responses = join(controlDir, 'responses');
    for (const dir of [requests, responses]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const processing = new Set();
    const poll = () => {
      for (const name of readdirSync(requests).filter(name => /^[a-f0-9-]+\.json$/.test(name))) {
        if (processing.has(name)) continue;
        processing.add(name);
        const path = join(requests, name);
        Promise.resolve().then(() => {
          const request = read(path);
          if (request.instance !== spec.instance || request.bootId !== bootId) throw new Error('Pi host instance or boot mismatch');
          return dispatch(request.action, request.args || {});
        }).then(result => atomic(join(responses, name), { ok: true, result }), error => atomic(join(responses, name), { ok: false, error: errorText(error) }))
          .catch(error => process.stderr.write(errorText(error) + '\n'))
          .finally(() => { try { unlinkSync(path); } catch {} processing.delete(name); });
      }
    };
    poller = setInterval(poll, 20);
    atomic(manifestPath, { ...identity, pid: process.pid, bootId, serviceBinding: durable.serviceBinding ?? null });
    output(`[Iyen Pi] ${spec.key} ${state.sessionId}\nText submits a prompt. /status /hold /release /approvals /approve ID JSON /quit\n`);
    lines(process.stdin, line => {
      const terminal = async () => {
        if (line === '/quit') return dispatch('stop', { _interactive: true });
        if (['/status', '/hold', '/release', '/approvals'].includes(line)) return dispatch(line === '/status' ? 'inspect' : line.slice(1), { _interactive: true });
        if (line.startsWith('/approve ')) { const match = /^\/approve (\S+) (.+)$/.exec(line); if (!match) throw new Error('Use /approve ID JSON'); return dispatch('approval', { id: match[1], response: JSON.parse(match[2]), _interactive: true }); }
        return dispatch('input', { operationId: randomUUID(), text: line, _interactive: true });
      };
      terminal().then(result => output(`\n[Iyen] ${JSON.stringify(result)}\n`), error => output(`\n[Iyen error] ${errorText(error)}\n`));
    });
    process.on('SIGTERM', () => shutdown().catch(() => process.exit(1)));
    process.on('SIGINT', () => shutdown().catch(() => process.exit(1)));
    await exited;
    if (!stopping) { failed = true; durable.held = true; persist(); await shutdown(); process.exitCode = 1; }
  } catch (error) { await shutdown(); throw error; }
}

async function stdinJson() {
  if (process.stdin.isTTY) return {};
  let text = ''; for await (const chunk of process.stdin) { text += chunk; if (text.length > 16 * 1024 * 1024) throw new Error('Input too large'); }
  return text.trim() ? JSON.parse(text) : {};
}
// Resolve file arguments on the machine where Pi invoked its scoped command.
function commandFiles(argv) {
  const files = Object.create(null);
  let remaining = 1024 * 1024;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') break;
    const option = /^(--(?:text-file|brief|response-file|handoff-file))(?:=(.*))?$/.exec(argv[i]);
    if (!option) continue;
    const path = required(option[2] ?? argv[++i], option[1]);
    if (Object.hasOwn(files, path)) continue;
    const fd = openSync(path, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > remaining) throw new Error('Expected regular command files totaling at most 1 MiB');
      const bytes = readFileSync(fd);
      remaining -= bytes.length;
      if (remaining < 0) throw new Error('Scoped command files exceed 1 MiB');
      files[path] = bytes.toString('utf8');
    } finally { closeSync(fd); }
  }
  return files;
}
async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'verify') {
    const pkg = upstream(args[0]);
    const probe = spawnSync(process.execPath, [pkg.executable, '--version'], {encoding:'utf8', timeout:10000});
    if (probe.status !== 0 || probe.stdout.trim() !== pkg.version) throw new Error('Pi executable version does not match its package');
    process.stdout.write(JSON.stringify({ version:pkg.version, node:process.version }) + '\n');
    return;
  }
  if (mode === 'serve') return serve(JSON.parse(Buffer.from(required(args[0], 'bootstrap'), 'base64url').toString()));
  if (mode === 'call') { const [dir, instance, action] = args; required(dir, 'controlDir'); required(instance, 'instance'); required(action, 'action'); const result = await call(dir, instance, action, await stdinJson()); process.stdout.write(JSON.stringify(result) + '\n'); return; }
  if (mode === 'cli') {
    const [dir, instance, ...argv] = args;
    if (!argv.length) argv.push('help');
    const { code, result } = await call(dir, instance, 'control', {
      id: randomUUID(), action: 'cli', args: { argv, files: commandFiles(argv) }
    }, 120_000);
    if (!Number.isInteger(code)) throw new Error('Missing scoped command result');
    process.exitCode = code;
    if (result !== undefined) process.stdout.write((typeof result === 'string' && !argv.includes('--json') ? result : JSON.stringify(result, null, 2)) + '\n');
    return;
  }
  throw new Error('Usage: host.mjs serve BASE64URL | call DIR INSTANCE ACTION | cli DIR INSTANCE COMMAND [ARGS]');
}
if (process.argv[1] === '-' || (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF))) main().catch(error => { process.stderr.write(errorText(error) + '\n'); process.exitCode = 1; });

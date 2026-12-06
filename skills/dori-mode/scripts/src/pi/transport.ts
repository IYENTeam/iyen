import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import type { Ran, RunOptions } from "../run.ts";
import type { PiConfig, PiLaunch, PiMachine, PiTarget } from "./types.ts";

type ServiceCalls = (target: PiTarget, action: string, args: any) => Promise<any>;
const serviceCalls = new AsyncLocalStorage<ServiceCalls>();
export const withPiServiceCalls = <T>(authorize: ServiceCalls, effect: () => Promise<T>): Promise<T> => serviceCalls.run(authorize, effect);

const HC = "hc";
const RPC_MS = 35_000;
const LABEL = "dori.pi.";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0 && !value.includes("\0");
const absolute = (value: unknown): value is string => nonempty(value) && isAbsolute(value) && normalize(value) === value;
const control = (machine: PiMachine, instance: string) => join(machine.root, hash(instance));
const fingerprint = (target: Omit<PiTarget, "address" | "sessionId" | "sessionFile">) =>
  hash([target.machine ?? "", target.instance, target.cwd, target.key, target.controlDir, target.node]);

function machineConfig(cfg: PiConfig, on?: string): PiMachine {
  if (on !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(on)) throw new Error("Invalid Pi machine name");
  const machine = on === undefined ? cfg.local : Object.hasOwn(cfg.machines, on) ? cfg.machines[on] : undefined;
  if (!machine || ![machine.binary, machine.node, machine.root].every(absolute) || machine.root === "/") throw new Error("Explicit Pi machine binary, node and private root required");
  return machine;
}
function addressMachine(address: string): string | undefined {
  const match = /^(?:([a-zA-Z0-9][a-zA-Z0-9_.-]*)\/)?(t\d+[a-z0-9]*)$/.exec(address);
  if (!match) throw new Error("An exact Pi hc terminal address is required");
  return match[1];
}
function validateTarget(target: PiTarget): void {
  if (addressMachine(target.address) !== target.machine || ![target.instance, target.key, target.sessionId].every(nonempty) ||
    ![target.sessionFile, target.cwd, target.controlDir, target.node].every(absolute) ||
    dirname(target.controlDir) === "/" || target.controlDir !== join(dirname(target.controlDir), hash(target.instance))) throw new Error("Invalid Pi target identity");
}
function parsed<T>(result: Ran, label: string): T {
  if (result.code !== 0) throw new Error(`${label} failed (${result.code}); outcome unknown`);
  try { return JSON.parse(result.out) as T; }
  catch { throw new Error(`${label} returned invalid JSON; outcome unknown`); }
}

/** Payloads travel on stdin, including command arguments and host call data. No shell is involved. */
async function hc(argv: readonly string[], opts: RunOptions = {}, input?: string): Promise<Ran> {
  if (opts.signal?.aborted) return { code: 124, out: "", err: "cancelled" };
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([HC, ...argv], { env: process.env, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe",
      timeout: opts.timeoutMs ?? RPC_MS, killSignal: "SIGKILL" });
  } catch { return { code: 127, out: "", err: "hc unavailable" }; }
  const cancel = () => { try { child.kill("SIGKILL"); } catch {} };
  opts.signal?.addEventListener("abort", cancel, { once: true });
  if (opts.signal?.aborted) cancel();
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
    return { code: child.signalCode ? 124 : code, out: out.trim(), err: err.trim() };
  } finally { opts.signal?.removeEventListener("abort", cancel); }
}

// This fixed Node program executes on the selected machine. Never inspect remote paths locally.
const EXEC = String.raw`
const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
try {
  const p = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (p.cwd && (!path.isAbsolute(p.cwd) || fs.realpathSync(p.cwd) !== p.cwd || fs.realpathSync(process.cwd()) !== p.cwd)) throw Error('Target cwd mismatch');
  for (const entry of p.privatePaths || []) {
    const s = fs.lstatSync(entry.path);
    if (s.isSymbolicLink() || (entry.directory ? !s.isDirectory() : !s.isFile()) || (s.mode & 0o077) || (process.getuid && s.uid !== process.getuid()) || fs.realpathSync(entry.path) !== entry.path) throw Error('Unsafe Pi private path');
  }
  const r = cp.spawnSync(p.argv[0], p.argv.slice(1), { cwd: p.cwd, env: { ...process.env, ...p.env }, input: p.input, encoding: 'utf8', timeout: p.timeoutMs, maxBuffer: 16 * 1024 * 1024, shell: false });
  process.stdout.write(JSON.stringify({ code: r.error ? (r.error.code === 'ETIMEDOUT' ? 124 : 127) : r.status === null ? 124 : r.status, out: r.stdout || '', err: r.stderr || (r.error ? r.error.message : '') }));
} catch { process.stderr.write('Machine execution failed'); process.exitCode = 1; }
`;
async function execute(machine: Pick<PiMachine, "node">, on: string | undefined, argv: readonly string[], opts: RunOptions = {}, input?: string, privatePaths?: { path: string; directory?: boolean }[]): Promise<Ran> {
  if (!argv.length || !nonempty(argv[0]) || !argv.every(value => typeof value === "string" && !value.includes("\0")) || opts.cwd !== undefined && !absolute(opts.cwd)) throw new Error("Invalid Pi machine command/cwd");
  const timeoutMs = Math.min(590_000, Math.max(1, opts.timeoutMs ?? RPC_MS));
  const result = await hc(["exec", ...(on ? ["--on", on] : []), ...(opts.cwd ? ["--cwd", opts.cwd] : []), "--timeout", String(Math.ceil(timeoutMs / 1000)), "--stdin", "--", machine.node, "-e", EXEC],
    { timeoutMs: timeoutMs + 2_000, signal: opts.signal }, JSON.stringify({ argv, cwd: opts.cwd, env: opts.env, input, timeoutMs, privatePaths }));
  if (result.code !== 0) return result;
  const value = parsed<Ran>(result, "Pi machine execution");
  if (!value || !Number.isInteger(value.code) || typeof value.out !== "string" || typeof value.err !== "string") throw new Error("Invalid Pi machine execution result");
  return value;
}
export async function machineRun(cfg: PiConfig, on: string | undefined, argv: readonly string[], opts?: RunOptions, input?: string): Promise<Ran> {
  return execute(machineConfig(cfg, on), on, argv, opts, input);
}

const DEPLOY = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
let temp;
try {
  const p = JSON.parse(fs.readFileSync(0, 'utf8'));
  fs.mkdirSync(p.root, { recursive: true, mode: 0o700 });
  const privatePath = (name, directory) => {
    const s = fs.lstatSync(name);
    if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile()) || (s.mode & 0o077) || (process.getuid && s.uid !== process.getuid()) || fs.realpathSync(name) !== name) throw Error('Unsafe Pi private path');
  };
  privatePath(p.root, true);
  if (p.instructions) {
    fs.mkdirSync(p.controlDir,{ recursive:true, mode:0o700 });
    privatePath(p.controlDir,true);
    const prompt = path.join(p.controlDir, 'instructions.md');
    temp = path.join(p.controlDir, '.prompt-' + crypto.randomUUID());
    fs.writeFileSync(temp, p.instructions, {mode:0o600, flag:'wx'});
    fs.renameSync(temp,prompt); temp = undefined;
  }
  const file = path.join(p.root, 'host.mjs');
  if (fs.existsSync(file) || (() => { try { fs.lstatSync(file); return true; } catch { return false; } })()) privatePath(file, false);
  temp = path.join(p.root, '.host-' + crypto.randomUUID());
  fs.writeFileSync(temp, p.source, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file); temp = undefined;
  process.stdout.write(JSON.stringify({ deployed: true }));
} catch { process.stderr.write('Pi host deployment failed'); process.exitCode = 1; }
finally { if (temp) { try { fs.unlinkSync(temp); } catch {} } }
`;

type Terminal = { address: string; state: string; cwd: string; labels: Record<string, string>;
  reason?: string | null; keep?: boolean; foreground?: { cwd?: string; name?: string } | null };
type Listing = Terminal[] | { terminals: Terminal[]; machines?: { name: string; state?: string; status?: string }[] };
function listingRows(value: Listing, on?: string): Terminal[] {
  const rows = Array.isArray(value) ? value : value?.terminals;
  if (!Array.isArray(rows)) throw new Error("Invalid Pi terminal listing; outcome unknown");
  if (on && (Array.isArray(value) || !value.machines?.some(machine => machine.name === on && (machine.state ?? machine.status) === "connected")))
    throw new Error("Pi machine observation unavailable; outcome unknown");
  return rows;
}
async function listing(on?: string, timeoutMs = RPC_MS): Promise<Terminal[]> {
  return listingRows(parsed<Listing>(await hc(["ls", "--all", "--json"], { timeoutMs }), "Pi terminal listing"), on);
}
function finalExit(value: Terminal): boolean {
  return value.state === "finished" && ["exited", "killed"].includes(value.reason ?? "");
}
function launchLabels(target: Omit<PiTarget, "address" | "sessionId" | "sessionFile">): Record<string, string> {
  return { "dori.managed": "1", "dori.backend": "hc-pi", [`${LABEL}instance`]: target.instance, [`${LABEL}key`]: target.key,
    [`${LABEL}cwd`]: target.cwd, [`${LABEL}control-dir`]: target.controlDir, [`${LABEL}node`]: target.node, [`${LABEL}fingerprint`]: fingerprint(target) };
}
// Linux reports Node's main thread name (node-MainThread) as the foreground program.
const isNodeProgram = (name: string, node: string) => ["node", "nodejs", basename(node)].some(program => name === program || name.startsWith(`${program}-`));
function verifyTerminal(terminal: Terminal, target: Omit<PiTarget, "sessionId" | "sessionFile">, live = true): void {
  if (!terminal || terminal.address !== target.address || !["live", "finished"].includes(terminal.state) || live && terminal.state !== "live" || terminal.cwd !== target.cwd ||
    terminal.foreground?.cwd && terminal.foreground.cwd !== target.cwd ||
    Object.entries(launchLabels(target)).some(([key, value]) => terminal.labels?.[key] !== value)) throw new Error("Pi terminal address/labels/fingerprint/cwd mismatch");
  // HC can retain labels while replacing a lost program with a recovery shell.
  // Those labels never grant authority over the replacement program.
  if (terminal.state === "live" && (terminal.keep === true || terminal.reason != null ||
    !terminal.foreground?.name || !isNodeProgram(terminal.foreground.name, target.node)))
    throw new Error("Pi terminal program identity/recovery mismatch; target retained");
}
async function terminal(target: Omit<PiTarget, "sessionId" | "sessionFile">, live = true, timeoutMs = RPC_MS): Promise<Terminal> {
  const deadline = Date.now() + timeoutMs;
  const read = async () => parsed<Terminal>(await hc(["get", "--json", target.address], { timeoutMs: Math.max(1, deadline-Date.now()) }), "Pi terminal inspection");
  let value = await read();
  // The HC address exists before its first foreground process sample.
  while (value.state === "live" && !value.foreground?.name && !value.keep && !value.reason && Date.now() < deadline) {
    await Bun.sleep(Math.min(75, Math.max(1, deadline-Date.now())));
    value = await read();
  }
  verifyTerminal(value, target, live);
  return value;
}
function verifySessionLabels(value: Terminal, target: PiTarget): void {
  if (value.labels[`${LABEL}session-id`] !== target.sessionId || value.labels[`${LABEL}session-file`] !== target.sessionFile) throw new Error("Pi terminal session identity mismatch");
}
function verifySnapshot(snapshot: any, target: Omit<PiTarget, "sessionId" | "sessionFile"> & Partial<Pick<PiTarget, "sessionId" | "sessionFile">>): void {
  if (!snapshot || snapshot.instance !== target.instance || snapshot.key !== target.key || snapshot.cwd !== target.cwd ||
    !nonempty(snapshot.sessionId) || snapshot.threadId !== snapshot.sessionId || !absolute(snapshot.sessionFile) ||
    target.sessionId && snapshot.sessionId !== target.sessionId || target.sessionFile && snapshot.sessionFile !== target.sessionFile) throw new Error("Pi host native session identity mismatch");
}
async function hostCall<T>(target: Omit<PiTarget, "sessionId" | "sessionFile">, action: string, args: unknown = {}, timeoutMs = RPC_MS): Promise<T> {
  const root = dirname(target.controlDir), host = join(root, "host.mjs");
  const result = await execute({ node: target.node }, target.machine, [target.node, host, "call", target.controlDir, target.instance, action],
    { cwd: target.cwd, timeoutMs }, JSON.stringify(args), [{ path: root, directory: true }, { path: host }, { path: target.controlDir, directory: true }]);
  return parsed<T>(result, `Pi host ${action}`);
}
export async function callPi<T = any>(target: PiTarget, action: string, args?: any): Promise<T> {
  validateTarget(target);
  if (!nonempty(action) || !/^[a-z][a-z-]*$/.test(action)) throw new Error("Invalid Pi host action");
  verifySessionLabels(await terminal(target), target);
  const snapshot = await hostCall<any>(target, "inspect");
  verifySnapshot(snapshot, target);
  if (action === "inspect") return snapshot;
  // Recheck the terminal after the asynchronous identity read, before sending a mutation.
  verifySessionLabels(await terminal(target), target);
  const authorize = serviceCalls.getStore();
  return hostCall<T>(target, action, authorize ? await authorize(target, action, args) : args);
}

/** Positive HC evidence only: a failed get is followed by an unfiltered,
 * connected-machine listing. Transport failure is never evidence of absence. */
async function observedTerminal(target: Omit<PiTarget, "sessionId" | "sessionFile">, timeoutMs = RPC_MS): Promise<Terminal | undefined> {
  const result = await hc(["get", "--json", target.address], { timeoutMs });
  if (result.code === 0) {
    const value = parsed<Terminal>(result, "Pi terminal inspection");
    verifyTerminal(value, target, false);
    return value;
  }
  const rows = await listing(target.machine, timeoutMs);
  if (rows.some(row => row.address === target.address)) throw new Error("Pi terminal inspection failed; outcome unknown");
  for (const row of rows) {
    if (addressMachine(row.address) !== target.machine) continue;
    const full = parsed<Terminal>(await hc(["get", "--json", row.address], { timeoutMs }), "Pi terminal absence reconciliation");
    if (full.address !== row.address) throw new Error("Pi terminal address mismatch; outcome unknown");
    if (full.labels?.[`${LABEL}instance`] === target.instance || full.labels?.[`${LABEL}fingerprint`] === fingerprint(target))
      throw new Error("Pi launch identity exists at another address; exit unconfirmed");
  }
}
export async function exitedPi(target: PiTarget): Promise<boolean> {
  validateTarget(target);
  const value = await observedTerminal(target);
  if (!value) return true;
  verifySessionLabels(value, target);
  if (value.state === "live") return false;
  if (!finalExit(value)) throw new Error("Pi terminal exit unconfirmed; target retained");
  return true;
}
async function removeTerminal(target: Omit<PiTarget, "sessionId" | "sessionFile"> & Partial<Pick<PiTarget, "sessionId" | "sessionFile">>, kill: boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const check = async () => {
    const value = await observedTerminal(target, Math.max(1, deadline - Date.now()));
    if (value && target.sessionId && target.sessionFile) verifySessionLabels(value, target as PiTarget);
    return value;
  };
  const before = await check();
  if (!before) return;
  if (before.state === "live" && kill) {
    // A fresh host proof is required even for cleanup of our own failed start.
    verifySnapshot(await hostCall(target, "inspect", {}, Math.max(1, deadline - Date.now())), target);
    const fresh = await check();
    if (!fresh) return;
    if (fresh.state === "live") parsed<unknown>(await hc(["kill", "--json", target.address], { timeoutMs: Math.max(1, deadline - Date.now()) }), "Pi terminal cleanup");
  }
  for (;;) {
    if (Date.now() >= deadline) throw new Error("Pi terminal exit unconfirmed; target retained");
    let value: Terminal | undefined;
    try { value = await check(); }
    catch (error) {
      if (Date.now() >= deadline) throw new Error("Pi terminal exit unconfirmed; target retained", { cause: error });
      throw error;
    }
    if (!value) return;
    if (value.state !== "live") {
      if (!finalExit(value)) throw new Error("Pi terminal exit unconfirmed; target retained");
      break;
    }
    if (Date.now() >= deadline) throw new Error("Pi terminal exit unconfirmed; target retained");
    await Bun.sleep(Math.min(100, deadline - Date.now()));
  }
  parsed<unknown>(await hc(["rm", "--json", target.address], { timeoutMs: Math.max(1, deadline - Date.now()) }), "Pi terminal removal");
}
export async function stopPi(target: PiTarget): Promise<void> {
  if (!await exitedPi(target)) {
    const result = await callPi<{ stopped: boolean }>(target, "stop");
    if (result?.stopped !== true) throw new Error("Pi stop unconfirmed; target retained");
  }
  await removeTerminal(target, false, 5_000);
}

async function launches(target: Omit<PiTarget, "address" | "sessionId" | "sessionFile">): Promise<Terminal[]> {
  const all = await listing(target.machine);
  // hc ls may include multiple machines; an unqualified address is never a remote match.
  const matches: Terminal[] = [];
  for (const row of all) {
    if (addressMachine(row.address) !== target.machine) continue;
    // hc ls omits labels in its compact JSON. Inspect the returned exact
    // address before deciding whether a previous launch already exists.
    const full = parsed<Terminal>(await hc(["get","--json",row.address]), "Pi terminal reconciliation");
    if (full.labels?.[`${LABEL}fingerprint`] === fingerprint(target) || full.labels?.[`${LABEL}instance`] === target.instance) {
      verifyTerminal(full, { ...target, address: row.address }, false);
      matches.push(full);
    }
  }
  return matches;
}
// The service reads its configured Iyen persona locally. Only a selected lead
// receives this context, via a private file on that machine (never hc argv).
export function leadInstructions(cfg: PiConfig): string {
  const skill = readFileSync(new URL("../../../../iyen/SKILL.md", import.meta.url), "utf8");
  const dir = cfg.common.personaDir;
  const persona = dir ? ["IDENTITY.md","SOUL.md","USER.md"].map(file => join(dir,file))
    .filter(path => existsSync(path)).map(path => readFileSync(path,"utf8")) : [];
  return [...persona, skill, "Use the scoped iyen executable in PATH wherever these instructions refer to BRIDGE."].join("\n\n");
}
/** Discover only the recorded launch and attest its native identity. Missing
 * session labels can be completed after fresh host proof; never launch here. */
export async function findPi(cfg: PiConfig, spec: PiLaunch): Promise<PiTarget | undefined> {
  const machine = machineConfig(cfg, spec.on);
  if (![spec.instance, spec.key, spec.model, spec.effort].every(nonempty) || !absolute(spec.cwd) ||
    !["lead", "lane"].includes(spec.role) || spec.role === "lead" && spec.key !== "lead" || spec.role === "lane" && spec.key === "lead" ||
    spec.sessionId !== undefined && !nonempty(spec.sessionId) || spec.sessionFile !== undefined && !absolute(spec.sessionFile)) throw new Error("Invalid Pi recovery launch identity");
  const base = { ...(spec.on ? { machine: spec.on } : {}), instance: spec.instance, cwd: spec.cwd, key: spec.key, controlDir: control(machine, spec.instance), node: machine.node };
  const found = await launches(base);
  if (found.length > 1) throw new Error("Pi launch outcome ambiguous; exact target retained");
  if (!found.length) return;
  const pending = { ...base, address: found[0]!.address };
  const value = await terminal(pending);
  const snapshot = await hostCall<any>(pending, "inspect");
  verifySnapshot(snapshot, { ...pending, sessionId: spec.sessionId, sessionFile: spec.sessionFile });
  if (snapshot.model !== spec.model || snapshot.effort !== spec.effort || !["idle", "running", "waiting_input", "waiting_approval"].includes(snapshot.state))
    throw new Error("Pi recovered launch model/effort/state mismatch");
  const target = { ...pending, sessionId: snapshot.sessionId, sessionFile: snapshot.sessionFile };
  const assertLabels = (row: Terminal) => {
    if (row.labels[`${LABEL}session-id`] !== undefined && row.labels[`${LABEL}session-id`] !== target.sessionId ||
      row.labels[`${LABEL}session-file`] !== undefined && row.labels[`${LABEL}session-file`] !== target.sessionFile) throw new Error("Pi terminal session identity mismatch");
  };
  assertLabels(value);
  const fresh = await terminal(target); assertLabels(fresh);
  if (fresh.labels[`${LABEL}session-id`] === undefined || fresh.labels[`${LABEL}session-file`] === undefined)
    parsed<unknown>(await hc(["label", "--json", target.address, `${LABEL}session-id=${target.sessionId}`, `${LABEL}session-file=${target.sessionFile}`]), "Pi recovery session labeling");
  verifySessionLabels(await terminal(target), target);
  return target;
}
export async function startPi(cfg: PiConfig, spec: PiLaunch): Promise<PiTarget> {
  const machine = machineConfig(cfg, spec.on);
  const startupMs = cfg.common.runtime.startupTimeoutMs;
  if (!Number.isFinite(startupMs) || startupMs <= 0 || startupMs > 590_000) throw new Error("Pi startup timeout must be bounded");
  if (![spec.key, spec.instance, spec.model, spec.effort].every(nonempty) || !absolute(spec.cwd) || !["lead", "lane"].includes(spec.role) ||
    spec.role === "lead" && spec.key !== "lead" || spec.role === "lane" && spec.key === "lead" ||
    spec.sessionFile !== undefined && !absolute(spec.sessionFile) || spec.sessionId !== undefined && !nonempty(spec.sessionId)) throw new Error("Explicit Pi launch identity, cwd, model and effort required");
  const base = { ...(spec.on === undefined ? {} : { machine: spec.on }), instance: spec.instance, cwd: spec.cwd, key: spec.key, controlDir: control(machine, spec.instance), node: machine.node };
  if ((await launches(base)).length) throw new Error("Pi launch instance already exists; reconcile its exact target before retrying");
  // Check both paths and executable resolution on the selected machine before creating a terminal.
  const probe = await machineRun(cfg, spec.on, [machine.node, "-e", "const fs=require('node:fs');fs.accessSync(process.argv[1],fs.constants.X_OK)", machine.binary], { cwd: spec.cwd });
  parsed<unknown>({ ...probe, out: probe.code === 0 ? "null" : probe.out }, "Pi target preflight");
  const source = readFileSync(new URL("./host.mjs", import.meta.url), "utf8");
  const instructions = spec.role === "lead" ? leadInstructions(cfg) : undefined;
  parsed<unknown>(await execute(machine, spec.on, [machine.node, "-e", DEPLOY], { cwd: spec.cwd }, JSON.stringify({ root: machine.root, controlDir: base.controlDir, source, instructions })), "Pi host deployment");
  const { on: _on, ...launch } = spec;
  const payload = Buffer.from(JSON.stringify({ ...launch, agentDir: machine.agentDir, binary: machine.binary, controlDir: base.controlDir })).toString("base64url");
  const made = await hc(["run", "--bg", "--json", ...(spec.on ? ["--on", spec.on] : []), "--no-parent", "--outlive-parent", "--no-notify", "--cwd", spec.cwd,
    ...Object.entries(launchLabels(base)).flatMap(([key, value]) => ["--label", `${key}=${value}`]), "--", machine.node, join(machine.root, "host.mjs"), "serve", payload],
    { timeoutMs: startupMs });
  let address: string | undefined;
  try { address = parsed<{ address: string }>(made, "Pi launch").address; } catch { /* A timed-out or failed launch may still have created one terminal. */ }
  if (address !== undefined && (typeof address !== "string" || addressMachine(address) !== spec.on)) throw new Error("Pi launch returned an unexpected machine/address; outcome unknown");
  if (!address) {
    const found = await launches(base);
    if (found.length !== 1) throw new Error("Pi launch outcome unknown or ambiguous; no replacement launched");
    address = found[0]!.address;
  }
  const pending = { ...base, address };
  const deadline = Date.now() + startupMs;
  try {
    for (;;) {
      await terminal(pending, true, Math.max(1, Math.min(RPC_MS, deadline - Date.now())));
      let snapshot: any;
      try { snapshot = await hostCall<any>(pending, "inspect", {}, Math.max(1, Math.min(RPC_MS, deadline - Date.now()))); }
      catch (error) {
        if (Date.now() >= deadline) throw error;
        await Bun.sleep(Math.min(100, Math.max(1, deadline - Date.now())));
        continue;
      }
      verifySnapshot(snapshot, { ...pending, sessionId: spec.sessionId, sessionFile: spec.sessionFile });
      if (snapshot.model !== spec.model || snapshot.effort !== spec.effort) throw new Error("Pi launched model/effort mismatch");
      if (!["idle", "running", "waiting_input", "waiting_approval"].includes(snapshot.state)) throw new Error("Pi startup runtime is not ready");
      const target: PiTarget = { ...pending, sessionId: snapshot.sessionId, sessionFile: snapshot.sessionFile };
      await terminal(target);
      parsed<unknown>(await hc(["label", "--json", address, `${LABEL}session-id=${target.sessionId}`, `${LABEL}session-file=${target.sessionFile}`]), "Pi session labeling");
      verifySessionLabels(await terminal(target), target);
      return target;
    }
  } catch (error) {
    try { await removeTerminal(pending, true, 5_000); }
    catch { throw new Error("Pi startup failed; cleanup unconfirmed, exact target retained for reconciliation", { cause: error }); }
    throw error;
  }
}
export async function inspectPiTerminal(cfg: PiConfig, address: string): Promise<PiTarget> {
  const on = addressMachine(address), machine = machineConfig(cfg, on);
  const value = parsed<Terminal>(await hc(["get", "--json", address]), "Pi terminal adoption");
  const labels = value?.labels;
  const target: PiTarget = { ...(on === undefined ? {} : { machine: on }), address, instance: labels?.[`${LABEL}instance`]!, key: labels?.[`${LABEL}key`]!,
    cwd: labels?.[`${LABEL}cwd`]!, controlDir: labels?.[`${LABEL}control-dir`]!, node: labels?.[`${LABEL}node`]!,
    sessionId: labels?.[`${LABEL}session-id`]!, sessionFile: labels?.[`${LABEL}session-file`]! };
  validateTarget(target);
  if (target.node !== machine.node || target.controlDir !== control(machine, target.instance)) throw new Error("Pi terminal machine configuration mismatch");
  verifyTerminal(value, target);
  await callPi(target, "inspect");
  return target;
}

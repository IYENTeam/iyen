import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { leadInstructions, machineRun } from "./transport.ts";
import type { PiConfig, PiTarget } from "./types.ts";

export type NativePiOptions = { on?: string; cwd: string; model: string; effort: string };
export type PreparedNativePi = { address: string; instance: string; sessionId: string; target: PiTarget; native: true };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const valid = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !/[\0\r\n]/.test(value);
const absolute = (value: unknown): value is string => valid(value) && isAbsolute(value) && normalize(value) === value;
const addressMachine = (address: string) => {
  const match = /^(?:([a-zA-Z0-9][a-zA-Z0-9_.-]*)\/)?t\d+[a-z0-9]*$/.exec(address);
  if (!match) throw Error("Exact native Pi HC address required"); return match[1];
};
async function hc(args: string[], timeoutMs: number): Promise<any> {
  const child = Bun.spawn(["hc", ...args], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs, killSignal: "SIGKILL" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0 || child.signalCode) throw Error(`Native Pi hc ${args[0]} failed; outcome unknown: ${err.trim()}`);
  try { return JSON.parse(out); } catch { throw Error(`Native Pi hc ${args[0]} returned invalid JSON; outcome unknown`); }
}

// Private persona and source travel to the selected machine on stdin.
const DEPLOY = String.raw`
const fs=require('node:fs'),path=require('node:path');
const p=JSON.parse(fs.readFileSync(0,'utf8'));
const privateDir=name=>{fs.mkdirSync(name,{recursive:true,mode:0o700});const s=fs.lstatSync(name);if(s.isSymbolicLink()||!s.isDirectory()||(s.mode&0o077)||(process.getuid&&s.uid!==process.getuid()))throw Error('Unsafe native Pi directory');return fs.realpathSync(name)};
const cwd=fs.realpathSync(p.cwd),root=privateDir(p.root),controlDir=path.join(root,p.hash);
if(fs.existsSync(controlDir))throw Error('Native instance already exists');privateDir(controlDir);
fs.accessSync(p.binary,fs.constants.X_OK);
const write=(name,source)=>{const file=path.join(root,name);try{const s=fs.lstatSync(file);if(s.isSymbolicLink()||!s.isFile()||(s.mode&0o077)||(process.getuid&&s.uid!==process.getuid()))throw Error('Unsafe native Pi artifact')}catch(e){if(e.code!=='ENOENT')throw e}const temp=file+'.'+p.instance+'.tmp';fs.writeFileSync(temp,source,{mode:0o600,flag:'wx'});fs.renameSync(temp,file)};
const digest=source=>require('node:crypto').createHash('sha256').update(source).digest('hex');
for(const [name,source] of Object.entries(p.files)){
  if(name!=='native-extension.mjs'){write(name,source);continue}
  // Pi loads .mjs by canonical URL. A version-specific target makes /reload
  // pick up changed code in the same Node process.
  const host=p.files['host.mjs'],helper='native-host-'+digest(host)+'.mjs';
  write(helper,host);
  const entrySource=source.replace("from './host.mjs'","from './"+helper+"'");
  const version='native-extension-'+digest(entrySource)+'.mjs';
  const entry=path.join(root,name),temp=entry+'.'+p.instance+'.link';
  try {
    const stat=fs.lstatSync(entry);
    if(stat.isSymbolicLink()){
      if(!/^native-extension-[a-f0-9]{64}\.mjs$/.test(fs.readlinkSync(entry)))throw Error('Unsafe native extension link');
    }else if(!stat.isFile()||(stat.mode&0o077)||(process.getuid&&stat.uid!==process.getuid()))throw Error('Unsafe native extension path');
  }catch(e){if(e.code!=='ENOENT')throw e}
  write(version,entrySource);
  fs.symlinkSync(version,temp);fs.renameSync(temp,entry);
}
fs.writeFileSync(path.join(controlDir,'instructions.md'),p.instructions,{mode:0o600,flag:'wx'});
const bin=path.join(controlDir,'bin');privateDir(bin);
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
fs.writeFileSync(path.join(bin,'iyen'),'#!/bin/sh\nexec '+quote(p.node)+' '+quote(path.join(root,'host.mjs'))+' cli '+quote(controlDir)+' '+quote(p.instance)+' "$@"\n',{mode:0o700,flag:'wx'});
process.stdout.write(JSON.stringify({cwd,root,controlDir}));
`;

/** Prepare a fresh ordinary upstream Pi TUI, then attest its extension-reported session identity.
 * The returned target is compatible with inspectPiTerminal/callPi/stopPi; no lead is attached here.
 */
export async function prepareNativePi(cfg: PiConfig, options: NativePiOptions): Promise<PreparedNativePi> {
  const { on, model, effort } = options;
  if (on !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(on)) throw Error("Invalid native Pi machine");
  const machine = on === undefined ? cfg.local : Object.hasOwn(cfg.machines, on) ? cfg.machines[on] : undefined;
  if (!machine || ![machine.node, machine.binary, machine.root, options.cwd].every(absolute) || machine.root === "/" ||
      machine.agentDir !== undefined && !absolute(machine.agentDir) || !valid(model) ||
      !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(effort)) throw Error("Explicit native Pi machine, cwd, model and effort required");
  const timeoutMs = cfg.common.runtime.startupTimeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 590_000) throw Error("Native Pi startup timeout must be bounded");
  const instance = `native-${randomUUID()}`;
  const files = Object.fromEntries(["host.mjs", "native-launch.mjs", "native-extension.mjs"].map(name => [name, readFileSync(new URL(name, import.meta.url), "utf8")]));
  const payload = JSON.stringify({ ...options, instructions: leadInstructions(cfg), root: machine.root, binary: machine.binary, node: machine.node, instance, hash: hash(instance), files });
  // Resolve cwd on the selected machine before using it as HC's working directory (e.g. macOS /tmp aliases).
  const deployed = await machineRun(cfg, on, [machine.node, "-e", DEPLOY], { timeoutMs }, payload);
  if (deployed.code !== 0) throw Error(`Native Pi deployment failed: ${deployed.err}`);
  const paths = JSON.parse(deployed.out) as { cwd: string; root: string; controlDir: string };
  if (![paths.cwd, paths.root, paths.controlDir].every(absolute) || paths.controlDir !== join(paths.root, hash(instance))) throw Error("Invalid native deployment identity");
  const base = { ...(on ? {machine: on} : {}), instance, key: "lead", cwd: paths.cwd, controlDir: paths.controlDir, node: machine.node };
  const fingerprint = hash([on ?? "", instance, base.cwd, base.key, base.controlDir, base.node]);
  const labels: Record<string, string> = { "dori.managed": "1", "dori.backend": "hc-pi", "dori.pi.mode": "native", "dori.pi.instance": instance,
    "dori.pi.key": "lead", "dori.pi.cwd": base.cwd, "dori.pi.control-dir": base.controlDir, "dori.pi.node": base.node, "dori.pi.fingerprint": fingerprint };
  const bootstrap = Buffer.from(JSON.stringify({ ...base, root: paths.root, binary: machine.binary, agentDir: machine.agentDir, model, effort, role: "lead" })).toString("base64url");
  let address: string | undefined;
  try {
    const made = await hc(["run", "--bg", "--json", ...(on ? ["--on", on] : []), "--no-parent", "--outlive-parent", "--no-notify", "--cwd", base.cwd,
      ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]), "--", machine.node, join(paths.root, "native-launch.mjs"), bootstrap], timeoutMs);
    address = made?.address;
  } catch {
    const found = await hc(["ls", "--all", "--json", "--label", `dori.pi.fingerprint=${fingerprint}`], timeoutMs);
    const rows = Array.isArray(found) ? found : found.terminals;
    if (!Array.isArray(rows)) throw Error(`Native Pi launch unknown; reconcile instance ${instance}`);
    const matches = [];
    for (const row of rows) {
      if (addressMachine(row.address) !== on) continue;
      const full = await hc(["get", "--json", row.address], timeoutMs);
      if (full.labels?.["dori.pi.fingerprint"] === fingerprint) matches.push(full);
    }
    if (matches.length !== 1) throw Error(`Native Pi launch unknown/ambiguous; reconcile instance ${instance}; no replacement launched`);
    address = matches[0].address;
  }
  if (!address || addressMachine(address) !== on) throw Error(`Native Pi returned unexpected address; reconcile instance ${instance}`);
  const verify = async () => {
    const terminal = await hc(["get", "--json", address!], timeoutMs);
    if (terminal.address !== address || terminal.state !== "live" || terminal.cwd !== base.cwd || terminal.foreground?.cwd && terminal.foreground.cwd !== base.cwd ||
      Object.entries(labels).some(([key, value]) => terminal.labels?.[key] !== value)) throw Error("Native Pi exact terminal identity mismatch");
    return terminal;
  };
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      await verify();
      const result = await machineRun(cfg, on, [machine.node, join(paths.root, "host.mjs"), "call", base.controlDir, instance, "inspect"], { cwd: base.cwd, timeoutMs: Math.max(1, Math.min(2000, deadline - Date.now())) });
      if (result.code === 0) {
        const state = JSON.parse(result.out);
        if (state.instance !== instance || state.key !== "lead" || state.cwd !== base.cwd || !valid(state.sessionId) || !absolute(state.sessionFile) || state.threadId !== state.sessionId ||
          state.native !== true || state.model !== model || state.effort !== effort || !state.capabilities?.inspect || !["idle", "running", "waiting_approval"].includes(state.state)) throw Error("Native Pi extension session/model/capability attestation failed");
        const target: PiTarget = { ...base, address, sessionId: state.sessionId, sessionFile: state.sessionFile };
        await verify();
        await hc(["label", "--json", address, `dori.pi.session-id=${target.sessionId}`, `dori.pi.session-file=${target.sessionFile}`], timeoutMs);
        const terminal = await verify();
        if (terminal.labels["dori.pi.session-id"] !== target.sessionId || terminal.labels["dori.pi.session-file"] !== target.sessionFile) throw Error("Native Pi session labels unconfirmed");
        return { address, instance, sessionId: target.sessionId, target, native: true };
      }
      if (Date.now() >= deadline) throw Error("Native Pi extension startup timed out");
      await Bun.sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    }
  } catch (cause) {
    // Keep exact evidence on uncertainty. The caller can inspect/stop the labeled address; never guess a process or create a replacement.
    throw Error(`Native Pi preparation unconfirmed; retained exact address ${address}, instance ${instance}, controlDir ${base.controlDir}`, { cause });
  }
}

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PiConfig, PiLaunch, PiTarget } from "../src/pi/types.ts";

// Execute the actual transport and its target-side programs, with an isolated hc boundary.
// A copied module keeps the fake host artifact out of the source tree owned by another worker.
const CLI = String.raw`#!/usr/bin/env node
const fs=require('node:fs'), cp=require('node:child_process'), path=require('node:path');
const dir=process.env.IYEN_PI_TRANSPORT_FIXTURE, file=path.join(dir,'state.json'), log=path.join(dir,'calls.jsonl');
const args=process.argv.slice(2), action=args[0], at=(flag)=>args[args.indexOf(flag)+1];
const read=()=>JSON.parse(fs.readFileSync(file,'utf8')), save=s=>fs.writeFileSync(file,JSON.stringify(s));
const stdin=action==='exec'?fs.readFileSync(0,'utf8'):undefined;
fs.appendFileSync(log,JSON.stringify({args,stdin})+'\n');
let s=read();
const fail=(code=5)=>{process.stderr.write(JSON.stringify({error:{kind:'unavailable'}}));process.exit(code)};
if(action==='exec') {
  if(s.mode.unreachable) fail();
  const split=args.indexOf('--'), argv=args.slice(split+1);
  const result=cp.spawnSync(argv[0],argv.slice(1),{cwd:at('--cwd'),input:stdin,encoding:'utf8',env:process.env});
  process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');process.exit(result.status??1);
} else if(action==='ls') {
  if(s.mode.listUnavailable) fail();
  if(s.mode.badList){process.stdout.write('{}');process.exit(0)}
  process.stdout.write(JSON.stringify({terminals:s.terminals.filter(t=>args.includes('--all')||t.state==='live'),machines:s.mode.noMachine?[]:[{name:'oracle',state:s.mode.unreachable?'unreachable':'connected'}]}));
} else if(action==='run') {
  const split=args.indexOf('--'), argv=args.slice(split+1), spec=JSON.parse(Buffer.from(argv[3],'base64url').toString());
  const on=args.includes('--on')?at('--on'):undefined, address=(on?on+'/':'')+'t7';
  const labels={};for(let i=0;i<split;i++)if(args[i]==='--label'){const v=args[++i],eq=v.indexOf('=');labels[v.slice(0,eq)]=v.slice(eq+1)}
  s.spec=spec;s.host=argv[1];s.sessionId=spec.sessionId||'native-session-7';s.sessionFile=spec.sessionFile||path.join(path.dirname(spec.controlDir),'session.jsonl');
  fs.mkdirSync(spec.controlDir,{recursive:true,mode:0o700});
  s.terminals.push({address,state:'live',cwd:spec.cwd,labels,foreground:{cwd:spec.cwd,name:'node'}});
  if(s.mode.duplicateRun)s.terminals.push({...s.terminals[0],address:(on?on+'/':'')+'t8'});
  if(s.mode.finishedRun)Object.assign(s.terminals[0],{state:'finished',reason:'exited'});
  save(s);
  if(s.mode.runFailure)fail(124);
  if(s.mode.badRunJson)process.stdout.write('created but malformed');
  else process.stdout.write(JSON.stringify({address:s.mode.wrongAddress?'t999':address}));
} else if(action==='get') {
  if(s.mode.getUnavailable) fail();
  const target=args[args.length-1],t=s.terminals.find(t=>t.address===target);if(!t)fail(3);
  process.stdout.write(JSON.stringify(t));
} else if(action==='label') {
  const index=args.indexOf('--json')+1,target=args[index],t=s.terminals.find(t=>t.address===target);if(!t)fail(3);
  for(const v of args.slice(index+1)){const eq=v.indexOf('=');t.labels[v.slice(0,eq)]=v.slice(eq+1)}save(s);process.stdout.write('{}');
} else if(action==='kill') {
  const t=s.terminals.find(t=>t.address===args[args.length-1]);if(!t)fail(3);
  if(s.mode.killUnavailable)fail();t.state='finished';t.reason='killed';save(s);process.stdout.write('{}');
} else if(action==='rm') {
  const t=s.terminals.find(t=>t.address===args[args.length-1]);if(!t||t.state==='live')fail();
  s.terminals=s.terminals.filter(t=>t.address!==args[args.length-1]);save(s);process.stdout.write('{}');
} else fail(2);
`;
const HOST = String.raw`
import fs from 'node:fs';import path from 'node:path';
const file=path.join(process.env.IYEN_PI_TRANSPORT_FIXTURE,'state.json'),s=JSON.parse(fs.readFileSync(file,'utf8'));
const [verb,controlDir,instance,action]=process.argv.slice(2),args=JSON.parse(fs.readFileSync(0,'utf8'));
if(verb!=='call'||controlDir!==s.spec.controlDir||instance!==s.spec.instance)throw Error('wrong host identity');
s.hostCalls.push({action,args});
if(action==='inspect'){
  if(s.mode.hostUnavailable)process.exit(1);
  const snapshot={state:'idle',threadId:s.sessionId,sessionId:s.sessionId,sessionFile:s.sessionFile,instance:s.spec.instance,key:s.spec.key,cwd:s.spec.cwd,model:s.spec.model,effort:s.spec.effort,...s.snapshot};
  if(s.mode.swapAfterInspect)s.terminals[0].labels['dori.pi.fingerprint']='replaced';
  fs.writeFileSync(file,JSON.stringify(s));process.stdout.write(JSON.stringify(snapshot));
}else{
  if(action==='stop'&&!s.mode.stopStaysLive)Object.assign(s.terminals[0],{state:'finished',reason:'exited'});
  fs.writeFileSync(file,JSON.stringify(s));
  process.stdout.write(JSON.stringify(action==='stop'?{stopped:true}:action==='input'?{turnId:'receipt-7'}:{ok:true}));
}
`;

let dir: string, cfg: PiConfig, spec: PiLaunch, transport: typeof import("../src/pi/transport.ts");
let oldPath: string | undefined, oldFixture: string | undefined;
const state = (): any => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
const edit = (fn: (s: any) => void) => { const s = state(); fn(s); writeFileSync(join(dir, "state.json"), JSON.stringify(s)); };
const calls = (): { args: string[]; stdin?: string }[] => readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-transport-")));
  oldPath = process.env.PATH; oldFixture = process.env.IYEN_PI_TRANSPORT_FIXTURE;
  process.env.PATH = `${dir}:${oldPath}`; process.env.IYEN_PI_TRANSPORT_FIXTURE = dir;
  writeFileSync(join(dir, "hc"), CLI); chmodSync(join(dir, "hc"), 0o700);
  writeFileSync(join(dir, "state.json"), JSON.stringify({ terminals: [], mode: {}, snapshot: {}, hostCalls: [] }));
  writeFileSync(join(dir, "calls.jsonl"), "");
  const moduleDir = join(dir, "src", "pi"); mkdirSync(moduleDir, { recursive: true });
  copyFileSync(new URL("../src/pi/transport.ts", import.meta.url), join(moduleDir, "transport.ts"));
  writeFileSync(join(moduleDir, "host.mjs"), HOST);
  transport = await import(pathToFileURL(join(moduleDir, "transport.ts")).href);
  const node = Bun.which("node")!, binary = join(dir, "pi"); writeFileSync(binary, "#!/bin/sh\nexit 0\n"); chmodSync(binary, 0o700);
  cfg = { common: { runtime: { startupTimeoutMs: 2_000 } }, local: { node, binary, root: join(dir, "local-private") },
    machines: { oracle: { node, binary, root: join(dir, "remote-private") } } } as unknown as PiConfig;
  spec = { key: "work-1", instance: "epoch-1", cwd: dir, model: "openai/gpt-6.1-sol", effort: "medium", role: "lane" };
});
afterEach(() => {
  if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
  if (oldFixture === undefined) delete process.env.IYEN_PI_TRANSPORT_FIXTURE; else process.env.IYEN_PI_TRANSPORT_FIXTURE = oldFixture;
  rmSync(dir, { recursive: true, force: true });
});

describe("Pi machine commands", () => {
  test("preserves hostile argv, empty arguments and environment without shell interpretation", async () => {
    const text = "' $(touch NEVER) `touch NEVER` ;\n한글";
    const result = await transport.machineRun(cfg, undefined, [cfg.local.node, "-e", "process.stdout.write(JSON.stringify({args:process.argv.slice(1),env:process.env.VALUE,cwd:process.cwd()}))", text, ""], { cwd: dir, env: { VALUE: text } });
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toEqual({ args: [text, ""], env: text, cwd: dir });
    expect(existsSync(join(dir, "NEVER"))).toBe(false);
    const call = calls()[0]!; expect(call.args).toContain("--stdin"); expect(call.args).not.toContain(text); expect(JSON.parse(call.stdin!).argv).toContain(text);
  });
  test("selects the configured remote Node and never falls back locally", async () => {
    cfg.machines.oracle!.node = join(dir, "oracle-node");
    // Use a distinct executable path to prove the target-specific Node is selected.
    writeFileSync(cfg.machines.oracle!.node, `#!/bin/sh\nexec '${cfg.local.node}' "$@"\n`); chmodSync(cfg.machines.oracle!.node, 0o700);
    const result = await transport.machineRun(cfg, "oracle", [cfg.local.node, "-e", "process.stdout.write('remote')"], { cwd: dir });
    expect(result.out).toBe("remote"); expect(calls()[0]!.args).toContain("oracle"); expect(calls()[0]!.args).toContain(cfg.machines.oracle!.node);
    edit(s => { s.mode.unreachable = true; });
    expect((await transport.machineRun(cfg, "oracle", [cfg.local.node, "-e", "process.exit(0)"], { cwd: dir })).code).toBe(5);
    expect(calls().every(call => call.args.includes("--on") && call.args.includes("oracle"))).toBe(true);
    await expect(transport.machineRun(cfg, "missing", ["node"])).rejects.toThrow("Explicit Pi machine");
  });
  test("checks cwd on the target and returns command failure", async () => {
    const result = await transport.machineRun(cfg, undefined, [cfg.local.node, "-e", "process.exit(7)"], { cwd: dir });
    expect(result.code).toBe(7);
    const nonexistent = await transport.machineRun(cfg, undefined, [cfg.local.node, "-e", "process.exit(0)"], { cwd: join(dir, "missing") });
    expect(nonexistent.code).not.toBe(0);
    await expect(transport.machineRun(cfg, undefined, ["node"], { cwd: "relative" })).rejects.toThrow("command/cwd");
  });
  test("cancellation prevents execution and timeouts are bounded", async () => {
    const controller = new AbortController(); controller.abort();
    expect((await transport.machineRun(cfg, undefined, ["unused"], { signal: controller.signal })).code).toBe(124);
    expect(calls()).toHaveLength(0);
    const result = await transport.machineRun(cfg, undefined, [cfg.local.node, "-e", "setTimeout(()=>{},10000)"], { cwd: dir, timeoutMs: 50 });
    expect(result.code).toBe(124);
  });
});

describe("Pi terminal lifecycle", () => {
  test("deploys a private single host, attests explicit model/effort and preserves native session", async () => {
    const target = await transport.startPi(cfg, { ...spec, sessionId: "resume-id", sessionFile: join(dir, "resume.jsonl") });
    expect(target.address).toBe("t7"); expect(target.sessionId).toBe("resume-id"); expect(target.sessionFile).toBe(join(dir, "resume.jsonl"));
    expect(readFileSync(join(cfg.local.root, "host.mjs"), "utf8")).toBe(HOST);
    const s = state(); expect(s.spec.model).toBe(spec.model); expect(s.spec.effort).toBe(spec.effort); expect(s.spec.binary).toBe(cfg.local.binary);
    expect(s.terminals[0].labels["dori.pi.session-id"]).toBe(target.sessionId);
    expect(await transport.inspectPiTerminal(cfg, target.address)).toEqual(target);
    const text = "a'\n$(false) `false`";
    expect(await transport.callPi<{ turnId: string }>(target, "input", { operationId: "op-1", text })).toEqual({ turnId: "receipt-7" });
    expect(state().hostCalls.at(-1)).toEqual({ action: "input", args: { operationId: "op-1", text } });
    await transport.stopPi(target); expect(state().terminals).toHaveLength(0);
    expect(calls().filter(c => c.args[0] === "kill")).toHaveLength(0);
  });
  test("keeps remote addresses qualified through launch, adoption, calls and stop", async () => {
    const target = await transport.startPi(cfg, { ...spec, on: "oracle" });
    expect(target.machine).toBe("oracle"); expect(target.address).toBe("oracle/t7"); expect(target.controlDir.startsWith(cfg.machines.oracle!.root)).toBe(true);
    expect(state().spec.on).toBeUndefined();
    expect(await transport.inspectPiTerminal(cfg, "oracle/t7")).toEqual(target);
    await transport.callPi(target, "hold"); await transport.stopPi(target);
    const all = calls(); expect(all.filter(c => c.args[0] === "exec").every(c => c.args.includes("--on") && c.args.includes("oracle"))).toBe(true);
    expect(all.filter(c => ["get", "label", "kill", "rm"].includes(c.args[0]!)).every(c => c.args.includes("oracle/t7"))).toBe(true);
  });
  test.each(["runFailure", "badRunJson"])("reconciles %s once without launching a duplicate", async mode => {
    edit(s => { s.mode[mode] = true; });
    expect((await transport.startPi(cfg, spec)).address).toBe("t7");
    expect(calls().filter(c => c.args[0] === "run")).toHaveLength(1);
  });
  test("retains ambiguous launches without mutating either terminal", async () => {
    edit(s => { s.mode.runFailure = true; s.mode.duplicateRun = true; });
    await expect(transport.startPi(cfg, spec)).rejects.toThrow("unknown or ambiguous");
    expect(state().terminals).toHaveLength(2);
    expect(calls().some(c => ["kill", "rm", "label"].includes(c.args[0]!))).toBe(false);
  });
  test("reconciles and removes a failed launch that already finished", async () => {
    edit(s => { s.mode.runFailure = true; s.mode.finishedRun = true; });
    await expect(transport.startPi(cfg, spec)).rejects.toThrow("fingerprint/cwd mismatch");
    expect(state().terminals).toHaveLength(0);
    expect(calls().some(c => c.args[0] === "kill")).toBe(false);
  });
  test("rejects an unexpected run address without killing the current or returned terminal", async () => {
    edit(s => { s.mode.wrongAddress = true; });
    await expect(transport.startPi(cfg, { ...spec, on: "oracle" })).rejects.toThrow("unexpected machine/address");
    expect(calls().some(c => ["get", "kill", "rm"].includes(c.args[0]!))).toBe(false);
  });
  test("rejects model mismatch and removes only the fingerprinted launch", async () => {
    edit(s => { s.snapshot.model = "wrong-model"; });
    await expect(transport.startPi(cfg, spec)).rejects.toThrow("model/effort mismatch");
    expect(state().terminals).toHaveLength(0);
    expect(calls().filter(c => c.args[0] === "kill").map(c => c.args.at(-1))).toEqual(["t7"]);
  });
  test("rejects a failed startup even when its identity metadata is intact", async () => {
    edit(s => { s.snapshot.state = "failed"; });
    await expect(transport.startPi(cfg, spec)).rejects.toThrow("not ready");
    expect(state().terminals).toHaveLength(0);
  });
  test("bounds readiness and preserves an unconfirmed cleanup for reconciliation", async () => {
    cfg.common.runtime.startupTimeoutMs = 250;
    edit(s => { s.mode.hostUnavailable = true; s.mode.killUnavailable = true; });
    await expect(transport.startPi(cfg, spec)).rejects.toThrow("cleanup unconfirmed");
    expect(state().terminals).toHaveLength(1);
    expect(calls().some(c => c.args[0] === "rm")).toBe(false);
  });
  test("refuses unsafe root deployment", async () => {
    mkdirSync(cfg.local.root, { mode: 0o755 }); chmodSync(cfg.local.root, 0o755);
    await expect(transport.startPi(cfg, spec)).rejects.toThrow("deployment");
    expect(calls().some(c => c.args[0] === "run")).toBe(false);
  });
  test("does not retry an existing live instance", async () => {
    await transport.startPi(cfg, spec);
    await expect(transport.startPi(cfg, spec)).rejects.toThrow("already exists");
    expect(calls().filter(c => c.args[0] === "run")).toHaveLength(1);
  });
});

describe("Pi control identity", () => {
  let target: PiTarget;
  beforeEach(async () => { target = await transport.startPi(cfg, spec); });
  test.each(["address", "cwd", "labels", "foreground"])("refuses replaced terminal %s before host control", async field => {
    edit(s => {
      if (field === "labels") s.terminals[0].labels["dori.pi.fingerprint"] = "unowned";
      else if (field === "foreground") s.terminals[0].foreground.cwd = "/";
      else s.terminals[0][field] = field === "address" ? "t8" : "/";
      s.hostCalls = [];
    });
    await expect(transport.callPi(target, "input", { text: "no", operationId: "no" })).rejects.toThrow();
    expect(state().hostCalls).toHaveLength(0);
    expect(calls().some(c => c.args[0] === "kill")).toBe(false);
  });
  test.each(["instance", "key", "cwd", "sessionId", "sessionFile", "threadId"])("refuses replaced native %s before mutation", async field => {
    edit(s => { s.snapshot[field] = "wrong"; s.hostCalls = []; });
    await expect(transport.callPi(target, "hold")).rejects.toThrow("native session identity");
    expect(state().hostCalls.map((c: any) => c.action)).toEqual(["inspect"]);
  });
  test("rechecks labels after the host inspect before a mutation", async () => {
    edit(s => { s.mode.swapAfterInspect = true; s.hostCalls = []; });
    await expect(transport.callPi(target, "release")).rejects.toThrow("fingerprint");
    expect(state().hostCalls.map((c: any) => c.action)).toEqual(["inspect"]);
  });
  test("rejects a control directory that loses its private permissions", async () => {
    chmodSync(target.controlDir, 0o755); edit(s => { s.hostCalls = []; });
    await expect(transport.callPi(target, "hold")).rejects.toThrow("outcome unknown");
    expect(state().hostCalls).toHaveLength(0);
  });
  test("unreachable get is uncertainty and never proof of a stopped target", async () => {
    edit(s => { s.mode.getUnavailable = true; });
    await expect(transport.stopPi(target)).rejects.toThrow("outcome unknown");
    expect(state().terminals[0].state).toBe("live");
    expect(calls().some(c => ["kill", "rm"].includes(c.args[0]!))).toBe(false);
  });
  test("a stop acknowledgment alone does not prove process exit", async () => {
    edit(s => { s.mode.stopStaysLive = true; });
    await expect(transport.stopPi(target)).rejects.toThrow("exit unconfirmed");
    expect(state().terminals[0].state).toBe("live");
    expect(calls().some(c => ["kill", "rm"].includes(c.args[0]!))).toBe(false);
  }, 10_000);
  test("adoption rejects malformed addresses and mismatched machine configuration", async () => {
    await expect(transport.inspectPiTerminal(cfg, "")).rejects.toThrow("exact Pi");
    await expect(transport.inspectPiTerminal(cfg, "current")).rejects.toThrow("exact Pi");
    cfg.local.root = join(dir, "other-root");
    await expect(transport.inspectPiTerminal(cfg, target.address)).rejects.toThrow("machine configuration");
  });
});

describe("Pi positive recovery evidence", () => {
  test("observes final exit and makes repeated stop safe without a host socket", async () => {
    const target = await transport.startPi(cfg, spec);
    edit(s => { s.terminals[0].state = "finished"; s.terminals[0].reason = "exited"; s.mode.hostUnavailable = true; s.hostCalls = []; });
    expect(await transport.exitedPi(target)).toBe(true);
    await transport.stopPi(target); await transport.stopPi(target);
    expect(state().terminals).toHaveLength(0);
    expect(state().hostCalls).toHaveLength(0);
    expect(calls().filter(c => c.args[0] === "rm")).toHaveLength(1);
  });
  test.each([undefined, "holder_lost", "spawn_pending", "host_shutdown", "stopped_by_restart", "signaled"])("does not mistake finished reason %s for exit", async reason => {
    const target = await transport.startPi(cfg, spec);
    edit(s => { s.terminals[0].state = "finished"; s.terminals[0].reason = reason; });
    await expect(transport.exitedPi(target)).rejects.toThrow("exit unconfirmed");
    await expect(transport.stopPi(target)).rejects.toThrow("exit unconfirmed");
    expect(calls().some(c => ["kill", "rm"].includes(c.args[0]!))).toBe(false);
  });
  test("remote absence requires an unfiltered connected-machine observation", async () => {
    const target = await transport.startPi(cfg, { ...spec, on: "oracle" });
    edit(s => { s.terminals = []; });
    expect(await transport.exitedPi(target)).toBe(true);
    for (const mode of ["unreachable", "noMachine", "listUnavailable", "badList"]) {
      edit(s => { s.mode = { [mode]: true }; });
      await expect(transport.exitedPi(target)).rejects.toThrow();
      await expect(transport.findPi(cfg, { ...spec, on: "oracle" })).rejects.toThrow();
    }
    expect(calls().filter(c => c.args[0] === "ls").every(c => c.args.includes("--all") && !c.args.includes("--label"))).toBe(true);
    expect(calls().some(c => ["kill", "rm"].includes(c.args[0]!))).toBe(false);
  });
  test("missing exact address is not exit proof while the same launch exists elsewhere", async () => {
    const target = await transport.startPi(cfg, spec);
    edit(s => { s.terminals[0].address = "t8"; });
    await expect(transport.exitedPi(target)).rejects.toThrow("another address");
    await expect(transport.stopPi(target)).rejects.toThrow("another address");
    expect(calls().some(c => ["kill", "rm"].includes(c.args[0]!))).toBe(false);
  });
  test("discovery attests the recorded launch and repairs missing session labels after a crash", async () => {
    const target = await transport.startPi(cfg, { ...spec, on: "oracle" });
    edit(s => { delete s.terminals[0].labels["dori.pi.session-id"]; delete s.terminals[0].labels["dori.pi.session-file"]; });
    expect(await transport.findPi(cfg, { ...spec, on: "oracle" })).toEqual(target);
    expect(await transport.findPi(cfg, { ...spec, instance: "unrelated", on: "oracle" })).toBeUndefined();
    expect(calls().filter(c => c.args[0] === "run")).toHaveLength(1);
    edit(s => { s.terminals[0].labels["dori.pi.session-id"] = "replaced"; });
    await expect(transport.findPi(cfg, { ...spec, on: "oracle" })).rejects.toThrow("session identity");
  });
  test.each(["model", "sessionId", "sessionFile", "cwd"])("discovery refuses changed launch %s without cleanup", async field => {
    await transport.startPi(cfg, spec);
    const changed = { ...spec, [field]: field === "cwd" || field === "sessionFile" ? "/other" : "other" };
    await expect(transport.findPi(cfg, changed)).rejects.toThrow();
    expect(calls().some(c => ["kill", "rm"].includes(c.args[0]!))).toBe(false);
    expect(calls().filter(c => c.args[0] === "run")).toHaveLength(1);
  });
  test("discovery re-reads stale listing labels and refuses multiple exact launches", async () => {
    await transport.startPi(cfg, spec);
    edit(s => { s.terminals.push({ ...s.terminals[0], address: "t8" }); });
    await expect(transport.findPi(cfg, spec)).rejects.toThrow("ambiguous");
    edit(s => { s.terminals.pop(); s.terminals[0].labels["dori.pi.fingerprint"] = "stale"; });
    await expect(transport.findPi(cfg, spec)).rejects.toThrow("fingerprint");
    expect(calls().some(c => ["kill", "rm"].includes(c.args[0]!))).toBe(false);
  });
  test("a Linux node thread name still identifies the Pi host program", async () => {
    await transport.startPi(cfg, spec);
    edit(s => { s.terminals[0].foreground.name = "node-MainThread"; });
    expect(await transport.findPi(cfg, spec)).toBeDefined();
  });
  test.each(["shell", "keep", "reason"])("stale Pi labels cannot authorize mutation of a recovery %s", async mode => {
    const target = await transport.startPi(cfg, spec);
    edit(s => {
      if (mode === "shell") s.terminals[0].foreground.name = "zsh";
      if (mode === "keep") s.terminals[0].keep = true;
      if (mode === "reason") s.terminals[0].reason = "holder_lost";
      s.hostCalls = [];
    });
    await expect(transport.stopPi(target)).rejects.toThrow("recovery");
    await expect(transport.callPi(target, "hold")).rejects.toThrow("recovery");
    await expect(transport.findPi(cfg, spec)).rejects.toThrow("recovery");
    expect(state().hostCalls).toHaveLength(0);
    expect(calls().some(c => ["kill", "rm"].includes(c.args[0]!))).toBe(false);
  });
});

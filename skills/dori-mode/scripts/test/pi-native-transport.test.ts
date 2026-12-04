import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareNativePi } from "../src/pi/native.ts";
import { callPi, inspectPiTerminal } from "../src/pi/transport.ts";
import type { PiConfig } from "../src/pi/types.ts";

// The target-side deployment and machineRun envelope execute unchanged. Only HC's terminal boundary is a fixture.
const HC = String.raw`#!/usr/bin/env node
const fs=require('node:fs'),cp=require('node:child_process'),path=require('node:path');
const dir=process.env.IYEN_NATIVE_TEST,store=path.join(dir,'state.json'),log=path.join(dir,'calls.jsonl'),args=process.argv.slice(2),action=args[0],at=f=>args[args.indexOf(f)+1];
const state=()=>JSON.parse(fs.readFileSync(store,'utf8')),save=s=>fs.writeFileSync(store,JSON.stringify(s));
fs.appendFileSync(log,JSON.stringify(args)+'\n');let s=state();
if(action==='exec'){
 const input=fs.readFileSync(0,'utf8'),p=JSON.parse(input);
 if(p.argv[1]?.endsWith('/host.mjs')&&p.argv[2]==='call'){
  const value={...s.spec,sessionId:'official-native-id',threadId:'official-native-id',sessionFile:path.join(s.spec.controlDir,'sessions','official.jsonl'),state:'idle',native:true,capabilities:{inspect:true},...s.snapshot};
  process.stdout.write(JSON.stringify({code:0,out:JSON.stringify(value),err:''}));
 }else{const split=args.indexOf('--'),argv=args.slice(split+1),r=cp.spawnSync(argv[0],argv.slice(1),{cwd:args.includes('--cwd')?at('--cwd'):undefined,env:process.env,input,encoding:'utf8'});process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');process.exitCode=r.status??1;}
}else if(action==='run'){
 const spec=JSON.parse(Buffer.from(args.at(-1),'base64url').toString()),on=args.includes('--on')?at('--on'):undefined;
 const labels={};for(let i=0;i<args.length;i++)if(args[i]==='--label'){const v=args[++i],eq=v.indexOf('=');labels[v.slice(0,eq)]=v.slice(eq+1)}
 const address=(on?on+'/':'')+'t101';s.spec=spec;s.terminal={address,state:'live',cwd:spec.cwd,foreground:{name:"node",cwd:spec.cwd},labels};save(s);
 if(s.mode==='run-unknown'){process.exitCode=124;}else process.stdout.write(JSON.stringify({address:s.mode==='wrong-address'?'t999':address}));
}else if(action==='get'){
 if(args.at(-1)!==s.terminal.address)process.exit(3);
 if(s.mode==='replaced')s.terminal.labels['dori.pi.fingerprint']='foreign';
 process.stdout.write(JSON.stringify(s.terminal));
}else if(action==='label'){
 const offset=args.indexOf('--json')+2;
 for(const v of args.slice(offset)){const eq=v.indexOf('=');s.terminal.labels[v.slice(0,eq)]=v.slice(eq+1)}save(s);process.stdout.write('{}');
}else if(action==='ls')process.stdout.write(JSON.stringify({terminals:s.terminal?[{address:s.terminal.address}]:[]}));
else process.exit(2);
`;
let dir: string, cfg: PiConfig, oldPath: string | undefined, oldFixture: string | undefined;
const state = (): any => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
const calls = (): string[][] => readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
const edit = (fn: (value: any) => void) => { const value = state(); fn(value); writeFileSync(join(dir, "state.json"), JSON.stringify(value)); };
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-native-transport-"))); oldPath = process.env.PATH; oldFixture = process.env.IYEN_NATIVE_TEST;
  process.env.PATH = `${dir}:${oldPath}`; process.env.IYEN_NATIVE_TEST = dir;
  writeFileSync(join(dir, "hc"), HC); chmodSync(join(dir, "hc"), 0o700);
  writeFileSync(join(dir, "calls.jsonl"), ""); writeFileSync(join(dir, "state.json"), JSON.stringify({ snapshot: {} }));
  const binary = join(dir, "pi"); writeFileSync(binary, "#!/bin/sh\nexit 0\n"); chmodSync(binary, 0o700);
  const machine = { node: Bun.which("node")!, binary, root: join(dir, "hosts"), agentDir: join(dir, "agent") };
  cfg = { common: { runtime: { startupTimeoutMs: 1000 } }, local: machine, machines: { oracle: { ...machine, root: join(dir, "remote-hosts") } } } as unknown as PiConfig;
});
afterEach(() => {
  if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
  if (oldFixture === undefined) delete process.env.IYEN_NATIVE_TEST; else process.env.IYEN_NATIVE_TEST = oldFixture;
  rmSync(dir, { recursive: true, force: true });
});
describe("native Pi HC preparation", () => {
  test("returns compatible typed target from extension-attested identity and exact labels", async () => {
    const value = await prepareNativePi(cfg, { cwd: dir, model: "fixture/model", effort: "low" });
    expect(value).toMatchObject({ address: "t101", native: true, sessionId: "official-native-id", target: { key: "lead", cwd: dir, address: "t101", node: cfg.local.node, sessionId: "official-native-id" } });
    expect(value.instance.startsWith("native-")).toBe(true);
    const s = state(); expect(s.terminal.labels["dori.pi.mode"]).toBe("native"); expect(s.terminal.labels["dori.pi.session-id"]).toBe(value.sessionId);
    expect(s.terminal.labels["dori.pi.session-file"]).toBe(value.target.sessionFile);
    expect(existsSync(join(value.target.controlDir, "bin", "iyen"))).toBe(true);
    const launch = calls().find(args => args[0] === "run")!;
    expect(launch).toContain("--no-parent"); expect(launch).toContain("--no-notify"); expect(launch).toContain(join(cfg.local.root, "native-launch.mjs"));
    expect(s.spec.agentDir).toBe(cfg.local.agentDir); expect(s.spec.model).toBe("fixture/model"); expect(s.spec.effort).toBe("low");
    expect(await inspectPiTerminal(cfg, value.address)).toEqual(value.target);
    expect(await callPi(value.target, "inspect")).toMatchObject({ native: true, sessionId: value.sessionId });
    const source = readFileSync(join(cfg.local.root, "native-launch.mjs"), "utf8"); expect(source).not.toContain("'rpc'"); expect(source).not.toContain("'--session-id'");
  });
  test("keeps remote machine-qualified address and executes only on selected machine", async () => {
    const value = await prepareNativePi(cfg, { on: "oracle", cwd: dir, model: "fixture/model", effort: "low" });
    expect(value.address).toBe("oracle/t101"); expect(value.target.machine).toBe("oracle");
    expect(calls().filter(args => ["exec", "run"].includes(args[0]!)).every(args => args.includes("--on") && args.includes("oracle"))).toBe(true);
  });
  test("canonicalizes a selected-machine cwd alias before launching", async () => {
    const alias = dir.startsWith("/private/tmp/") ? dir.replace("/private/tmp/", "/tmp/") : dir;
    const value = await prepareNativePi(cfg, { cwd: alias, model: "fixture/model", effort: "low" });
    expect(value.target.cwd).toBe(dir); expect(state().terminal.cwd).toBe(dir);
  });
  test("reconciles an unknown run once by exact fingerprint without duplicate launch", async () => {
    edit(s => { s.mode = "run-unknown"; });
    expect((await prepareNativePi(cfg, { cwd: dir, model: "fixture/model", effort: "low" })).address).toBe("t101");
    expect(calls().filter(args => args[0] === "run")).toHaveLength(1);
  });
  test.each(["replaced", "wrong-address"])("retains uncertain %s target without killing a terminal", async mode => {
    edit(s => { s.mode = mode; });
    await expect(prepareNativePi(cfg, { on: "oracle", cwd: dir, model: "fixture/model", effort: "low" })).rejects.toThrow();
    expect(calls().some(args => ["kill", "rm"].includes(args[0]!))).toBe(false);
  });
  test("refuses changed session attestation before labeling it", async () => {
    edit(s => { s.snapshot = { model: "wrong/model" }; });
    await expect(prepareNativePi(cfg, { cwd: dir, model: "fixture/model", effort: "low" })).rejects.toThrow("retained exact address");
    expect(calls().some(args => args[0] === "label")).toBe(false);
  });
});

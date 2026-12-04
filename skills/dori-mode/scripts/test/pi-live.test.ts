/**
 * Opt in: IYEN_PI_LIVE=1 IYEN_PI_LIVE_BINARY=/absolute/upstream/pi bun test test/pi-live.test.ts
 * Full hc/local+Oracle path additionally: IYEN_PI_LIVE_HC=1 IYEN_PI_LIVE_ORACLE_BINARY=/absolute/oracle/pi
 * Requires existing hc Oracle connection and integrated src/pi. Never uses customer model credentials.
 */
import { expect, test } from "bun:test";
import { realpathSync, mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const enabled = process.env.IYEN_PI_LIVE === "1";
const live = enabled ? test : test.skip;
const hcLive = enabled && process.env.IYEN_PI_LIVE_HC === "1" ? test : test.skip;
const scripts = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(scripts, "test/fixtures/pi-live-provider.mjs");
const model = "pi-live/smoke";
const effort = "low";
const binary = () => {
  const value = process.env.IYEN_PI_LIVE_BINARY;
  if (!value?.startsWith("/")) throw new Error("Set IYEN_PI_LIVE_BINARY to the absolute installed official Pi CLI");
  return value;
};
// Deliberately strip all scope, API-key and messaging variables from CLI children.
function environment(extra: Record<string, string> = {}) {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmpdir(), TMPDIR: tmpdir(), ...extra };
}
async function command(argv: string[], options: { input?: string; env?: Record<string, string>; timeout?: number } = {}) {
  const child = Bun.spawn(argv, { cwd: scripts, env: options.env ?? environment(), stdin: options.input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (options.input !== undefined && typeof child.stdin !== "number" && child.stdin) { child.stdin.write(options.input); child.stdin.end(); }
  const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? 30_000);
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`${argv[0]} ${argv.slice(1, 4).join(" ")} exited ${code}: ${err}\n${out}`);
    return out;
  } finally { clearTimeout(timer); }
}
async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean, timeout = 30_000): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try { const value = await read(); last = value; if (matches(value)) return value; } catch (error) { last = error; }
    await Bun.sleep(150);
  }
  throw new Error(`Timed out waiting for live state: ${String(last instanceof Error ? last.message : JSON.stringify(last))}`);
}

// Exercises real JSONL command correlation, prompt acceptance, provider stream and persisted session.
async function rpcProbe(argv: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const records: any[] = [];
  const stderr = new Response(child.stderr).text();
  const reading = (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (line.trim()) records.push(JSON.parse(line));
      }
    }
  })();
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
  try {
    send({ id: "before", type: "get_state" });
    const state = await eventually<any>(async () => records.find(x => x.id === "before"), Boolean);
    expect(state.success).toBe(true);
    expect(state.data.model).toMatchObject({ provider: "pi-live", id: "smoke" });
    expect(state.data.thinkingLevel).toBe(effort);
    send({ id: "prompt", type: "prompt", message: "Return the smoke marker." });
    await eventually(async () => records, rows => rows.some(x => x.type === "agent_settled"));
    expect(records.find(x => x.id === "prompt")).toMatchObject({ type: "response", success: true });
    send({ id: "messages", type: "get_messages" });
    const messages = await eventually<any>(async () => records.find(x => x.id === "messages"), Boolean);
    expect(messages.success).toBe(true);
    expect(JSON.stringify(messages.data)).toContain("PI_LIVE_OK");
    expect(JSON.stringify(messages.data)).not.toContain('"stopReason":"error"');
    expect(state.data.sessionId).toBeString();
    expect(state.data.sessionFile).toBeString();
    return state.data;
  } finally {
    child.stdin.end();
    await child.exited;
    await reading;
    const errorText = await stderr;
    clearTimeout(timer);
    if (child.exitCode !== 0) throw new Error(`Official Pi RPC failed (${child.exitCode}): ${errorText}`);
  }
}
const rpcArgs = ["--mode", "rpc", "--provider", "pi-live", "--model", "smoke", "--thinking", effort, "--no-extensions", "--no-skills", "--no-context-files", "--no-mcp"];
live("official Pi RPC uses disposable loopback provider and isolated profile", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-live-rpc-"));
  try {
    const log = join(root, "requests.jsonl");
    const version = await command([process.env.IYEN_PI_LIVE_NODE ?? "node", binary(), "--version"], { env: environment({ HOME: root, PI_CODING_AGENT_DIR: join(root, "version-profile") }) });
    expect(version.trim()).toMatch(/^1\.8\.\d+$/);
    const native = await rpcProbe([process.env.IYEN_PI_LIVE_NODE ?? "node", fixture, ...rpcArgs, "--session-dir", join(root, "sessions")], root, environment({ PI_LIVE_BINARY: binary(), PI_LIVE_REQUEST_LOG: log }));
    expect(readFileSync(native.sessionFile, "utf8")).toContain("PI_LIVE_OK");
    const requests = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: "smoke", reasoning_effort: effort, stream: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 45_000);

hcLive("real CLI serve and upstream Pi lifecycle across local and Oracle hc addresses", async () => {
  const oracleBinary = process.env.IYEN_PI_LIVE_ORACLE_BINARY;
  if (!oracleBinary?.startsWith("/")) throw new Error("Full parity smoke requires IYEN_PI_LIVE_ORACLE_BINARY");
  const node = process.env.IYEN_PI_LIVE_NODE ?? Bun.which("node");
  if (!node) throw new Error("Node is required");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-live-cli-")));
  const source = readFileSync(fixture, "utf8");
  const localProfile = join(root, "profile");
  let localProvider: ReturnType<typeof Bun.spawn> | undefined;
  let remoteProvider: string | undefined;
  let remoteRoot: string | undefined;
  const services: ReturnType<typeof Bun.spawn>[] = [];
  const targets: any[] = [];
  const drains: Promise<unknown>[] = [];
  const stateDirs: string[] = [];
  const cliPath = join(scripts, "src/iyen.ts");
  const hc = async (argv: string[], input?: string) => command(["hc", ...argv], { input });
  const remote = async (argv: string[], input?: string) => hc(["exec", "--on", "oracle", "--timeout", "45", ...(input === undefined ? [] : ["--stdin"]), "--", "/usr/bin/node", ...argv], input);
  try {
    // The actual connection must exist; no implicit remote-to-local fallback.
    const machines = await hc(["machine", "ls", "--json"]);
    expect(machines).toContain("oracle");
    remoteRoot = (await remote(["-e", "process.stdout.write(require('fs').mkdtempSync('/tmp/iyen-pi-live-'))"])).trim();
    expect(remoteRoot).toMatch(/^\/tmp\/iyen-pi-live-[a-zA-Z0-9]+$/);
    const remoteFixture = `${remoteRoot}/provider.mjs`;
    const remoteProfile = `${remoteRoot}/profile`;
    await remote(["-e", "const fs=require('fs');let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>fs.writeFileSync(process.argv[1],s,{mode:0o700}));", remoteFixture], source);
    const provider = Bun.spawn([node, fixture, "--serve-profile", localProfile], { env: environment(), stdout: "pipe", stderr: "pipe" });
    localProvider = provider;
    drains.push(new Response(provider.stdout).text(), new Response(provider.stderr).text());
    await eventually(async () => JSON.parse(readFileSync(join(localProfile, "ready.json"), "utf8")), value => Boolean(value.port));
    const launchedProvider = JSON.parse(await hc(["run", "--json", "--on", "oracle", "--bg", "--no-parent", "--no-notify", "--cwd", remoteRoot, "--", "/usr/bin/node", remoteFixture, "--serve-profile", remoteProfile]));
    remoteProvider = launchedProvider.address;
    expect(remoteProvider).toMatch(/^oracle\/t[0-9a-z]+$/);
    await eventually(async () => JSON.parse(await remote(["-e", "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))", `${remoteProfile}/ready.json`])), value => Boolean(value.port));

    const service = async (name: string) => {
      const configPath = join(root, `${name}.json`);
      const stateDir = join(root, `${name}-state`);
      stateDirs.push(stateDir);
      writeFileSync(configPath, JSON.stringify({ stateDir, defaultCwd: root,
        local: { node, binary: binary(), root: join(root, "hosts"), agentDir: localProfile },
        machines: { oracle: { node: "/usr/bin/node", binary: oracleBinary, root: `${remoteRoot}/hosts`, agentDir: remoteProfile } },
        ingress: [], hooks: {}, closeAfterMin: 10000,
        guard: { memFreeMinPct: 0, diskFreeMinGb: 0, panesMax: 12 },
      }));
      const env = environment({ IYEN_PI_CONFIG: configPath });
      const child = Bun.spawn([process.execPath, cliPath, "serve"], { cwd: scripts, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      services.push(child);
      drains.push(new Response(child.stdout).text(), new Response(child.stderr).text());
      const cli = async (...argv: string[]) => JSON.parse(await command([process.execPath, cliPath, ...argv], { env, timeout: 60_000 }));
      const row = (key: string) => JSON.parse(readFileSync(join(stateDir, "lanes", `${key}.json`), "utf8"));
      await eventually(() => cli("health"), value => Boolean(value));
      return { cli, row };
    };
    const owner = await service("owner");
    await owner.cli("pi", "--model", model, "--effort", effort, "--cwd", root);
    const lead = owner.row("lead");
    targets.push(lead.pi);
    expect(lead.pi.sessionId).toBeString();
    expect(lead.pi.machine).toBeUndefined();
    expect(lead.pi.address).toBeString();
    expect(lead.runtime).toMatchObject({ kind: "pi", backend: "hc-pi", model, effort });
    expect(JSON.stringify(await owner.cli("status", "lead"))).toContain(lead.pi.sessionId);

    const brief = join(root, "brief.md"); writeFileSync(brief, "Return the smoke marker. Do not use tools.");
    const payload = join(root, "input.txt"); writeFileSync(payload, "Return the smoke marker again.");
    for (const on of [undefined, "oracle"]) {
      const key = on ? "remote-smoke" : "local-smoke";
      const scratch = on ? remoteRoot : root;
      const cwd = join(scratch,"repo"), bare = join(scratch,"origin.git");
      const exec = (argv: string[]) => hc(["exec", ...(on ? ["--on",on] : []), "--", ...argv]);
      await exec(["git","init","--bare",bare]);
      await exec(["git","init","-b","main",cwd]);
      await exec(["git","-C",cwd,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","-m","base"]);
      await exec(["git","-C",cwd,"push",bare,"main:refs/heads/main"]);
      await exec(["git","-C",cwd,"fetch",bare,"main:refs/remotes/origin/main"]);
      const launch = on ? owner.cli : async (...args: string[]) => JSON.parse(await hc(["exec","--",join(lead.pi.controlDir,"bin","iyen"), ...args]));
      const launched = await launch("launch", key, "--worktree", "--title", key, "--brief", brief, "--done", 'command ["/usr/bin/true"]', "--cwd", cwd, "--model", model, "--effort", effort, ...(on ? ["--on", on] : []));
      expect(launched.startup).toStartWith("STARTUP_OK");
      const lane = owner.row(key); targets.push(lane.pi);
      expect(lane.pi.machine).toBe(on);
      expect(lane.runtime).toMatchObject({ kind: "pi", model, effort });
      expect(lane.pi.address).toBeString();
      if (on) expect(lane.pi.address).toStartWith("oracle/");
      const bridge = join(lane.pi.controlDir, "bin", "iyen");
      const placement = on ? ["--on", on] : [];
      const recorded = JSON.parse(await hc(["exec", ...placement, "--", bridge, "checkpoint", "record", key,
        "--stage", "validating", "--evidence", "scoped bridge", "--next-action", "verify", "--event-id", key]));
      expect(recorded).toBeTruthy();
      const checkpoints = await owner.cli("checkpoint", "list", key);
      expect(JSON.stringify(checkpoints)).toContain("scoped bridge");
      const operationId = `live-${key}`;
      const send = () => owner.cli("input", key, "--text-file", payload, "--operation-id", operationId);
      await eventually(send, value => Boolean(value.turnId));
      const receipt = await eventually(() => owner.cli("input-status", key, "--operation-id", operationId, "--text-file", payload), value => typeof value.turnId === "string");
      expect(receipt.turnId).toBeString();
      expect((await send()).turnId).toBe(receipt.turnId);
      await owner.cli("pause", key);
      expect(owner.row(key).status).toBe("paused");
      await owner.cli("resume", key);
      expect(owner.row(key).status).toBe("working");
      expect(await owner.cli("close", key, "--note", "Disposable smoke completed")).toMatchObject({ closed: true });
      const closed = owner.row(key);
      expect(closed.status).toBe("closed");
      expect(closed.resumeRefs[lane.cwd].sha).toMatch(/^[a-f0-9]{40}$/);
      const resumed = await owner.cli("reopen",key,"--operation-id","reopen-"+key);
      targets.push(resumed.lane.pi);
      expect(resumed.sessionId).toBe(lane.pi.sessionId);
      expect(resumed.lane.pi.address).not.toBe(lane.pi.address);
      expect((await owner.cli("close",key,"--note","Resume verified")).closed).toBe(true);
    }

    // Separate services borrow exact existing native sessions; detach/handoff must never stop them.
    const remoteOwner = await service("remote-owner");
    await remoteOwner.cli("pi", "--model", model, "--effort", effort, "--on", "oracle", "--cwd", remoteRoot);
    const next = remoteOwner.row("lead"); targets.push(next.pi);
    const borrower = await service("borrower");
    await borrower.cli("lead-attach", "--address", lead.pi.address, "--session-id", lead.pi.sessionId, "--cwd", root);
    const attached = borrower.row("lead");
    expect(attached.pi.sessionId).toBe(lead.pi.sessionId);
    expect(attached.piLead.borrowed).toBe(true);
    const handoff = ["--from-instance", attached.runtime.hostInstanceId, "--from-generation", String(attached.runtime.generation), "--address", next.pi.address, "--session-id", next.pi.sessionId, "--cwd", remoteRoot];
    await borrower.cli("lead-handoff-preview", ...handoff);
    await borrower.cli("lead-handoff", ...handoff, "--operation-id", "live-handoff", "--no-mail");
    const replaced = borrower.row("lead");
    expect(replaced.pi.sessionId).toBe(next.pi.sessionId);
    expect(replaced.pi.machine).toBe("oracle");
    expect(replaced.runtime.hostInstanceId).not.toBe(attached.runtime.hostInstanceId);
    await borrower.cli("lead-detach", "--instance", replaced.runtime.hostInstanceId, "--generation", String(replaced.runtime.generation));
    expect(borrower.row("lead").piLead.detachedAt).toBeString();
    const prepared = await borrower.cli("prepare", "--cwd", root, "--model", model, "--effort", effort);
    targets.push(prepared.target);
    await borrower.cli("lead-attach", "--address", prepared.address, "--session-id", prepared.sessionId, "--cwd", root);
    const nativeLead = borrower.row("lead");
    const nativeStatus = await hc(["exec","--",join(prepared.target.controlDir,"bin","iyen"),"status","lead"]);
    expect(nativeStatus).toContain(prepared.sessionId);
    const nativeReceipt = await borrower.cli("input","lead","--operation-id","native-attached-input","--text-file",payload);
    expect(nativeReceipt.turnId).toStartWith("pi-entry:" + prepared.sessionId + ":");
    // Keep a real upstream TUI turn streaming while the service queues a worker report.
    await hc(["send", prepared.address, "IYEN_LIVE_HOLD_STREAM"]);
    await eventually(async () => readFileSync(join(localProfile, "stream-started"), "utf8"), () => true);
    const reportId = "report:lead:live-busy-report";
    try {
      await borrower.cli("report", "lead", "--kind", "milestone", "--event-id", "live-busy-report", "--text-file", payload);
      const batch = await eventually(async () => {
        const state = JSON.parse(readFileSync(join(prepared.target.controlDir, "native-state.json"), "utf8"));
        return Object.entries(state.operations).find(([id]) => id.startsWith("report-batch:"))?.[1] as { claimed?: boolean };
      }, op => op?.claimed === true, 15_000);
      expect(batch.claimed).toBe(true);
    } finally { writeFileSync(join(localProfile, "release-stream"), ""); }
    const delivered = await eventually(async () => (await borrower.cli("mail", "list")).inbox.find((r: any) => r.id === reportId), r => r?.state === "sent");
    const entry = readFileSync(prepared.target.sessionFile, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .find(row => row.type === "message" && delivered.turnId === `pi-entry:${prepared.sessionId}:${row.id}`);
    expect(JSON.stringify(entry?.message)).toContain(reportId);
    await borrower.cli("lead-detach","--instance",nativeLead.runtime.hostInstanceId,"--generation",String(nativeLead.runtime.generation));
    // Direct host inspect proves both borrowed upstream processes survived.
    for (const target of [lead.pi, next.pi]) {
      const inspected = JSON.parse(await hc(["exec", "--stdin", ...(target.machine ? ["--on", target.machine] : []), "--", target.node, join(dirname(target.controlDir), "host.mjs"), "call", target.controlDir, target.instance, "inspect"], "{}"));
      expect(inspected.sessionId).toBe(target.sessionId);
    }
  } finally {
    for (const child of services) child.kill("SIGTERM");
    await Promise.all(services.map(async child => { const timer = setTimeout(() => child.kill("SIGKILL"), 3000); try { await child.exited; } finally { clearTimeout(timer); } }));
    // Include partial launches whose CLI failed after durably saving their target.
    for (const stateDir of stateDirs) {
      let files: string[]; try { files = readdirSync(join(stateDir, "lanes")); } catch { continue; }
      for (const file of files.filter(file => file.endsWith(".json"))) {
        const target = JSON.parse(readFileSync(join(stateDir, "lanes", file), "utf8")).pi;
        if (target && !targets.some(saved => saved.address === target.address)) targets.push(target);
      }
    }
    // End only exact hosts created by this test; never enumerate/read unrelated terminals.
    for (const target of targets.reverse()) {
      try { await hc(["kill", target.address]); } catch { /* close may already have stopped it */ }
      try { await hc(["rm", target.address]); } catch { /* active/error evidence remains visible */ }
    }
    if (localProvider) {
      localProvider.kill("SIGTERM");
      const timer = setTimeout(() => localProvider?.kill("SIGKILL"), 3000);
      try { await localProvider.exited; } finally { clearTimeout(timer); }
    }
    if (remoteProvider) {
      await hc(["kill", remoteProvider]);
      await hc(["rm", remoteProvider]);
    }
    await Promise.all(drains);
    if (remoteRoot) await remote(["-e", "require('fs').rmSync(process.argv[1],{recursive:true,force:true})", remoteRoot]);
    rmSync(root, { recursive: true, force: true });
  }
}, 240_000);

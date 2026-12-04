import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Registry } from "../src/registry.ts";
import { Mailbox } from "../src/mailbox.ts";
import { defaultConfig } from "../src/config.ts";
import { realClock, type RunOptions } from "../src/run.ts";
import { piSocket } from "../src/pi/client.ts";
import type { PiCaller, PiContext, PiLaunch, PiTarget } from "../src/pi/types.ts";

// This bundle isolates the fixture transport from all other Pi test files.
let handleLanes: typeof import("../src/pi/lanes.ts").handleLanes;
let PiService: typeof import("../src/pi/service.ts").PiService;
const bundleDir = mkdtempSync(join(tmpdir(), "pi-lanes-bundle-"));
const fixtureSymbol = Symbol.for("iyen.pi-lanes.test.transport");
const transport = {
  startPi: async (_cfg: unknown, spec: PiLaunch): Promise<PiTarget> => {
    starts.push(spec);
    const lane = await ctx.registry.read(spec.key);
    expect(lane?.runtime?.hostInstanceId).toBe(spec.instance);
    expect(lane?.dispatchBlocked).toBe(true);
    expect(ctx.operations.list().some(op => op.state === "sending" && (op.metadata as any).instance === spec.instance)).toBe(true);
    if (startError) throw new Error("spawn outcome unknown");
    return makeTarget(spec);
  },
  stopPi: async (target: PiTarget) => { stops.push(target); if (stopError) throw new Error("stop outcome unknown"); },
  inspectPiTerminal: async (_cfg: unknown, address: string) => {
    if (!adopted || adopted.address !== address) throw new Error("unowned terminal");
    return adopted;
  },
  callPi: async (target: PiTarget, action: string) => {
    controls.push({ target, action });
    return { ...target, threadId: target.sessionId, state: nativeState, held: action === "hold", goal: null, ...profile, ...snapshotPatch };
  },
  machineRun: async (_cfg: unknown, on: string | undefined, argv: readonly string[], opts?: RunOptions) => {
    commands.push({ on, argv: [...argv], opts });
    if (isSample(argv)) return sample(argv);
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv[0]?.endsWith("node")) return missing.has(argv.at(-1)!) ? { code: 3, out: "", err: "" } : ok();
    if (argv[0] === "verify") return ok("verified");
    if (argv[0] !== "git") throw new Error(`Unexpected command ${argv.join(" ")}`);
    if (argv.includes("rev-parse")) return argv.some(arg => arg.startsWith("refs/heads/"))
      ? branchHead ? ok(branchHead) : { code: 1, out: "", err: "" } : ok(head);
    if (argv.includes("--show-current")) return ok("iyen/owned");
    if (argv.includes("show-ref")) return branchHead ? ok(branchHead) : { code: 1, out: "", err: "" };
    if (argv.includes("status")) return ok(dirty);
    if (argv.includes("rev-list")) return ok(ahead);
    if (argv.includes("worktree") && argv.includes("remove")) missing.add(argv.at(-1)!);
    if (argv.includes("worktree") && argv.includes("add")) {
      if (worktreeError) return { code: 128, out: "", err: "worktree already exists" };
      missing.delete(argv[argv.indexOf("add") + (argv.includes("--detach") ? 2 : argv.includes("-b") ? 3 : 1)]!);
    }
    return ok();
  },
};
beforeAll(async () => {
  (globalThis as any)[fixtureSymbol] = transport;
  for (const entry of ["lanes", "service"]) {
    const built = await Bun.build({ entrypoints: [resolve(import.meta.dir, `../src/pi/${entry}.ts`)], target: "bun",
      plugins: [{ name: "lane-fixture-transport", setup(build) {
        build.onResolve({ filter: /^\.\/transport\.ts$/ }, () => ({ path: "transport", namespace: "lane-fixture" }));
        build.onLoad({ filter: /.*/, namespace: "lane-fixture" }, () => ({ loader: "js", contents:
          'const t=globalThis[Symbol.for("iyen.pi-lanes.test.transport")]; export const withPiServiceCalls=(_hook,effect)=>effect(); export const leadInstructions=()=>""; export const findPi=async()=>undefined; export const exitedPi=async()=>false; export const startPi=(...a)=>t.startPi(...a); export const stopPi=(...a)=>t.stopPi(...a); export const inspectPiTerminal=(...a)=>t.inspectPiTerminal(...a); export const callPi=(...a)=>t.callPi(...a); export const machineRun=(...a)=>t.machineRun(...a);' }));
      } }] });
    if (!built.success) throw new AggregateError(built.logs, "Could not build lane fixture");
    await Bun.write(join(bundleDir, `${entry}.mjs`), built.outputs[0]!);
  }
  ({ handleLanes } = await import(join(bundleDir, "lanes.mjs")));
  ({ PiService } = await import(join(bundleDir, "service.mjs")));
});
afterAll(() => { delete (globalThis as any)[fixtureSymbol]; rmSync(bundleDir, { recursive: true, force: true }); });

let dir: string, ctx: PiContext;
let starts: PiLaunch[], stops: PiTarget[], controls: { target: PiTarget; action: string }[];
let commands: { on?: string; argv: string[]; opts?: RunOptions }[];
let missing: Set<string>, startError: boolean, stopError: boolean, inputError: boolean, worktreeError: boolean;
let adopted: PiTarget | undefined, snapshotPatch: Record<string, unknown>, nativeState: string;
let dirty: string, ahead: string, branchHead: string | undefined;
let localCwd: string, resources: { memFreePct: number; diskFreeGb: number }, sampleError: boolean;
const isSample = (argv: readonly string[]) => ["sysctl", "memory_pressure", "df", "cat"].includes(argv[0]!);
const sample = async (argv: readonly string[]) => {
  if (!isSample(argv)) throw new Error(`Operator runner must not run target command ${argv.join(" ")}`);
  if (sampleError) throw new Error("Host sample unavailable");
  const out = argv[0] === "memory_pressure" ? `System-wide memory free percentage: ${resources.memFreePct}%`
    : argv[0] === "df" ? `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/test 999999999 0 ${resources.diskFreeGb * 1048576} 1% /\n`
    : argv.includes("vm.loadavg") ? "{ 1.0 1.0 1.0 }" : "total = 1024M used = 0M free = 1024M";
  return { code: 0, out, err: "" };
};
const head = "a".repeat(40), profile = { model: "provider/model", effort: "high" };
const admin: PiCaller = { role: "admin" };
const makeTarget = (spec: PiLaunch): PiTarget => ({ key: spec.key, instance: spec.instance, machine: spec.on,
  address: spec.on ? `${spec.on}:t-lane` : "t-lane", cwd: spec.cwd, sessionId: spec.sessionId ?? `session-${spec.instance}`,
  sessionFile: spec.sessionFile ?? `/native/${spec.instance}.jsonl`, controlDir: `/native/control/${spec.instance}`, node: "/usr/bin/node" });
const baseArgs = () => ({ key: "lane-one", title: "Lane one", brief: join(dir, "brief.md"), done: 'command ["verify"]',
  cwd: localCwd, ...profile, operationId: "launch-one" });
const launch = (patch: Record<string, unknown> = {}) => handleLanes(ctx, "launch", { ...baseArgs(), ...(patch.on ? { cwd: "/target/repo" } : {}), ...patch }, admin);
const get = async () => (await ctx.registry.read("lane-one"))!;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pi-lanes-"));
  localCwd = join(dir, "repo"); mkdirSync(localCwd);
  resources = { memFreePct: 80, diskFreeGb: 100 }; sampleError = false;
  starts = []; stops = []; controls = []; commands = []; missing = new Set(); startError = false; stopError = false; inputError = false;
  adopted = undefined; snapshotPatch = {}; nativeState = "idle"; dirty = ""; ahead = "0"; branchHead = head; worktreeError = false;
  const common = { ...defaultConfig("/operator"), stateDir: dir, defaultCwd: localCwd };
  const registry = new Registry(dir); registry.enableJournal(dir);
  ctx = { cfg: { common, local: { binary: "/pi", node: "/usr/bin/node", root: "/native" },
    machines: { oracle: { binary: "/remote/pi", node: "/usr/bin/node", root: "/remote/native" } } },
    registry, inbox: new Mailbox(dir, "inbox"), outbox: new Mailbox(dir, "outbox"), operations: new Mailbox(dir, "operations"),
    run: sample,
    input: async (key, text, id) => {
      const lane = (await registry.read(key))!; if (lane.dispatchBlocked) throw new Error("held");
      ctx.inbox.put({ id, target: key, text, state: "queued", attachmentInstance: lane.runtime!.hostInstanceId, at: new Date().toISOString() });
      const result = await ctx.inbox.deliver(id, async () => { if (inputError) throw new Error("input outcome unknown"); return { turnId: `turn:${id}` }; });
      return { turnId: result.turnId! };
    },
    flow: lane => ({ registry, config: common, clock: realClock, exists: path => !missing.has(path),
      run: (argv, opts) => transport.machineRun(ctx.cfg, lane.machine, argv, opts),
      queueInput: async (key, text, id) => { ctx.inbox.put({ id, target: key, text, state: "queued", at: new Date().toISOString() }); },
      runtime: {
        inspect: async () => ({ threadId: lane.pi!.sessionId, state: "idle", goal: null }), input: ctx.input,
        hold: async () => { controls.push({ target: lane.pi!, action: "hold" }); return { threadId: lane.pi!.sessionId, state: "idle", goal: null }; },
        release: async () => { controls.push({ target: lane.pi!, action: "release" }); return { threadId: lane.pi!.sessionId, state: "idle", goal: null }; },
        stop: async key => { await transport.stopPi(lane.pi!); await registry.update(key, current => ({ ...current, runtime: { ...current.runtime!, state: "stopped" } })); },
      } }),
  };
  await Bun.write(join(dir, "brief.md"), "Inspect the assigned repository and implement the bounded task.");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

for (const on of [undefined, "oracle"]) {
  for (const resource of ["memFreePct", "diskFreeGb"] as const) {
    test(`${on ?? "local"} ${resource} admission queues the same intent before launch side effects`, async () => {
      resources[resource] = 0;
      const args = { on, worktree: true };
      const held = await launch(args);
      expect(held).toMatchObject({ queued: true, retryable: true, operationId: "launch-one" });
      expect(held.reasons.join(" ")).toContain(resource === "memFreePct" ? "memory free" : "disk free");
      const instance = (ctx.operations.get("launch-one")!.metadata as any).instance;
      expect(ctx.operations.get("launch-one")?.state).toBe("queued");
      expect(await ctx.registry.list()).toEqual([]); expect(ctx.inbox.list()).toEqual([]);
      expect(existsSync(join(dir, "briefs"))).toBe(false);
      expect(starts).toEqual([]); expect(stops).toEqual([]); expect(controls).toEqual([]);
      expect(commands.every(call => call.on === on && isSample(call.argv))).toBe(true);
      ctx.operations = new Mailbox(dir, "operations");
      await expect(launch({ ...args, title: "Changed intent" })).rejects.toThrow("different content");
      expect((await launch(args)).queued).toBe(true);
      expect((ctx.operations.get("launch-one")!.metadata as any).instance).toBe(instance);
      resources = { memFreePct: 80, diskFreeGb: 100 };
      const result = await launch(args);
      expect(result.startup).toStartWith("STARTUP_OK");
      expect(starts).toHaveLength(1); expect(starts[0]?.instance).toBe(instance);
      expect(ctx.operations.get("launch-one")?.state).toBe("sent");
      expect(await launch(args)).toEqual(result); expect(starts).toHaveLength(1);
    });
  }
}

test("an unavailable admission sample remains queued and can retry after recovery", async () => {
  sampleError = true;
  await expect(launch({ worktree: true })).rejects.toThrow("Host sample unavailable");
  const instance = (ctx.operations.get("launch-one")!.metadata as any).instance;
  expect(ctx.operations.get("launch-one")?.state).toBe("queued");
  expect(await ctx.registry.list()).toEqual([]); expect(starts).toEqual([]); expect(commands).toEqual([]);
  expect(existsSync(join(dir, "briefs"))).toBe(false);
  ctx.operations = new Mailbox(dir, "operations"); sampleError = false;
  await launch({ worktree: true }); expect(starts[0]?.instance).toBe(instance);
});

test("the target host lane budget blocks a new launch until a lane closes", async () => {
  ctx.cfg.common = { ...ctx.cfg.common, guard: { ...ctx.cfg.common.guard, panesMax: 1 } };
  await launch({ on: "oracle" });
  // The local budget is independent of the registered Oracle lane.
  await launch({ key: "local-lane", operationId: "local-launch" });
  const args = { on: "oracle", key: "next-lane", operationId: "next-launch", worktree: true };
  const held = await launch(args);
  expect(held).toMatchObject({ queued: true, reasons: ["panes 1 >= 1"] });
  expect(await ctx.registry.read("next-lane")).toBeNull(); expect(starts).toHaveLength(2);
  expect(commands.some(call => call.argv.includes("worktree"))).toBe(false);
  expect((await handleLanes(ctx, "close", { key: "lane-one" }, admin)).closed).toBe(true);
  expect((await launch(args)).startup).toStartWith("STARTUP_OK next-lane"); expect(starts).toHaveLength(3);
});

test("local launch canonicalizes a native symlink cwd before binding the session", async () => {
  const link = join(dir, "repo-link"); symlinkSync(localCwd, link, "dir");
  await launch({ cwd: link });
  expect(starts[0]?.cwd).toBe(realpathSync(localCwd));
  expect((await get()).repository).toBe(realpathSync(localCwd));
  expect((await get()).pi?.cwd).toBe(realpathSync(localCwd));
  ctx.cfg.common = { ...ctx.cfg.common, defaultCwd: link };
  await launch({ cwd: undefined, key: "default-lane", operationId: "default-launch" });
  expect(starts[1]?.cwd).toBe(realpathSync(localCwd));
});

test("the actual iyen entrypoint keeps denied launches retryable through the Pi service", async () => {
  const service = new PiService(ctx), token = "lane-admission-fixture";
  const socket = piSocket(dir), config = join(dir, "pi.json"), preload = join(dir, "ipc-fixture.ts");
  await Bun.write(config, JSON.stringify({ stateDir: dir, defaultCwd: localCwd, local: ctx.cfg.local }));
  await Bun.write(join(dir, "pi-control.json"), JSON.stringify({ token }));
  // Bridge only the IPC fetch over stdio: the real entrypoint, parser, config,
  // client and service still execute without requiring a sandbox socket grant.
  await Bun.write(preload, `globalThis.fetch = async (_url, init) => {
    console.log("IYEN_FIXTURE_REQUEST " + JSON.stringify({ ...JSON.parse(init.body), authorization: init.headers.authorization, unix: init.unix }));
    const body = JSON.parse(await Bun.stdin.text());
    return Response.json(body, { status: body.error ? 409 : 200 });
  };`);
  const invoke = async (expectedCode = 0) => {
    const child = Bun.spawn([process.execPath, "--preload", preload, resolve(import.meta.dir, "../src/iyen.ts"), "launch", "lane-one",
      "--title", "Lane one", "--brief", join(dir, "brief.md"), "--done", 'command ["verify"]',
      "--cwd", localCwd, "--model", profile.model, "--effort", profile.effort, "--worktree", "--operation-id", "entry-launch", "--json"],
      { cwd: localCwd, env: { PATH: process.env.PATH, HOME: dir, IYEN_PI_CONFIG: config }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      const output = (async () => {
        const decoder = new TextDecoder(); let buffer = "", out = "", requests = 0;
        for await (const chunk of child.stdout) {
          buffer += decoder.decode(chunk, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            if (!line.startsWith("IYEN_FIXTURE_REQUEST ")) { out += line + "\n"; continue; }
            const request = JSON.parse(line.slice("IYEN_FIXTURE_REQUEST ".length)); requests++;
            expect(request.authorization).toBe(`Bearer ${token}`); expect(request.unix).toBe(socket);
            let body;
            try { body = { result: await service.handle(request.action, request.args) }; }
            catch (error) { body = { error: (error as Error).message }; }
            child.stdin.write(JSON.stringify(body)); child.stdin.end();
          }
        }
        expect(requests).toBe(1); return out + buffer;
      })();
      const [code, out, err] = await Promise.all([child.exited, output, new Response(child.stderr).text()]);
      expect({ code, err }).toEqual({ code: expectedCode, err: "" }); return JSON.parse(out);
    } finally { clearTimeout(timer); }
  };
  try {
    resources.memFreePct = 0;
    expect(await invoke(4)).toMatchObject({ queued: true, retryable: true, operationId: "entry-launch" });
    const instance = (ctx.operations.get("entry-launch")!.metadata as any).instance;
    expect(ctx.operations.get("entry-launch")?.state).toBe("queued"); expect(await ctx.registry.list()).toEqual([]);
    expect(starts).toEqual([]); expect(commands).toEqual([]); expect(existsSync(join(dir, "briefs"))).toBe(false);
    ctx.operations = new Mailbox(dir, "operations"); resources.memFreePct = 80;
    expect((await invoke()).startup).toStartWith("STARTUP_OK"); expect(starts[0]?.instance).toBe(instance);
    expect((await invoke()).startup).toStartWith("STARTUP_OK"); expect(starts).toHaveLength(1);
    const lane = await get(), caller: PiCaller = { role: "lane", key: lane.key, instance };
    const leadTarget = { ...lane.pi!, key: "lead", instance: "lead-instance", address: "t-lead", sessionId: "lead-session" };
    await ctx.registry.write({ ...lane, key: "lead", role: "lead", revision: undefined, pi: leadTarget, hcTerminal: leadTarget.address,
      runtime: { ...lane.runtime!, hostInstanceId: leadTarget.instance, threadId: leadTarget.sessionId } });
    const report = { argv: ["report", "lane-one", "--kind", "done", "--text-file", "/worker/report", "--event-id", "scoped-report"], files: { "/worker/report": "Admission checks passed; ready for parent review." } };
    expect((await service.handle("cli", report, caller)).result).toEqual({ recorded: true });
    await service.handle("cli", report, caller);
    expect(ctx.inbox.list().filter(row => row.target === "lead")).toHaveLength(1);
    await service.handle("cli", { argv: ["claim-done", "--evidence", "Admission and lifecycle checks passed"] }, caller);
    expect((await service.handle("close", { key: lane.key }, admin)).closed).toBe(true);
    expect((await get()).resumeRefs?.[lane.cwd!]?.sha).toBe(head);
    expect(stops).toHaveLength(1);
    await expect(service.handle("cli", report, caller)).rejects.toThrow("capability expired");
  } finally { rmSync(dirname(socket), { recursive: true, force: true }); }
}, 15000);

test("launch persists stable identity before spawn; startup success requires native input receipt", async () => {
  const result = await launch(); expect(result.startup).toStartWith("STARTUP_OK lane-one "); expect(result.turnId).toBe("turn:launch:launch-one");
  expect((await get()).pi?.instance).toBe(starts[0]!.instance); expect(ctx.operations.get("launch-one")?.state).toBe("sent");
  expect(ctx.inbox.list()[0]?.state).toBe("sent"); expect(await launch()).toEqual(result); expect(starts).toHaveLength(1);
});
test("unknown spawn cannot be replayed after durable mailbox reload", async () => {
  startError = true; await expect(launch()).rejects.toThrow("spawn outcome unknown");
  expect((await get()).runtime?.hostInstanceId).toBe(starts[0]!.instance); ctx.operations = new Mailbox(dir, "operations"); startError = false;
  resources.memFreePct = 0;
  await expect(launch()).rejects.toThrow("do not replay"); expect(starts).toHaveLength(1);
});
test("unknown initial input never reports startup success or resubmits", async () => {
  inputError = true; expect((await launch()).startup).toStartWith("STARTUP_UNCONFIRMED");
  expect(ctx.inbox.list()[0]?.state).toBe("unknown"); expect((await get()).dispatchBlocked).toBe(true);
  await expect(launch()).rejects.toThrow("do not replay"); expect(starts).toHaveLength(1);
});
test("operation IDs are bound to exact action and payload", async () => {
  await launch(); await expect(launch({ title: "Different task" })).rejects.toThrow("different content");
  await expect(handleLanes(ctx, "recover", { key: "lane-one", operationId: "launch-one" }, admin)).rejects.toThrow("different content");
});
test("invalid key, missing stable ID, selection or Done signal cannot spawn", async () => {
  for (const patch of [{ key: "../escape" }, { operationId: "" }, { model: "" }, { effort: undefined }, { done: "looks good" }, { role: "lead" }])
    await expect(launch(patch)).rejects.toThrow();
  expect(starts).toHaveLength(0);
});
test("remote launch requires explicit absolute target cwd", async () => {
  for (const cwd of [undefined, "relative"]) await expect(launch({ on: "oracle", cwd, operationId: `cwd-${cwd}` })).rejects.toThrow("explicit absolute cwd");
  await expect(launch({ on: "unknown", operationId: "bad-machine" })).rejects.toThrow("Unknown Pi machine"); expect(starts).toHaveLength(0);
});
test("remote brief stays operator-local while Git and cwd checks execute on target", async () => {
  await launch({ on: "oracle", worktree: true }); const lane = await get();
  expect(lane.cwd).toBe("/target/repo/.iyen-worktrees/lane-one"); expect(lane.worktrees).toEqual([lane.cwd!]); expect(lane.baseSha).toBe(head);
  expect(starts[0]?.on).toBe("oracle"); expect(commands.every(call => call.on === "oracle")).toBe(true);
  expect(commands.filter(call => !isSample(call.argv)).every(call => call.opts?.cwd)).toBe(true);
  expect(commands.some(call => call.argv.includes("worktree") && call.argv.includes("add"))).toBe(true); expect(await Bun.file(lane.brief).text()).toContain("Iyen Pi lane contract");
});
test("readiness must attest exact native identity and profile", async () => {
  snapshotPatch = { sessionId: "wrong-session" }; await expect(launch()).rejects.toThrow("identity mismatch");
  expect((await get()).dispatchBlocked).toBe(true); expect((await get()).pi).toBeDefined(); expect(ctx.inbox.list()).toEqual([]);
});
test("lead lifecycle and stale or cross-lane capabilities are rejected", async () => {
  await launch(); await expect(handleLanes(ctx, "pause", { key: "lead" }, admin)).rejects.toThrow("cannot manage the lead");
  for (const [action, key, instance] of [["pause", "lane-one", (await get()).pi!.instance], ["claim-done", "lane-one", "stale"], ["claim-done", "other-lane", "x"]])
    await expect(handleLanes(ctx, action!, { key, evidence: "checked" }, { role: "lane", key: "lane-one", instance })).rejects.toThrow();
  await handleLanes(ctx, "claim-done", { evidence: "all checks pass" }, { role: "lane", key: "lane-one", instance: (await get()).pi!.instance }); expect((await get()).status).toBe("done-claimed");
});
test("a valid lead capability can differ from its host instance", async () => {
  await launch(); const target = { ...makeTarget({ ...starts[0]!, key: "lead", instance: "lead-host" }), address: "t-lead" };
  await ctx.registry.write({ ...(await get()), key: "lead", role: "lead", revision: undefined, pi: target, hcTerminal: target.address,
    runtime: { ...(await get()).runtime!, hostInstanceId: "lead-capability", threadId: target.sessionId } });
  const caller: PiCaller = { role: "lead", key: "lead", instance: "lead-capability" };
  expect((await handleLanes(ctx, "pause", { key: "lane-one" }, caller)).code).toBe(0);
  await expect(handleLanes(ctx, "resume", { key: "lane-one" }, { ...caller, instance: "stale" })).rejects.toThrow("capability required");
});
test("pause and resume are idempotent and use shared lifecycle helpers", async () => {
  await launch(); const args = { key: "lane-one" }; await handleLanes(ctx, "pause", args, admin); await handleLanes(ctx, "pause", args, admin);
  expect((await get()).status).toBe("paused"); expect(controls.filter(call => call.action === "hold")).toHaveLength(1);
  await handleLanes(ctx, "resume", args, admin); await handleLanes(ctx, "resume", args, admin);
  expect((await get()).status).toBe("working"); expect(controls.filter(call => call.action === "release")).toHaveLength(1);
});
test("duplicate claims and objections do not repeat continuation input", async () => {
  await launch(); const args = { key: "lane-one", evidence: "checks pass" };
  await handleLanes(ctx, "claim-done", args, admin); await handleLanes(ctx, "claim-done", args, admin); expect((await get()).history).toHaveLength(1);
  const objection = { key: "lane-one", reasons: ["Add missing coverage"] }; await handleLanes(ctx, "object-done", objection, admin); await handleLanes(ctx, "object-done", objection, admin);
  expect(controls.filter(call => call.action === "release")).toHaveLength(1); expect(ctx.inbox.list()).toHaveLength(2);
});
test("close verifies target evidence, preserves resume refs, cleans only owned remote worktree", async () => {
  await launch({ on: "oracle", worktree: true }); expect((await handleLanes(ctx, "close", { key: "lane-one" }, admin)).closed).toBe(true);
  const lane = await get(); expect(lane.status).toBe("closed"); expect(lane.resumeRefs?.[lane.cwd!]).toEqual({ sha: head, branch: "iyen/owned" }); expect(stops).toHaveLength(1);
  expect(commands.filter(call => call.argv[0] === "git" || call.argv[0] === "verify").every(call => call.on === "oracle")).toBe(true);
  expect(commands.filter(call => call.argv.includes("remove")).map(call => call.argv.at(-1))).toEqual([lane.cwd!]);
  expect((await handleLanes(ctx, "close", { key: lane.key }, admin)).closed).toBe(true); expect(stops).toHaveLength(1);
});
test("dirty or unpushed work prevents cleanup", async () => {
  await launch({ on: "oracle", worktree: true }); dirty = "?? owner-work.txt";
  expect((await handleLanes(ctx, "close", { key: "lane-one" }, admin)).closed).toBe(false);
  expect(commands.some(call => call.argv.includes("remove"))).toBe(false); expect((await get()).status).toBe("not-done");
});
test("recover resumes exact native session without replaying brief", async () => {
  await launch({ on: "oracle" }); const before = await get(); const args = { key: before.key, operationId: "recover-one" };
  expect((await handleLanes(ctx, "recover", args, admin)).recovering).toBe(true); expect(stops).toEqual([before.pi!]);
  expect(starts[1]?.sessionId).toBe(before.pi!.sessionId); expect(starts[1]?.sessionFile).toBe(before.pi!.sessionFile); expect(starts[1]?.on).toBe("oracle");
  expect(starts[1]?.instance).not.toBe(before.pi!.instance); expect((await get()).runtime?.generation).toBe(2); expect(ctx.inbox.list()).toHaveLength(1);
  await handleLanes(ctx, "recover", args, admin); expect(starts).toHaveLength(2); expect(stops).toHaveLength(1);
});
test("uncertain stop blocks replacement and recovery replay", async () => {
  await launch(); stopError = true; const args = { key: "lane-one", operationId: "recover-one" };
  await expect(handleLanes(ctx, "recover", args, admin)).rejects.toThrow("stop outcome unknown"); stopError = false;
  await expect(handleLanes(ctx, "recover", args, admin)).rejects.toThrow("do not replay");
  expect(starts).toHaveLength(1); expect(stops).toHaveLength(1); expect((await get()).dispatchBlocked).toBe(true);
});
test("reopen restores saved worktree on target and starts new cycle", async () => {
  await launch({ on: "oracle", worktree: true }); await handleLanes(ctx, "close", { key: "lane-one" }, admin); const old = await get(); expect(missing.has(old.cwd!)).toBe(true);
  await handleLanes(ctx, "reopen", { key: old.key, operationId: "reopen-one" }, admin); const lane = await get();
  expect(lane.status).toBe("working"); expect(lane.closedAt).toBeUndefined(); expect(lane.cycle).toBe(2); expect(lane.cleanupFence).toBeUndefined(); expect(missing.has(old.cwd!)).toBe(false);
  expect(starts[1]?.sessionFile).toBe(old.pi!.sessionFile); expect(commands.findLast(call => call.argv.includes("add"))?.on).toBe("oracle"); expect(stops).toHaveLength(1);
});
test("moved saved branch blocks worktree restore and replacement", async () => {
  await launch({ on: "oracle", worktree: true }); await handleLanes(ctx, "close", { key: "lane-one" }, admin); branchHead = "b".repeat(40);
  await expect(handleLanes(ctx, "reopen", { key: "lane-one", operationId: "reopen-one" }, admin)).rejects.toThrow("Saved branch moved"); expect(starts).toHaveLength(1);
});
test("adoption verifies ownership/profile, holds session, dispatches no prompt", async () => {
  adopted = makeTarget({ key: "lane-one", instance: "adopted-host", cwd: "/target/repo", on: "oracle", ...profile, role: "lane" });
  const result = await handleLanes(ctx, "adopt", { ...baseArgs(), model: undefined, effort: undefined, cwd: undefined, address: adopted.address, sessionId: adopted.sessionId, transferConfirmed: true }, admin);
  expect(result.adopted).toBe(true); expect((await get()).status).toBe("paused"); expect((await get()).pi).toEqual(adopted); expect(starts).toHaveLength(0); expect(ctx.inbox.list()).toHaveLength(0);
});
test("adoption refuses session replacement and missing ownership transfer", async () => {
  adopted = makeTarget({ key: "lane-one", instance: "adopted-host", cwd: realpathSync(localCwd), ...profile, role: "lane" });
  await expect(handleLanes(ctx, "adopt", { ...baseArgs(), address: adopted.address, sessionId: "wrong", transferConfirmed: true }, admin)).rejects.toThrow("target identity mismatch");
  await expect(handleLanes(ctx, "adopt", { ...baseArgs(), operationId: "other", address: adopted.address, sessionId: adopted.sessionId }, admin)).rejects.toThrow("exclusive transfer"); expect(await ctx.registry.read("lane-one")).toBeNull();
});
const retireArgs = async () => ({ key: "lane-one", operationId: "retire-one", evidence: "Task superseded; preserve work", expectedInstance: (await get()).pi!.instance,
  expectedGeneration: (await get()).runtime!.generation, expectedTerminalId: (await get()).pi!.address });
test("retirement requires exact scope, preserves files/mail/worktrees, is idempotent", async () => {
  await launch({ on: "oracle", worktree: true }); const args = await retireArgs();
  await expect(handleLanes(ctx, "retire", { ...args, expectedInstance: "stale" }, admin)).rejects.toThrow("Exact Pi retirement");
  const result = await handleLanes(ctx, "retire", args, admin); expect(result.retired).toBe(true); expect(result.filesPreserved).toBe(true);
  expect((await get()).retirement?.runtimeStop).toBe("confirmed"); expect(await Bun.file((await get()).brief).exists()).toBe(true); expect(ctx.inbox.list()).toHaveLength(1);
  expect(commands.some(call => call.argv.includes("remove"))).toBe(false); await handleLanes(ctx, "retire", args, admin); expect(stops).toHaveLength(1);
  await expect(handleLanes(ctx, "reopen", { key: "lane-one", operationId: "no-reopen" }, admin)).rejects.toThrow("Retired lane");
});
test("uncertain retirement never resends stop; read-only stopped evidence reconciles it", async () => {
  await launch(); const args = await retireArgs(); stopError = true;
  await expect(handleLanes(ctx, "retire", args, admin)).rejects.toThrow("stop outcome unknown"); stopError = false;
  await expect(handleLanes(ctx, "retire", args, admin)).rejects.toThrow("no replay"); nativeState = "stopped";
  expect((await handleLanes(ctx, "retire", args, admin)).retired).toBe(true); expect(stops).toHaveLength(1);
});

test("failed worktree creation never grants cleanup ownership of an existing path", async () => {
  worktreeError = true;
  await expect(launch({ worktree: true })).rejects.toThrow("Target git worktree failed");
  expect((await get()).worktrees).toEqual([]); expect(starts).toHaveLength(0);
  expect(ctx.operations.get("launch-one")?.state).toBe("unknown");
});

test("a missing saved branch restores the exact commit in a detached worktree", async () => {
  await launch({ on: "oracle", worktree: true }); await handleLanes(ctx, "close", { key: "lane-one" }, admin); branchHead = undefined;
  await handleLanes(ctx, "reopen", { key: "lane-one", operationId: "reopen-one" }, admin);
  const added = commands.findLast(call => call.argv.includes("add"))!;
  expect(added.argv).toContain("--detach"); expect(added.argv.at(-1)).toBe(head); expect(added.on).toBe("oracle");
});

test("recovery preserves owner pause and refuses text before stopping anything", async () => {
  await launch(); await handleLanes(ctx, "pause", { key: "lane-one" }, admin);
  await expect(handleLanes(ctx, "recover", { key: "lane-one", operationId: "held-text", text: "Continue" }, admin)).rejects.toThrow("Held recovery");
  expect(stops).toHaveLength(0);
  await handleLanes(ctx, "recover", { key: "lane-one", operationId: "held-recover" }, admin);
  expect((await get()).status).toBe("paused"); expect((await get()).holdReason).toBe("owner-pause"); expect((await get()).dispatchBlocked).toBe(true);
  expect(controls.at(-1)?.action).toBe("hold"); expect(ctx.inbox.list()).toHaveLength(1);
});

test("new-session recovery requires operator and handoff; only the explicit handoff is sent", async () => {
  await launch(); const old = await get();
  await expect(handleLanes(ctx, "recover", { key: "lane-one", operationId: "no-handoff", newSession: true }, admin)).rejects.toThrow("explicit handoff");
  await handleLanes(ctx, "recover", { key: "lane-one", operationId: "new-native", newSession: true, handoff: "Saved changes require one final check." }, admin);
  expect(starts[1]?.sessionFile).toBeUndefined(); expect(starts[1]?.sessionId).toBeUndefined();
  expect((await get()).runtimeHistory?.[0]?.threadId).toBe(old.pi!.sessionId);
  const prompt = ctx.inbox.list().at(-1)!.text;
  expect(prompt).toContain("Saved changes require one final check."); expect(prompt).not.toContain("Inspect the assigned repository");
});

test("scope-changing recovery and missing cwd without owned resume point cannot launch", async () => {
  await launch({ on: "oracle" });
  await expect(handleLanes(ctx, "recover", { key: "lane-one", operationId: "wrong-machine", on: "elsewhere" }, admin)).rejects.toThrow("recorded target scope");
  expect(stops).toHaveLength(0); missing.add((await get()).cwd!);
  await expect(handleLanes(ctx, "recover", { key: "lane-one", operationId: "missing-cwd" }, admin)).rejects.toThrow("no owned resume point");
  expect(starts).toHaveLength(1);
});

test("confirmed stop survives a failed cwd restore; corrected recovery never stops twice", async () => {
  await launch(); const cwd = (await get()).cwd!; missing.add(cwd);
  await expect(handleLanes(ctx, "recover", { key: "lane-one", operationId: "missing-cwd" }, admin)).rejects.toThrow("no owned resume point");
  expect((await get()).runtime?.state).toBe("stopped"); missing.delete(cwd);
  await handleLanes(ctx, "recover", { key: "lane-one", operationId: "corrected-recovery" }, admin);
  expect(stops).toHaveLength(1); expect(starts).toHaveLength(2);
});

test("an absent receipt cannot produce STARTUP_OK", async () => {
  ctx.input = async () => ({ turnId: "" });
  expect((await launch()).startup).toStartWith("STARTUP_UNCONFIRMED");
  expect(ctx.operations.get("launch-one")?.state).toBe("unknown"); expect((await get()).dispatchBlocked).toBe(true);
});

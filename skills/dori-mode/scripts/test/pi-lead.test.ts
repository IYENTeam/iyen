import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Mailbox, type Mail } from "../src/mailbox.ts";
import { Registry } from "../src/registry.ts";
import type { PiContext, PiLaunch, PiTarget } from "../src/pi/types.ts";
import { withState } from "./fakes.ts";

type Host = PiTarget & { model: string; effort: string; state: string; held: boolean };
const hosts = new Map<string, Host>(), calls: { action: string; target?: PiTarget; spec?: PiLaunch }[] = [];
let failure: string | undefined, mutate: (() => Promise<void>) | undefined;
const nativeReceipts = new Map<string, string>();
// A private bundle prevents fixture exports from changing other Pi test modules.
const fixtureSymbol = Symbol.for("iyen.pi-lead.test.transport");
const bundleDir = mkdtempSync(join(tmpdir(), "pi-lead-bundle-"));
let handleLead: typeof import("../src/pi/lead.ts").handleLead;
let restoreLead: typeof import("../src/pi/lead.ts").restoreLead;
const transport = {
  async exitedPi(target: PiTarget) {
    calls.push({ action: "exited", target });
    if (failure === "exited") throw new Error("observation unavailable");
    const host = hosts.get(target.address);
    if (host && host.instance !== target.instance) throw new Error("Host identity lost");
    return !host || host.state === "exited";
  },
  async findPi(_cfg: unknown, spec: PiLaunch) {
    calls.push({ action: "find", spec });
    const matches = [...hosts.values()].filter(host => host.instance === spec.instance);
    if (matches.length > 1) throw new Error("ambiguous launch");
    if (!matches.length) return;
    const host = matches[0]!;
    if (host.machine !== spec.on || host.cwd !== spec.cwd || host.key !== spec.key || host.model !== spec.model || host.effort !== spec.effort ||
      spec.sessionId && host.sessionId !== spec.sessionId || spec.sessionFile && host.sessionFile !== spec.sessionFile) throw new Error("Launch identity mismatch");
    return targetOf(host);
  },
  async inspectPiTerminal(_cfg: unknown, address: string) {
    calls.push({ action: "adopt" });
    const host = hosts.get(address); if (!host) throw new Error("No exact host");
    return targetOf(host);
  },
  async callPi(target: PiTarget, action: string, args: any) {
    calls.push({ action, target });
    if (mutate) { const fn = mutate; mutate = undefined; await fn(); }
    if (failure === action) throw new Error(`injected ${action}`);
    const host = hosts.get(target.address);
    if (!host || host.instance !== target.instance) throw new Error("Host identity lost");
    if (action === "operation") return { turnId: nativeReceipts.get(args.operationId) };
    if (action === "hold") host.held = true;
    if (action === "release") host.held = false;
    return { ...host, threadId: host.sessionId, goal: null };
  },
  async startPi(_cfg: unknown, spec: PiLaunch) {
    calls.push({ action: "start", spec });
    if (failure === "start") throw new Error("injected start");
    const host = addHost(`${spec.on ? `${spec.on}/` : ""}t${hosts.size + 1}`, spec.sessionId, spec.instance);
    Object.assign(host, { cwd: spec.cwd, machine: spec.on, sessionFile: spec.sessionFile ?? host.sessionFile, model: spec.model, effort: spec.effort });
    if (failure === "start-after-create") throw new Error("lost launch acknowledgement");
    return targetOf(host);
  },
  async stopPi(target: PiTarget) {
    calls.push({ action: "stop", target });
    if (failure === "stop") throw new Error("injected stop");
    hosts.get(target.address)!.state = failure === "stop-after-exit" ? "exited" : "stopped";
    if (failure === "stop-after-exit") throw new Error("lost stop acknowledgement");
  },
};
beforeAll(async () => {
  (globalThis as any)[fixtureSymbol] = transport;
  const built = await Bun.build({ entrypoints: [resolve(import.meta.dir, "../src/pi/lead.ts")], target: "bun", plugins: [{ name: "lead-fixture-transport", setup(build) {
    build.onResolve({ filter: /^\.\/transport\.ts$/ }, () => ({ path: "transport", namespace: "lead-fixture" }));
    build.onLoad({ filter: /.*/, namespace: "lead-fixture" }, () => ({ loader: "js", contents:
      'const t=globalThis[Symbol.for("iyen.pi-lead.test.transport")]; export const exitedPi=(...a)=>t.exitedPi(...a); export const findPi=(...a)=>t.findPi(...a); export const startPi=(...a)=>t.startPi(...a); export const stopPi=(...a)=>t.stopPi(...a); export const inspectPiTerminal=(...a)=>t.inspectPiTerminal(...a); export const callPi=(...a)=>t.callPi(...a);' }));
  } }] });
  if (!built.success) throw new AggregateError(built.logs, "Could not build Pi lead fixture");
  const file = join(bundleDir, "lead.mjs"); await Bun.write(file, built.outputs[0]!);
  ({ handleLead, restoreLead } = await import(file));
});
afterAll(() => { delete (globalThis as any)[fixtureSymbol]; rmSync(bundleDir, { recursive: true, force: true }); });
const admin = { role: "admin" as const };
let state: ReturnType<typeof withState>, ctx: PiContext;
function targetOf(host: Host): PiTarget {
  const { model: _model, effort: _effort, held: _held, state: _state, ...target } = host; return target;
}
function addHost(address: string, id: string = randomUUID(), instance: string = randomUUID()): Host {
  const host: Host = { address, instance, sessionId: id, sessionFile: `/sessions/${id}.jsonl`, cwd: "/repo", key: "lead", controlDir: `/hosts/${instance}`, node: "/node", model: "pi-model", effort: "high", state: "idle", held: false };
  if (address.startsWith("oracle/")) host.machine = "oracle";
  hosts.set(address, host); return host;
}
function context(): PiContext {
  const common = defaultConfig(); common.stateDir = state.dir; common.defaultCwd = "/repo";
  common.runtime.roles.lead = { model: "pi-model", effort: "high" };
  common.ingress = [{ id: "owner-slack", owners: ["owner-1"], command: ["fixture"] }];
  return { cfg: { common, local: { binary: "/pi", node: "/node", root: "/state" }, machines: { oracle: { binary: "/pi", node: "/node", root: "/remote-state" } } },
    registry: new Registry(state.dir), inbox: new Mailbox(state.dir, "inbox"), outbox: new Mailbox(state.dir, "outbox"), operations: new Mailbox(state.dir, "operations"),
    run: async () => { throw new Error("No shell execution in lead lifecycle"); }, input: async () => { throw new Error("No mail dispatch in lifecycle"); }, flow: () => { throw new Error("No done flow in lifecycle"); } };
}
beforeEach(() => { state = withState(); hosts.clear(); nativeReceipts.clear(); calls.length = 0; failure = undefined; mutate = undefined; ctx = context(); });
afterEach(() => state.done());
const lane = async (): Promise<any> => ctx.registry.read("lead");
async function attach(address = "oracle/t1") {
  const host = addHost(address);
  const result = await handleLead(ctx, "lead-attach", { address, sessionId: host.sessionId }, admin);
  return { host, result };
}
async function handoffFixture() {
  const { host: old } = await attach(), before = await lane(), target = addHost("t2");
  for (const id of ["chosen", "retained"]) mail(id, { attachmentInstance: before.runtime.hostInstanceId,
    metadata: { piTarget: targetOf(old), piGeneration: before.runtime.generation, custom: "preserve" } });
  mail("history", { attachmentInstance: "unattached-lead" });
  return { old, target, before, args: { address: target.address, sessionId: target.sessionId, fromInstance: before.runtime.hostInstanceId, fromGeneration: before.runtime.generation, mailIds: ["chosen"], operationId: "handoff-1" } };
}
function mail(id: string, patch: Partial<Mail> = {}) {
  return ctx.inbox.put({ id, target: "lead", text: `text:${id}`, state: "queued", at: new Date().toISOString(), ...patch });
}
async function owner(patch: Partial<Mail> = {}) {
  const lead = await lane();
  const row = mail("owner-message", { state: "sent", turnId: "native-owner-turn", source: "owner-slack", sourceMessageId: "source-1", ownerUser: "owner-1", thread: "slack:owner-thread", attachmentInstance: lead.runtime.hostInstanceId, ...patch });
  nativeReceipts.set(row.id, row.turnId!); return row;
}
const restartArgs = { operationId: "restart-1", sourceMessageId: "source-1" };

test("managed Pi launch pins lead role, model, effort, cwd and remote machine; repeated pi resumes exact host", async () => {
  const result = await handleLead(ctx, "pi", { on: "oracle", cwd: "/remote/repo" }, admin);
  expect(calls.find(call => call.action === "start")?.spec).toMatchObject({ key: "lead", role: "lead", model: "pi-model", effort: "high", cwd: "/remote/repo", on: "oracle" });
  expect(result.lead.pi.machine).toBe("oracle"); expect(result.lead.piLead.borrowed).toBe(false);
  expect(result.instance).not.toBe(result.lead.pi.instance);
  expect((await handleLead(ctx, "pi", {}, admin)).instance).toBe(result.instance);
  expect(calls.filter(call => call.action === "start")).toHaveLength(1);
  await expect(handleLead(ctx, "pi", { model: "other" }, admin)).rejects.toThrow("arguments changed");
});
test("managed resume requires exact native file and validates session ID", async () => {
  const id = randomUUID();
  await expect(handleLead(ctx, "pi", { sessionId: id }, admin)).rejects.toThrow("sessionFile");
  const result = await handleLead(ctx, "pi", { sessionId: id, sessionFile: "/sessions/resume.jsonl", model: "chosen", effort: "low" }, admin);
  expect(result.resumed).toBe(true); expect(result.lead.pi.sessionId).toBe(id); expect(result.lead.model).toBe("chosen");
});
test("managed launch requires named model/effort and never falls back from unknown remote", async () => {
  ctx.cfg.common.runtime.roles.lead.model = null;
  await expect(handleLead(ctx, "pi", {}, admin)).rejects.toThrow("model");
  await expect(handleLead(ctx, "pi", { model: "named", on: "missing" }, admin)).rejects.toThrow("machine");
  expect(calls).toHaveLength(0);
});
for (const boundary of ["registry", "commit"] as const) test(`managed Pi cold retry completes durable ${boundary} boundary without relaunch`, async () => {
  let armed = true;
  const write = ctx.registry.write.bind(ctx.registry), mark = ctx.operations.mark.bind(ctx.operations);
  ctx.registry.write = async row => { if (armed && boundary === "registry") { armed = false; throw new Error("injected registry"); } return write(row); };
  ctx.operations.mark = (id, patch) => { if (armed && boundary === "commit" && patch.state === "sent") { armed = false; throw new Error("injected commit"); } return mark(id, patch); };
  await expect(handleLead(ctx, "pi", {}, admin)).rejects.toThrow("injected");
  ctx = context();
  await restoreLead(ctx);
  const result = await handleLead(ctx, "pi", {}, admin);
  expect(result.lead.dispatchBlocked).toBe(false);
  expect(result.generation).toBe(1); expect(calls.filter(call => call.action === "start")).toHaveLength(1);
  expect(ctx.operations.list().every(row => row.state === "sent")).toBe(true);
});
test("managed Pi lost launch acknowledgement cannot launch again after cold reconstruction", async () => {
  failure = "start";
  await expect(handleLead(ctx, "pi", {}, admin)).rejects.toThrow("injected start");
  ctx = context(); failure = undefined;
  await expect(handleLead(ctx, "pi", {}, admin)).rejects.toThrow("outcome unknown");
  await expect(handleLead(ctx, "pi", { model: "different" }, admin)).rejects.toThrow("arguments changed");
  expect(calls.filter(call => call.action === "start")).toHaveLength(1);
});
test("managed detach preserves and reattaches a live host; confirmed stop resumes saved remote native session", async () => {
  const first = await handleLead(ctx, "pi", { on: "oracle", cwd: "/remote/repo" }, admin);
  await handleLead(ctx, "lead-detach", { instance: first.instance, generation: first.generation }, admin);
  ctx = context();
  const reattached = await handleLead(ctx, "pi", {}, admin);
  expect(reattached.lead.pi).toEqual(first.lead.pi); expect(reattached.instance).not.toBe(first.instance);
  expect(calls.filter(call => call.action === "start")).toHaveLength(1);
  await handleLead(ctx, "lead-detach", { instance: reattached.instance, generation: reattached.generation, stop: true }, admin);
  const resumed = await handleLead(ctx, "pi", {}, admin);
  expect(resumed.lead.pi.sessionId).toBe(first.lead.pi.sessionId); expect(resumed.lead.pi.sessionFile).toBe(first.lead.pi.sessionFile);
  expect(resumed.lead.pi.machine).toBe("oracle"); expect(resumed.lead.cwd).toBe("/remote/repo");
  expect(calls.filter(call => call.action === "start")).toHaveLength(2);
});
test("attach validates native UUID and exact live hc host identity; activate is idempotent", async () => {
  const host = addHost("oracle/t1");
  await expect(handleLead(ctx, "lead-attach", { address: host.address, sessionId: "wrong" }, admin)).rejects.toThrow("UUID");
  await expect(handleLead(ctx, "lead-attach", { address: host.address, sessionId: randomUUID() }, admin)).rejects.toThrow("identity mismatch");
  expect(await lane()).toBeNull();
  const args = { terminalId: host.address, threadId: host.sessionId, cwd: host.cwd };
  const result = await handleLead(ctx, "lead-activate", args, admin);
  expect(result.lead.piLead.borrowed).toBe(true);
  expect((await handleLead(ctx, "lead-activate", args, admin)).instance).toBe(result.instance);
  const other = addHost("t2");
  await expect(handleLead(ctx, "lead-activate", { address: other.address, sessionId: other.sessionId }, admin)).rejects.toThrow("handoff");
});
test("borrowed detach never stops host, requires exact epoch, and rotates attachment on reattach", async () => {
  const { host, result } = await attach();
  const args = { instance: result.instance, generation: result.generation };
  await expect(handleLead(ctx, "lead-detach", { ...args, stop: true }, admin)).rejects.toThrow("Borrowed");
  await expect(handleLead(ctx, "lead-detach", { ...args, generation: 99 }, admin)).rejects.toThrow("mismatch");
  await handleLead(ctx, "lead-detach", args, { role: "lead", key: "lead", instance: result.instance });
  expect(calls.filter(call => call.action === "stop")).toHaveLength(0);
  mail("old", { attachmentInstance: result.instance });
  const next = await handleLead(ctx, "lead-attach", { address: host.address, sessionId: host.sessionId }, admin);
  expect(next.instance).not.toBe(result.instance); expect(next.generation).toBe(result.generation + 1);
  expect(next.lead.piLead.excludedInboxIds).toContain("old");
  await expect(handleLead(ctx, "lead-detach", { instance: next.instance, generation: next.generation }, { role: "lead", key: "lead", instance: result.instance })).rejects.toThrow("capability");
});
test("cold restore inspects exact saved remote host and holds on host identity loss without launching", async () => {
  const { host } = await attach(); ctx = context();
  expect((await restoreLead(ctx))?.pi?.address).toBe("oracle/t1");
  host.instance = randomUUID();
  expect((await restoreLead(ctx))?.dispatchBlocked).toBe(true);
  expect((await lane()).dispatchBlocked).toBe(true);
  expect(calls.filter(call => call.action === "start")).toHaveLength(0);
});
test("handoff preview is read only; only selected never-attempted mail receives replacement ownership", async () => {
  const { before, args } = await handoffFixture(), rows = structuredClone(ctx.inbox.list());
  const preview = await handleLead(ctx, "lead-handoff-preview", args, admin);
  expect(preview).toMatchObject({ dispatches: false, eligibleMailIds: ["chosen", "retained", "history"], historicalMailIds: ["history"] });
  expect(ctx.inbox.list()).toEqual(rows); expect(await lane()).toEqual(before);
  const result = await handleLead(ctx, "lead-handoff", args, admin);
  expect(result.generation).toBe(before.runtime.generation + 1);
  expect(ctx.inbox.get("chosen")?.attachmentInstance).toBe(result.instance);
  expect(ctx.inbox.get("chosen")?.metadata).toEqual({ piTarget: result.lead.pi, piGeneration: result.generation, custom: "preserve" });
  expect(ctx.inbox.get("retained")?.attachmentInstance).toBe(before.runtime.hostInstanceId);
  expect(result.lead.piLead.excludedInboxIds).toEqual(["retained", "history"]);
  expect(calls.filter(call => ["input", "stop", "hold"].includes(call.action))).toHaveLength(0);
  ctx = context(); expect(await handleLead(ctx, "lead-handoff", args, admin)).toEqual(result);
  await expect(handleLead(ctx, "lead-handoff", { ...args, mailIds: [] }, admin)).rejects.toThrow("different arguments");
});
for (const patch of [{ state: "unknown" }, { state: "sending" }, { state: "sent" }, { turnId: "receipt" }, { attachmentInstance: "foreign" }, { source: "reconciled:operator" }] as Partial<Mail>[]) {
  test(`handoff rejects attempted, receipted and foreign mail ${JSON.stringify(patch)}`, async () => {
    const { args, before } = await handoffFixture(); mail("bad", patch);
    await expect(handleLead(ctx, "lead-handoff", { ...args, mailIds: ["bad"] }, admin)).rejects.toThrow("selection");
    expect(await lane()).toEqual(before);
  });
}
for (const boundary of ["hold", "mail", "install", "release", "commit"] as const) {
  test(`handoff cold replay recovers after durable ${boundary} boundary without extra generation`, async () => {
    const { args, before } = await handoffFixture(); let armed = true;
    const update = ctx.registry.update.bind(ctx.registry), mark = ctx.inbox.mark.bind(ctx.inbox), save = ctx.operations.mark.bind(ctx.operations);
    ctx.registry.update = async (key, fn) => {
      const result = await update(key, fn);
      const installed = result.runtime?.hostInstanceId !== before.runtime.hostInstanceId;
      if (armed && (boundary === "hold" && result.dispatchBlocked && !installed || boundary === "install" && installed && result.dispatchBlocked || boundary === "release" && installed && !result.dispatchBlocked)) { armed = false; throw new Error("injected boundary"); }
      return result;
    };
    ctx.inbox.mark = (id, patch) => { const row = mark(id, patch); if (armed && boundary === "mail") { armed = false; throw new Error("injected boundary"); } return row; };
    ctx.operations.mark = (id, patch) => { if (armed && boundary === "commit" && patch.state === "sent") { armed = false; throw new Error("injected boundary"); } return save(id, patch); };
    await expect(handleLead(ctx, "lead-handoff", args, admin)).rejects.toThrow("injected boundary");
    ctx = context(); mail("during", { attachmentInstance: before.runtime.hostInstanceId });
    const result = await handleLead(ctx, "lead-handoff", args, admin);
    expect(result.generation).toBe(before.runtime.generation + 1);
    expect(ctx.inbox.get("chosen")?.attachmentInstance).toBe(result.instance);
    expect(ctx.inbox.get("chosen")?.metadata).toEqual({ piTarget: result.lead.pi, piGeneration: result.generation, custom: "preserve" });
    expect(ctx.inbox.get("during")?.attachmentInstance).toBe(before.runtime.hostInstanceId);
    expect(await handleLead(ctx, "lead-handoff", args, admin)).toEqual(result);
  });
}
test("handoff rejects missing mail selection or stale epoch and preserves owner pause", async () => {
  const { args } = await handoffFixture();
  await expect(handleLead(ctx, "lead-handoff", { ...args, mailIds: undefined }, admin)).rejects.toThrow("mailIds");
  await expect(handleLead(ctx, "lead-handoff", { ...args, fromGeneration: 99 }, admin)).rejects.toThrow("mismatch");
  await ctx.registry.update("lead", row => ({ ...row, dispatchBlocked: true, holdReason: "owner-pause" }));
  const result = await handleLead(ctx, "lead-handoff", { ...args, mailIds: [] }, admin);
  expect(result.lead).toMatchObject({ dispatchBlocked: true, holdReason: "owner-pause" });
});
test("handoff checks source again after target inspection to prevent attachment races", async () => {
  const { args } = await handoffFixture();
  mutate = async () => { await ctx.registry.update("lead", row => ({ ...row, runtime: { ...row.runtime!, generation: 77 } })); };
  await expect(handleLead(ctx, "lead-handoff", args, admin)).rejects.toThrow("changed");
  expect(ctx.inbox.get("chosen")?.attachmentInstance).not.toBe((await lane()).pi?.instance);
  expect(ctx.operations.list()).toHaveLength(0);
});
test("pending handoff cold restore holds source and refuses a changed selected payload", async () => {
  const { args } = await handoffFixture(); const update = ctx.registry.update.bind(ctx.registry); let armed = true;
  ctx.registry.update = async (key, fn) => { if (armed) { armed = false; throw new Error("before hold"); } return update(key, fn); };
  await expect(handleLead(ctx, "lead-handoff", args, admin)).rejects.toThrow("before hold");
  ctx = context(); expect((await restoreLead(ctx))?.dispatchBlocked).toBe(true);
  ctx.inbox.mark("chosen", { text: "changed original payload" });
  await expect(handleLead(ctx, "lead-handoff", args, admin)).rejects.toThrow("payload changed");
  expect((await lane()).dispatchBlocked).toBe(true);
});
test("restart uses exact authenticated owner and native receipt, preserves machine/session, and replays without another stop", async () => {
  const { host, result: old } = await attach(); await owner();
  const caller = { role: "lead" as const, key: "lead", instance: old.instance };
  const result = await handleLead(ctx, "lead-restart", restartArgs, caller);
  expect(result).toMatchObject({ restarted: true, generation: old.generation + 1, sessionId: host.sessionId });
  expect(result.lead.pi.machine).toBe("oracle"); expect(result.lead.pi.sessionFile).toBe(host.sessionFile);
  expect(result.lead.pi.instance).not.toBe(host.instance); expect(result.instance).not.toBe(old.instance);
  ctx = context();
  expect(await handleLead(ctx, "lead-restart", restartArgs, admin)).toEqual(result);
  expect(await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, { ...caller, instance: result.instance })).toEqual(result);
  await expect(handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, caller)).rejects.toThrow("capability");
  expect(calls.filter(call => call.action === "stop")).toHaveLength(1);
  expect(calls.filter(call => call.action === "input")).toHaveLength(0);
  await expect(handleLead(ctx, "lead-restart", { operationId: "restart-1", sourceMessageId: "changed" }, admin)).rejects.toThrow("different arguments");
});
for (const patch of [{ ownerUser: "outsider" }, { state: "queued" }, { turnId: undefined }, { attachmentInstance: "foreign" }, { source: "other-service" }, { thread: "none" }, { at: "2000-01-01" }] as Partial<Mail>[]) {
  test(`restart refuses forged or stale owner authorization ${JSON.stringify(patch)}`, async () => {
    await attach(); await owner(patch);
    await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("owner");
    expect(calls.filter(call => call.action === "stop")).toHaveLength(0);
  });
}
test("restart requires unique owner source, exact native proof and no uncertain mail", async () => {
  const { result } = await attach(); const source = await owner();
  nativeReceipts.set(source.id, "other-turn");
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("native owner receipt");
  nativeReceipts.set(source.id, source.turnId!);
  mail("unknown", { state: "unknown", attachmentInstance: result.instance });
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("owner");
  ctx.inbox.mark("unknown", { state: "sent" }); mail("duplicate", { sourceMessageId: "source-1" });
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("one original");
});
test("restart waits for idle, fences other operations, then cold status advances only its recorded operation", async () => {
  const { host, result } = await attach(); await owner(); host.state = "running";
  expect(await handleLead(ctx, "lead-restart", restartArgs, admin)).toMatchObject({ phase: "waiting-idle" });
  expect(calls.filter(call => call.action === "stop")).toHaveLength(0);
  await expect(handleLead(ctx, "lead-detach", { instance: result.instance, generation: result.generation }, admin)).rejects.toThrow("incomplete");
  ctx = context(); host.state = "idle";
  expect(await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin)).toMatchObject({ restarted: true });
});
test("uncertain stop acknowledgement never starts replacement; uncertain start never blindly launches twice", async () => {
  await attach(); await owner(); failure = "stop";
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("injected stop");
  ctx = context(); failure = undefined;
  expect(await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin)).toMatchObject({ phase: "stop-pending", uncertain: true });
  expect(calls.filter(call => call.action === "start")).toHaveLength(0);
  expect((await lane()).dispatchBlocked).toBe(true);
});
test("lost launch acknowledgement remains held across cold restart and does not duplicate native session", async () => {
  await attach(); await owner(); failure = "start";
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("injected start");
  ctx = context(); failure = undefined;
  expect(await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin)).toMatchObject({ phase: "start-pending", uncertain: true, problem: "launch-outcome-unknown" });
  expect(calls.filter(call => call.action === "start")).toHaveLength(1);
  expect((await lane()).dispatchBlocked).toBe(true);
});
test("restart status validates operation ownership and unchanged original sender authorization", async () => {
  const { host } = await attach(); await owner(); host.state = "running";
  await handleLead(ctx, "lead-restart", restartArgs, admin);
  await expect(handleLead(ctx, "lead-restart-status", { operationId: "restart-1", sourceMessageId: "source-1" }, admin)).rejects.toThrow("Exact");
  await expect(handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, { role: "lane", key: "lane-a", instance: "wrong" })).rejects.toThrow("capability");
  ctx.inbox.mark("owner-message", { ownerUser: "forged" });
  await expect(handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin)).rejects.toThrow("authorization changed");
});

test("managed start-pending discovers a created host after a lost acknowledgement without relaunch", async () => {
  failure = "start-after-create";
  await expect(handleLead(ctx, "pi", { on: "oracle" }, admin)).rejects.toThrow("lost launch");
  ctx = context(); failure = undefined;
  const result = await handleLead(ctx, "pi", { on: "oracle" }, admin);
  expect(result.lead.pi.machine).toBe("oracle"); expect(result.lead.dispatchBlocked).toBe(false);
  expect(calls.filter(call => call.action === "start")).toHaveLength(1);
  expect(ctx.operations.list().every(row => row.state === "sent")).toBe(true);
});
test("restart stop-pending needs HC exit proof even when host reports stopped", async () => {
  const { host } = await attach(); await owner(); failure = "stop";
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("injected stop");
  failure = undefined; host.state = "stopped"; ctx = context();
  expect(await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin)).toMatchObject({ phase: "stop-pending", problem: "exit-unconfirmed" });
  expect(calls.filter(call => call.action === "start")).toHaveLength(0);
  host.state = "exited";
  expect(await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin)).toMatchObject({ restarted: true });
  expect(calls.filter(call => call.action === "start")).toHaveLength(1);
});
test("restart lost stop acknowledgement advances from positive exit evidence after cold restore", async () => {
  await attach(); await owner(); failure = "stop-after-exit";
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("lost stop");
  ctx = context(); failure = undefined; await restoreLead(ctx);
  expect(await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin)).toMatchObject({ restarted: true });
  expect(calls.filter(call => call.action === "stop")).toHaveLength(1);
});
test("restart unavailable HC observation keeps the recorded operation held", async () => {
  await attach(); await owner(); failure = "stop";
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("injected stop");
  ctx = context(); failure = "exited";
  expect(await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin)).toMatchObject({ phase: "stop-pending", problem: "observation-unavailable" });
  expect((await lane()).dispatchBlocked).toBe(true);
  expect(calls.filter(call => call.action === "start")).toHaveLength(0);
});
test("restart start-pending recovers only its exact recorded launch after a lost acknowledgement", async () => {
  const { host } = await attach(); await owner(); failure = "start-after-create";
  await expect(handleLead(ctx, "lead-restart", restartArgs, admin)).rejects.toThrow("lost launch");
  ctx = context(); failure = undefined; await restoreLead(ctx);
  const result = await handleLead(ctx, "lead-restart-status", { operationId: "restart-1" }, admin);
  expect(result).toMatchObject({ restarted: true, sessionId: host.sessionId, generation: 2 });
  expect(result.lead.pi.sessionFile).toBe(host.sessionFile);
  expect(calls.filter(call => call.action === "start")).toHaveLength(1);
});
test("managed detached stop can recover after positive exit even if its acknowledgement was lost", async () => {
  const first = await handleLead(ctx, "pi", { on: "oracle" }, admin); failure = "stop-after-exit";
  const args = { instance: first.instance, generation: first.generation, stop: true };
  await expect(handleLead(ctx, "lead-detach", args, admin)).rejects.toThrow("lost stop");
  failure = undefined; ctx = context();
  const resumed = await handleLead(ctx, "pi", {}, admin);
  expect(resumed.lead.pi.sessionId).toBe(first.lead.pi.sessionId);
  expect(resumed.lead.pi.machine).toBe("oracle");
  expect(calls.filter(call => call.action === "start")).toHaveLength(2);
});
test("cold handoff repairs attachment-only metadata from an interrupted older write", async () => {
  const { args, before } = await handoffFixture();
  const originalUpdate = ctx.registry.update.bind(ctx.registry); let armed = true;
  ctx.registry.update = async (key, fn) => {
    const result = await originalUpdate(key, fn);
    if (armed) { armed = false; throw new Error("crash after hold"); }
    return result;
  };
  await expect(handleLead(ctx, "lead-handoff", args, admin)).rejects.toThrow("crash");
  const op = ctx.operations.get("pi-lead:handoff-1")!.metadata as any;
  ctx.inbox.mark("chosen", { attachmentInstance: op.nextInstance });
  ctx = context(); await restoreLead(ctx);
  const result = await handleLead(ctx, "lead-handoff", args, admin);
  expect(ctx.inbox.get("chosen")?.metadata).toEqual({ piTarget: result.lead.pi, piGeneration: before.runtime.generation + 1, custom: "preserve" });
  expect(ctx.inbox.get("retained")?.metadata).toEqual({ piTarget: before.pi, piGeneration: before.runtime.generation, custom: "preserve" });
});
test("handoff rejects changed selected metadata on cold replay", async () => {
  const { args } = await handoffFixture();
  // Prepare first, then fail at the second (replacement) inspect.
  const save = ctx.operations.put.bind(ctx.operations);
  ctx.operations.put = row => { const result = save(row); failure = "inspect"; return result; };
  await expect(handleLead(ctx, "lead-handoff", args, admin)).rejects.toThrow("injected inspect");
  ctx.inbox.mark("chosen", { metadata: { custom: "changed" } });
  ctx = context(); failure = undefined;
  await expect(handleLead(ctx, "lead-handoff", args, admin)).rejects.toThrow("payload changed");
  expect((await lane()).dispatchBlocked).toBe(true);
});

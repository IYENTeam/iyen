import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Standalone target artifact is intentionally JavaScript and has no package dependencies.
// @ts-ignore
import { installNativePi } from "../src/pi/native-extension.mjs";
import { prepareNativePi } from "../src/pi/native.ts";
import type { PiConfig } from "../src/pi/types.ts";

let dir: string, hooks: Map<string, Function>, ctx: any, api: any, runtime: any, entries: any[], header: any, spec: any;
const writeSession = () => writeFileSync(ctx.sessionManager.getSessionFile(), [header, ...entries].map(value => JSON.stringify(value)).join("\n") + "\n", { mode: 0o600 });
const emit = (name: string, event: any) => hooks.get(name)?.(event, ctx);
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-native-"))); chmodSync(dir, 0o700); hooks = new Map(); entries = [];
  const sessionFile = join(dir, "session.jsonl");
  header = { type: "session", id: "official-session-id", cwd: dir };
  ctx = { mode: "tui", hasUI: true, cwd: dir, model: { provider: "fixture", id: "model" }, isIdle: () => true, hasPendingMessages: () => false,
    abort: () => {}, shutdown: () => emit("session_shutdown", {}),
    sessionManager: { getSessionId: () => header.id, getSessionFile: () => sessionFile, getEntries: () => entries } };
  api = { on: (name: string, handler: Function) => hooks.set(name, handler), registerTool: (tool: any) => { api.tool = tool; }, getThinkingLevel: () => "low",
    sendUserMessage: (text: string) => {
      const input = emit("input", { source: "extension", text });
      if (input?.action === "handled") return;
      const message = { role: "user", content: input?.action === "transform" ? input.text : text };
      emit("message_end", { message });
      entries.push({ type: "message", id: `entry-${entries.length + 1}`, message }); writeSession();
    } };
  spec = { instance: "native-instance", key: "lead", cwd: dir, controlDir: join(dir, "control"), model: "fixture/model", effort: "low" };
  runtime = installNativePi(api, spec); emit("session_start", {});
});
afterEach(() => { runtime?.close(); rmSync(dir, { recursive: true, force: true }); });

describe("official native Pi extension contract", () => {
  test("uses the exact official session identity and declares limitations", async () => {
    const value = await runtime.dispatch("inspect");
    expect(value).toMatchObject({ sessionId: header.id, threadId: header.id, sessionFile: join(dir, "session.jsonl"), native: true,
      capabilities: { inspect: true, input: true, approvalReply: false, clearQueue: false }, inputReady: true, model: "fixture/model", effort: "low" });
    const manifest = JSON.parse(readFileSync(join(spec.controlDir, "host.json"), "utf8"));
    expect(manifest.pid).toBe(process.pid); expect(manifest.sessionId).toBe(header.id);
    expect(emit("session_before_switch", {})).toEqual({ cancel: true });
    expect(emit("session_before_fork", {})).toEqual({ cancel: true });
  });
  test("returns durable exact entry receipts, strips correlation envelope, and never resubmits", async () => {
    const text = "literal /command\n$(touch NEVER)";
    const receipt = await runtime.dispatch("input", { operationId: "op-1", text });
    expect(receipt).toEqual({ turnId: "pi-entry:official-session-id:entry-1" });
    expect(entries[0].message.content).toBe(text);
    expect(await runtime.dispatch("input", { operationId: "op-1", text })).toEqual(receipt); expect(entries).toHaveLength(1);
    expect(await runtime.dispatch("operation", { operationId: "op-1", text })).toEqual(receipt);
    await expect(runtime.dispatch("input", { operationId: "op-1", text: "changed" })).rejects.toThrow("different text");
  });
  test("matching foreign text alone cannot become a receipt", async () => {
    // Suppress our official input event; an unrelated local user message has exactly the same text.
    api.sendUserMessage = (text: string) => {
      const message = { role: "user", content: text.split("\n").slice(1).join("\n") };
      emit("message_end", { message }); entries.push({ type: "message", id: "foreign-entry", message }); writeSession();
    };
    const pending = runtime.dispatch("input", { operationId: "unknown", text: "same text" });
    await Bun.sleep(30);
    expect(await runtime.dispatch("operation", { operationId: "unknown" })).toEqual({});
    runtime.close(); await expect(pending).rejects.toThrow("outcome unknown");
  });
  test("does not acknowledge an in-memory receipt before durable persistence", async () => {
    api.sendUserMessage = (text: string) => {
      const result = emit("input", { source: "extension", text }), message = { role: "user", content: result.text };
      emit("message_end", { message }); entries.push({ type: "message", id: "memory-only", message });
    };
    const pending = runtime.dispatch("input", { operationId: "memory", text: "hello" });
    await Bun.sleep(30); expect(await runtime.dispatch("operation", { operationId: "memory" })).toEqual({});
    runtime.close(); await expect(pending).rejects.toThrow("outcome unknown");
  });
  test("steers into a busy native turn with a durable unique entry marker", async () => {
    ctx.isIdle = () => false;
    const send = api.sendUserMessage; let calls = 0;
    api.sendUserMessage = (text: string, options: any) => {
      calls++; expect(options).toEqual({ expandPromptTemplates: false, deliverAs: "steer" }); send(text);
    };
    expect((await runtime.dispatch("inspect")).steerReady).toBe(true);
    const receipt = await runtime.dispatch("input", { operationId: "batch", text: "report batch", steer: true });
    expect(receipt.turnId).toBe("pi-entry:official-session-id:entry-1");
    expect(entries[0].message.content).toMatch(/^\[iyen-native:[a-f0-9-]+\]\nreport batch$/);
    expect(await runtime.dispatch("input", { operationId: "batch", text: "report batch", steer: true })).toEqual(receipt);
    expect(calls).toBe(1);
  });
  test("a queued steer cannot claim ordinary matching text or an unflushed entry", async () => {
    ctx.isIdle = () => false;
    let wire = "";
    api.sendUserMessage = (text: string) => { wire = text; expect(emit("input", { source: "extension", text }).action).toBe("continue"); };
    const pending = runtime.dispatch("input", { operationId: "queued-batch", text: "same report text", steer: true });
    while (!wire) await Bun.sleep(1);
    expect(emit("input", { source: "interactive", text: "ordinary owner input" })).toEqual({ action: "continue" });
    const foreign = { role: "user", content: "same report text" };
    emit("message_end", { message: foreign }); entries.push({ type: "message", id: "foreign", message: foreign }); writeSession();
    expect(await runtime.dispatch("operation", { operationId: "queued-batch", text: "same report text" })).toEqual({});
    const message = { role: "user", content: wire };
    emit("message_end", { message }); entries.push({ type: "message", id: "exact-batch", message });
    await expect(runtime.dispatch("operation", { operationId: "queued-batch" })).rejects.toThrow("receipt missing");
    writeSession();
    expect(await pending).toEqual({ turnId: "pi-entry:official-session-id:exact-batch" });
  });
  test("concurrent owner/report input defers before effect while control replies remain live", async () => {
    const original = api.sendUserMessage; let wire = "", calls = 0;
    api.sendUserMessage = (text: string) => { calls++; wire = text; };
    const first = runtime.dispatch("input", {operationId:"report",text:"report",steer:true});
    while (!wire) await Bun.sleep(1);
    const second = runtime.dispatch("input", {operationId:"owner",text:"owner",steer:true});
    expect(await Promise.race([second, Bun.sleep(150).then(() => "blocked")])).toEqual({deferred:true,dispatched:false,operationId:"owner",reason:"busy"});
    expect(await runtime.dispatch("operation",{operationId:"owner"})).toEqual({});
    const saved = JSON.parse(readFileSync(join(spec.controlDir,"native-state.json"),"utf8"));
    expect(Object.keys(saved.operations)).toEqual(["report"]); expect(calls).toBe(1);
    const control = runtime.dispatch("control",{id:"while-input",action:"status",args:{}});
    expect(await runtime.dispatch("claim-control",{id:"while-input"})).toEqual({claimed:true});
    await runtime.dispatch("finish-control",{id:"while-input",result:{ok:true}});
    expect(await control).toEqual({ok:true});
    original(wire); expect((await first).turnId).toBeString();
    api.sendUserMessage = original;
    expect((await runtime.dispatch("input",{operationId:"owner",text:"owner",steer:true})).turnId).toBeString();
    expect(entries).toHaveLength(2);
  });
  test("a timed out steer reconciles after reload without message-object identity or resubmission", async () => {
    ctx.isIdle = () => false;
    let wire = "", calls = 0;
    api.sendUserMessage = (text: string) => { calls++; wire = text; emit("input", { source: "extension", text }); };
    const pending = runtime.dispatch("input", { operationId: "reload-batch", text: "report", steer: true });
    while (!wire) await Bun.sleep(1);
    const now = Date.now;
    try { Date.now = () => now() + 31_000; await expect(pending).rejects.toThrow("outcome unknown"); }
    finally { Date.now = now; }
    await expect(runtime.dispatch("input", { operationId: "reload-batch", text: "report", steer: true })).rejects.toThrow("never replay");
    // The exact queued message is persisted later by Pi, after our RPC expired.
    entries.push({ type: "message", id: "late-native-entry", message: { role: "user", content: wire } }); writeSession();
    await emit("session_shutdown", { reason: "reload" });
    entries = JSON.parse(JSON.stringify(entries));
    runtime = installNativePi(api, spec); emit("session_start", { reason: "reload" });
    expect(await runtime.dispatch("operation", { operationId: "reload-batch", text: "report" })).toEqual({ turnId: "pi-entry:official-session-id:late-native-entry" });
    expect(calls).toBe(1);
  });
  test("busy steering stays fenced by pending messages and local approvals", async () => {
    ctx.isIdle = () => false; ctx.hasPendingMessages = () => true;
    expect((await runtime.dispatch("inspect")).steerReady).toBe(false);
    expect(await runtime.dispatch("input", { operationId: "pending", text: "report", steer: true })).toMatchObject({deferred:true,dispatched:false,operationId:"pending"});
    ctx.hasPendingMessages = () => false; emit("ui_prompt_start", { kind: "confirm", title: "Proceed?" });
    expect(await runtime.dispatch("input", { operationId: "approval", text: "report", steer: true })).toMatchObject({deferred:true,dispatched:false,operationId:"approval"});
    expect(entries).toHaveLength(0);
  });
  test("hold aborts and fences input; queued work fails closed", async () => {
    let aborted = 0; ctx.abort = () => { aborted++; };
    expect((await runtime.dispatch("hold")).held).toBe(true); expect(aborted).toBe(1);
    expect(await runtime.dispatch("input", { operationId: "held", text: "no" })).toMatchObject({deferred:true,dispatched:false,operationId:"held"});
    expect((await runtime.dispatch("release")).inputReady).toBe(true);
    ctx.hasPendingMessages = () => true;
    await expect(runtime.dispatch("hold")).rejects.toThrow("queue unconfirmed");
    expect((await runtime.dispatch("inspect")).held).toBe(true);
    await expect(runtime.dispatch("release")).rejects.toThrow("cannot release");
  });
  test("observes native prompts and refuses fabricated remote replies", async () => {
    emit("ui_prompt_start", { kind: "select", title: "Choose" });
    const prompts = await runtime.dispatch("approvals"); expect(prompts).toHaveLength(1);
    expect(prompts[0].request).toMatchObject({ method: "select", replySupported: false });
    expect((await runtime.dispatch("inspect")).inputReady).toBe(false);
    await expect(runtime.dispatch("approval", { id: prompts[0].id, response: "one" })).rejects.toThrow("unsupported");
    emit("ui_prompt_end", { kind: "select", title: "Choose" }); expect(await runtime.dispatch("approvals")).toEqual([]);
  });
  test("scoped control round trips exact IDs, is idempotent and rejects conflicting completion", async () => {
    const pending = runtime.dispatch("control", { id: "ctl-1", action: "status", args: {} });
    const taken = await runtime.dispatch("take-control"); expect(taken[0]).toMatchObject({ id: "ctl-1", action: "status", args: {} });
    expect(await runtime.dispatch("claim-control", {id:"ctl-1"})).toEqual({claimed:true});
    expect(await runtime.dispatch("finish-control", { id: "ctl-1", result: { ok: true } })).toEqual({ acknowledged: true });
    expect(await pending).toEqual({ ok: true });
    expect(await runtime.dispatch("finish-control", { id: "ctl-1", result: { ok: true } })).toEqual({ acknowledged: true });
    await expect(runtime.dispatch("finish-control", { id: "ctl-1", result: false })).rejects.toThrow("conflict");
  });
  test("a transfer invalidates pending control requests and old service authority", async () => {
    const first = { serviceId: "first", attachment: "one", token: "first-epoch" };
    const next = { serviceId: "next", attachment: "two", token: "next-epoch" };
    await runtime.dispatch("bind-service", {binding:first});
    const pending = runtime.dispatch("control", {id:"stale", action:"status", args:{}, _serviceBinding:first});
    await runtime.dispatch("bind-service", {binding:next});
    await expect(pending).rejects.toThrow("expired");
    await expect(runtime.dispatch("hold", {_serviceBinding:first})).rejects.toThrow("expired");
    expect(await runtime.dispatch("take-control", {_serviceBinding:next})).toEqual([]);
  });
  test("boot and expiry fences reject stale host spool requests", async () => {
    const manifest = JSON.parse(readFileSync(join(spec.controlDir, "host.json"), "utf8"));
    const file = join(spec.controlDir, "requests", "aaaaaaaa-aaaa.json");
    writeFileSync(file, JSON.stringify({ instance: spec.instance, bootId: manifest.bootId, action: "hold" }));
    utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await Bun.sleep(50);
    const response = JSON.parse(readFileSync(join(spec.controlDir, "responses", "aaaaaaaa-aaaa.json"), "utf8"));
    expect(response.ok).toBe(false); expect(response.error).toContain("expiry"); expect((await runtime.dispatch("inspect")).held).toBe(false);
  });
  test("identity replacement and duplicate instance preparation fail closed", async () => {
    await expect(Promise.resolve().then(() => installNativePi(api, spec))).rejects.toThrow("already prepared");
    header.id = "replaced"; await expect(runtime.dispatch("inspect")).rejects.toThrow("identity changed");
  });
  test("a failed provider turn remains observable and leaves the next turn available", async () => {
    const receipt = await runtime.dispatch("input",{ text:"first", operationId:"first" });
    const message = { role:"assistant", stopReason:"error" };
    emit("message_end",{message});
    entries.push({id:"failed-turn", parentId:entries[0].id, type:"message",message});
    writeSession();
    expect(await runtime.dispatch("failures")).toEqual([{turnId:receipt.turnId, error:{message:"Pi provider returned an error"}}]);
    expect(await runtime.dispatch("inspect")).toMatchObject({state:"idle",inputReady:true});
    expect((await runtime.dispatch("input",{text:"second",operationId:"second"})).turnId).toBeString();
  });
  test("same-process reload preserves exact native receipts, hold and service binding", async () => {
    const binding = {serviceId:"s", attachment:"attached", token:"epoch"};
    const args = {operationId:"persisted",text:"input",_serviceBinding:binding};
    await runtime.dispatch("bind-service",{binding});
    const receipt = await runtime.dispatch("input",args);
    await runtime.dispatch("hold",{_serviceBinding:binding});
    const old = JSON.parse(readFileSync(join(spec.controlDir,"host.json"),"utf8"));
    emit("session_shutdown",{reason:"reload"});
    runtime = installNativePi(api,spec);
    emit("session_start",{reason:"reload"});
    expect(await runtime.dispatch("inspect")).toMatchObject({sessionId:old.sessionId, held:true, serviceBinding:binding});
    expect(await runtime.dispatch("operation",args)).toEqual(receipt);
    expect(JSON.parse(readFileSync(join(spec.controlDir,"host.json"),"utf8")).bootId).not.toBe(old.bootId);
    expect(existsSync(join(spec.controlDir,"native-reload.json"))).toBe(false);
    await expect(runtime.dispatch("release",{_serviceBinding:{...binding,token:"other"}})).rejects.toThrow("expired");
  });
  test("a reload ticket cannot transfer a session to another identity or a new startup", () => {
    emit("session_shutdown",{reason:"reload"});
    runtime = installNativePi(api,spec);
    expect(() => emit("session_start",{reason:"startup"})).toThrow("reload identity");
    header.id = "different";
    expect(() => emit("session_start",{reason:"reload"})).toThrow("reload identity");
  });
  test("stop uses the official shutdown API and marks manifest stopped", async () => {
    expect(await runtime.dispatch("stop")).toEqual({ stopped: true }); await Bun.sleep(80);
    expect(JSON.parse(readFileSync(join(spec.controlDir, "host.json"), "utf8"))).toMatchObject({ pid: null, stopped: true });
  });
});

test("native preparation validates explicit target/model/effort before any HC call", async () => {
  const cfg = { common: { runtime: { startupTimeoutMs: 100 } }, local: { node: "/node", binary: "/pi", root: "/private/root" }, machines: {} } as unknown as PiConfig;
  await expect(prepareNativePi(cfg, { cwd: "/cwd", model: "", effort: "low" })).rejects.toThrow("Explicit");
  await expect(prepareNativePi(cfg, { on: "missing", cwd: "/cwd", model: "x/y", effort: "low" })).rejects.toThrow("Explicit");
  await expect(prepareNativePi(cfg, { cwd: "relative", model: "x/y", effort: "low" })).rejects.toThrow("Explicit");
});

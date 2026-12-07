import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acquireFileFence } from "../binding-fence.ts";
import { supervisionTick } from "../supervision.ts";
import { turnFailure } from "../turn-failure.ts";
import { postHook } from "../mailbox.ts";
import { watchTick } from "../done-flow.ts";
import { readJson } from "../ipc.ts";
import { atomicJson, SerialQueue } from "../journal.ts";
import { statusOf, type Lane } from "../registry.ts";
import { piSocket } from "./client.ts";
import { deliverPiMail, handleCommon, inspectPiTarget, piFailures, piTarget, putPiMail } from "./common.ts";
import { createPiContext } from "./context.ts";
import { loadPiSecrets } from "./config.ts";
import { deliverPiReports, isInternalPiReport } from "./report-delivery.ts";
import { PiController } from "./controller.ts";
import { acceptPiIngress, startPiIngress } from "./ingress.ts";
import { pollPiDialogs } from "./dialogs.ts";
import { handlePiWatchdogNotification } from "./maintenance.ts";
import { handleLanes } from "./lanes.ts";
import { pollCfLanes } from "./cf-lanes.ts";
import { handleLead, restoreLead } from "./lead.ts";
import { followThreadEvents, forwardThreadNotices, handleThread, workThreads } from "./threads.ts";
import { callPi } from "./transport.ts";
import type { PiCaller, PiConfig, PiContext } from "./types.ts";

// Expand scoped command arguments with the same parser as the operator CLI.
// File-backed arguments were captured by the caller on its own machine.
async function scopedCli(ctx: PiContext, payload: any, caller: PiCaller, send: (action: string,args: any) => Promise<any>) {
  const { runPiCli } = await import("./cli.ts");
  if (!Array.isArray(payload.argv) || !payload.argv.length || !payload.argv.every((v: unknown) => typeof v === "string")) throw new Error("Expected scoped command arguments");
  let result: unknown;
  const code = await runPiCli(payload.argv, {
    loadConfig: async () => ctx.cfg,
    call: async (_cfg,action,args) => send(action,args ?? {}),
    readText: async path => {
      if (!payload.files || !Object.hasOwn(payload.files,path) || typeof payload.files[path] !== "string") throw new Error("Missing file from Pi host");
      return payload.files[path];
    },
    output: v => { result = v; },
  }, { IYEN_PI_LANE_KEY: caller.key });
  return { code, result };
}

const laneActions = new Set(["launch","adopt","pause","resume","close","claim-done","object-done","retire","recover","reopen"]);
const laneControls = new Set(["report","status","claim-done","checkpoint-record","checkpoint-list","lesson-add","lesson-list","thread"]);
const leadControls = new Set([
  ...laneActions,"input","input-status","status","health","can-launch","report","reply","approval-list","approval-respond",
  "mail-list","mail-resolve","work-start","work-stop","work-similar","worklog-record","worklog-update","worklog-list",
  "worklog-show","worklog-render","checkpoint-record","checkpoint-list","lesson-add","lesson-list","lead-detach",
  "lead-restart","lead-restart-status","sync","watch","dead-panes","guard","thread","thread-list","thread-answer","thread-audit",
]);

export class PiService {
  private readonly queue = new SerialQueue();
  private nextWatch = 0;
  private nextObservation = 0;
  private nextThreads = 0;
  private threadsDirty = true;
  private nextCfPoll = 0;
  private readonly controller: PiController;
  constructor(readonly ctx: PiContext) { this.controller = new PiController(ctx); }

  handle(action: string, args: Record<string, any>, caller: PiCaller = { role: "admin" }) {
    const dispatch = () => this.controller.run(action, () => this.dispatch(action, args, caller));
    // Native receipts may depend on scoped controls from the executing turn.
    // Input has its own per-operation gate and must not occupy the state queue.
    return ["input", "input-status"].includes(action) ? dispatch() : this.queue.run("state", dispatch);
  }

  ingress(source: string, event: unknown) {
    // The ingress journal gates duplicate events. Serialize explicit controls
    // through handle(), while owner input waits outside the shared state gate.
    return this.controller.run("ingress", () => acceptPiIngress(this.ctx,source,event,(action,args) => this.handle(action,args)));
  }

  private async dispatch(action: string, args: Record<string, any>, caller: PiCaller): Promise<any> {
    if (typeof action !== "string" || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid Iyen request");
    if (caller.role !== "admin") {
      const lane = caller.key && await this.ctx.registry.read(caller.key);
      if (!lane || !lane.pi || !lane.runtime || lane.runtime.hostInstanceId !== caller.instance || lane.runtime.state === "stopped" || statusOf(lane) === "closed" || lane.piLead?.detachedAt) throw new Error("Pi session capability expired");
      if (action === "cli") return scopedCli(this.ctx, args, caller, (name, data) => this.controller.run(name, () => this.dispatch(name, data, caller)));
      if (caller.role === "lane") {
        if (!laneControls.has(action) || (args.key ?? caller.key) !== caller.key || lane.role === "lead") throw new Error("Command is outside this lane");
        args = { ...args, key: caller.key };
      } else if (lane.key !== "lead" || !leadControls.has(action)) throw new Error("Command requires an operator");
    }
    if (action === "launch" && caller.role === "lead" && typeof args.briefText !== "string") throw new Error("Scoped Pi launch requires briefText from the requesting machine");
    if (action === "watchdog-notify") return handlePiWatchdogNotification(this.ctx,args,caller);
    if (action === "pi" || action.startsWith("lead-")) return handleLead(this.ctx, action, args, caller);
    if (action.startsWith("thread")) return handleThread(this.ctx, action, args, caller);
    if (laneActions.has(action)) return handleLanes(this.ctx, action, args, caller);
    return handleCommon(this.ctx, action, args, caller);
  }

  private async pollControls(lane: Lane) {
    const target = lane.pi;
    if (!target || !lane.runtime || lane.runtime.state === "stopped" || lane.piLead?.detachedAt) return;
    const caller: PiCaller = { role: lane.role === "lead" ? "lead" : "lane", key: lane.key, instance: lane.runtime.hostInstanceId };
    const requests = await callPi(target, "take-control");
    if (!Array.isArray(requests)) throw new Error("Invalid Pi control queue");
    for (const request of requests) {
      if (!request || typeof request.id !== "string" || !request.id || request.id.length > 512) throw new Error("Invalid Pi request ID");
      if (!request.binding || request.binding.serviceId !== this.controller.serviceId) throw new Error("Pi control service attachment expired");
      await callPi(target, "claim-control", { id:request.id, _serviceBinding:request.binding });
      const id = createHash("sha256").update(JSON.stringify([target.instance, caller.instance, request.binding, request.id])).digest("hex");
      const path = join(this.ctx.cfg.common.stateDir,"pi-controls",id + ".json");
      const signature = createHash("sha256").update(JSON.stringify([request.action,request.args])).digest("hex");
      // A crash after a side effect leaves an unknown result. Never dispatch
      // the same request twice when an ACK could have been lost.
      let response: {result?: unknown; error?: string};
      if (existsSync(path)) {
        const saved = readJson<{signature:string;response?:typeof response}>(path);
        response = saved.signature === signature ? (saved.response ?? {error:"Control outcome unknown; reconcile before retry"}) : {error:"Control ID reused with different arguments"};
      } else {
        atomicJson(path, {signature});
        try { response = { result: await this.controller.withControl(request.id, () => this.controller.run(request.action, () => this.dispatch(request.action, request.args, caller))) }; }
        catch (error) { response = { error: error instanceof Error ? error.message : "Pi command failed" }; }
        atomicJson(path, {signature,response});
      }
      // Detaching or replacing this caller expires its queue at the host.
      // Its result remains in the local journal for operator reconciliation.
      const current = await this.ctx.registry.read(lane.key);
      if (!current || current.piLead?.detachedAt || current.runtime?.state === "stopped" ||
          current.runtime?.hostInstanceId !== caller.instance || current.runtime?.generation !== lane.runtime.generation) return;
      await callPi(target, "finish-control", {id:request.id,_serviceBinding:request.binding,...response});
    }
  }

  /** Read-only native failures, tied to exact user-entry receipts by the host. */
  private async observeFailures(lane: Lane) {
    if (!lane.pi || !lane.runtime || lane.runtime.state === "stopped" || lane.piLead?.detachedAt) return;
    await inspectPiTarget(this.ctx, lane);
    const failures = await callPi(piTarget(lane), "failures");
    if (!Array.isArray(failures)) throw new Error("Invalid Pi failure observations");
    await inspectPiTarget(this.ctx, lane);
    const box = piFailures(this.ctx), prefix = `pi-entry:${lane.pi.sessionId}:`;
    for (const failure of failures) {
      if (typeof failure?.turnId !== "string" || !failure.turnId.startsWith(prefix) || failure.turnId.length <= prefix.length || failure.turnId.length > 2048) throw new Error("Invalid native failed-turn receipt");
      const id = `failed-turn:${lane.key}:${lane.runtime.hostInstanceId}:${lane.runtime.generation}:${failure.turnId}`;
      if (box.get(id)) continue;
      const detail = turnFailure(failure.error);
      box.put({ id, target: lane.key, turnId: failure.turnId, attachmentInstance: lane.runtime.hostInstanceId, source: lane.pi.instance,
        text: JSON.stringify({ category: detail.category, guidance: detail.guidance.replaceAll("Codex", "Pi") }),
        metadata: { piTarget: lane.pi, piGeneration: lane.runtime.generation }, state: "queued", at: new Date().toISOString() });
    }
  }

  private async notifyFailures() {
    const ctx = this.ctx, box = piFailures(ctx), failed: string[] = [];
    for (const failure of box.list()) {
      if (failure.state !== "queued") continue;
      try {
      const lane = await ctx.registry.read(failure.target);
      if (!lane || statusOf(lane) === "closed" || lane.piLead?.detachedAt || lane.runtime?.state === "stopped" || lane.runtime?.hostInstanceId !== failure.attachmentInstance || lane.runtime?.generation !== (failure.metadata as any)?.piGeneration || !isDeepStrictEqual(lane.pi, (failure.metadata as any)?.piTarget)) continue;
      const detail = JSON.parse(failure.text), text = `Pi task failed (${detail.category}). ${detail.guidance} The task was not automatically retried.`;
      if (lane.role !== "lead") {
        const lead = await ctx.registry.read("lead");
        if (!lead || statusOf(lead) === "closed" || lead.runtime?.state === "stopped" || lead.piLead?.detachedAt) continue;
        putPiMail(ctx, lead, { id: `notice:${failure.id}`, target: "lead", text: `Lane ${lane.key}: ${text}`, thread: lane.thread, state: "queued", at: failure.at });
      } else {
        const threads = [...new Set(ctx.inbox.list().filter(row => row.target === "lead" && row.state === "sent" && row.turnId === failure.turnId && row.attachmentInstance === failure.attachmentInstance &&
          (row.metadata as any)?.piGeneration === lane.runtime!.generation && isDeepStrictEqual((row.metadata as any)?.piTarget, lane.pi) && !lane.piLead?.excludedInboxIds?.includes(row.id) && row.ownerUser &&
          ctx.cfg.common.ingress.some(source => source.id === row.source && source.owners.includes(row.ownerUser!))).map(row => row.thread).filter((thread): thread is string => Boolean(thread && thread !== "none")))];
        if (!threads.length || !ctx.cfg.common.hooks.threadReply) continue;
        for (const thread of threads) await postHook(ctx.outbox, ctx.run, `notice:${failure.id}:${thread}`, ctx.cfg.common.hooks.threadReply, { key: lane.key, thread, text });
      }
      box.mark(failure.id, { state: "sent" });
      } catch { failed.push(failure.id); }
    }
    if (failed.length) throw new Error("Pi failure notifications incomplete");
  }

  /** An hc event for a managed work terminal; the next tick reconciles instead of waiting a minute. */
  threadsChanged() { this.threadsDirty = true; }

  /** The control pump also runs while a native input awaits its durable entry. */
  controls() {
    return this.queue.run("state", () => this.controller.run("controls", async () => {
      const errors: string[] = [];
      for (const lane of await this.ctx.registry.open()) {
        try { await this.pollControls(lane); } catch { errors.push(`controls:${lane.key}`); }
      }
      if (errors.length) throw new Error(`Pi monitor incomplete: ${errors.join(", ")}`);
    }));
  }

  tick() {
    return this.queue.run("monitor", () => this.controller.run("tick", async () => {
      const ctx = this.ctx, errors: string[] = [];
      const phase = async (name: string, work: () => Promise<unknown>, lock = true) => { try { await (lock ? this.queue.run("state", work) : work()); } catch { errors.push(name); } };
      try { await this.controls(); } catch (error) { errors.push(error instanceof Error ? error.message : "controls"); }
      const open = await ctx.registry.open();
      for (const lane of open) await phase(`failures:${lane.key}`, () => this.observeFailures(lane));
      if (open.length && ctx.cfg.common.ingress.length && ctx.cfg.common.hooks.threadReply) await phase("dialogs", () => pollPiDialogs(ctx));
      await phase("failure-notices", () => this.notifyFailures());
      if (Date.now() >= this.nextWatch && open.length) {
        this.nextWatch = Date.now() + 30_000;
        await phase("done", () => watchTick(ctx.flow(open[0]!), ctx.flow));
      }
      if (Date.now() >= this.nextObservation && open.length) {
        this.nextObservation = Date.now() + 60_000;
        for (const lane of open) {
          if (!lane.pi || lane.runtime?.state === "stopped" || lane.piLead?.detachedAt) continue;
          let deps: ReturnType<PiContext["flow"]>;
          try { deps = ctx.flow(lane); } catch { errors.push(`flow:${lane.key}`); continue; }
          const scoped = { ...deps, runtime: { ...deps.runtime, inspect: () => inspectPiTarget(ctx,lane) }, registry: new Proxy(ctx.registry, { get(target, property) { if (property === "open") return async () => [lane]; const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; } }) };
          await phase(`supervision:${lane.key}`, () => supervisionTick(scoped, mail => {
            const lead = open.find(row => row.key === "lead" && row.role === "lead" && row.runtime?.state !== "stopped" && !row.piLead?.detachedAt);
            if (!lead) throw new Error("Current Pi lead unavailable for observation");
            return putPiMail(ctx,lead,mail);
          }));
        }
      }
      if (this.threadsDirty || Date.now() >= this.nextThreads) {
        this.threadsDirty = false;
        this.nextThreads = Date.now() + 60_000;
        // Work-state monitoring reports through lead notices; an hc outage must not stall lane delivery.
        try {
          for (const line of await workThreads(ctx).tick()) if (line.startsWith("THREAD_TICK_FAILED")) console.error("Iyen threads:", line);
          await forwardThreadNotices(ctx);
        } catch (error) { console.error("Iyen threads:", error instanceof Error ? error.message : String(error)); }
      }
      if (Date.now() >= this.nextCfPoll && open.some(lane => lane.kind === "cf")) {
        this.nextCfPoll = Date.now() + 15_000;
        await phase("cf-poll", () => pollCfLanes(ctx));
      }
      const batched = new Set<string>();
      await phase("reports", () => deliverPiReports(ctx, batched), false);
      for (const row of ctx.inbox.list()) {
        if (batched.has(row.id) || (row.metadata as any)?.piReportBatch) continue;
        const reconcileSteering = ["unknown", "sending"].includes(row.state) && ((row.metadata as any)?.piSteering || isInternalPiReport(row));
        if ((!reconcileSteering && row.state !== "queued") || !row.attachmentInstance || row.target === "owner-control") continue;
        await phase(`input:${row.id}`, () => deliverPiMail(ctx, row.id), false);
      }
      if (errors.length) throw new Error(`Pi monitor incomplete: ${errors.join(", ")}`);
    }));
  }
}

export async function servePi(cfg: PiConfig) {
  loadPiSecrets();
  const dir = cfg.common.stateDir;
  mkdirSync(dir, { recursive:true, mode:0o700 }); chmodSync(dir,0o700);
  const release = await acquireFileFence(join(dir,"pi-service.lock"), 1500);
  try {
    const control = join(dir,"pi-control.json");
    if (!existsSync(control)) atomicJson(control,{token:crypto.randomUUID()});
    const expected = Buffer.from("Bearer " + readJson<{token:string}>(control).token);
    const socket = piSocket(dir);
    const service = new PiService(createPiContext(cfg));
    await restoreLead(service.ctx).catch(error => console.error("Pi lead held:", error.message));
    if (existsSync(socket)) unlinkSync(socket);
    const server = Bun.serve({
      unix:socket, maxRequestBodySize:1024*1024,
      async fetch(req) {
        const auth = Buffer.from(req.headers.get("authorization") ?? "");
        if (auth.length !== expected.length || !timingSafeEqual(auth,expected)) return new Response(null,{status:403});
        if (req.method !== "POST" || new URL(req.url).pathname !== "/rpc") return new Response(null,{status:404});
        try {
          const {action,args} = await req.json() as { action: string; args: Record<string, unknown> };
          server.timeout(req, 0);
          return Response.json({result:await service.handle(action,args)});
        } catch (error) { return Response.json({error:error instanceof Error ? error.message : "Iyen request failed"},{status:409}); }
      },
    });
    let active: Promise<unknown> | undefined;
    let controls: Promise<unknown> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let stopIngress: (()=>unknown) | undefined;
    let stopThreadEvents: (()=>void) | undefined;
    try {
      chmodSync(socket,0o600);
      stopIngress = await startPiIngress(service.ctx, (source,event) => service.ingress(source.id,event));
      stopThreadEvents = followThreadEvents(() => service.threadsChanged());
      timer = setInterval(() => {
        controls ??= service.controls().catch(error => console.error("Iyen controls:",error.message)).finally(() => { controls = undefined; });
        active ??= service.tick().catch(error => console.error("Iyen monitor:",error.message)).finally(() => { active = undefined; });
      },1000);
      console.log("IYEN_PI_SERVICE_READY");
      await new Promise<void>(resolve => {
        const stop = () => { process.off("SIGTERM",stop); process.off("SIGINT",stop); resolve(); };
        process.once("SIGTERM",stop); process.once("SIGINT",stop);
      });
    } finally {
      clearInterval(timer);
      stopThreadEvents?.();
      await stopIngress?.();
      await server.stop();
      await active;
      await controls;
      if (existsSync(socket)) unlinkSync(socket);
    }
  } finally { await release(); }
}

import { savedServiceBinding } from "./binding.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Checkpoints } from "../checkpoints.ts";
import { Lessons, lessonRepository } from "../lessons.ts";
import { RequestWorklog } from "../worklog.ts";
import { WorkTimers } from "../work.ts";
import { recordReport } from "../reports.ts";
import { statusOf, type Lane } from "../registry.ts";
import { DeliveryDeferred, Mailbox, postHook, type Mail } from "../mailbox.ts";
import { realClock, type Runner } from "../run.ts";
import { alertReasons, type HostSample } from "../host-guard.ts";
import { canLaunch } from "../routing.ts";
import { watchTick } from "../done-flow.ts";
import { SerialQueue } from "../journal.ts";
import { reconcilePiReport } from "./report-delivery.ts";
import { callPi, machineRun } from "./transport.ts";
import type { PiCaller, PiContext, PiTarget } from "./types.ts";

const failureBoxes = new WeakMap<PiContext, Mailbox>();
export const piFailures = (ctx: PiContext): Mailbox => { let box = failureBoxes.get(ctx); if (!box) { box = new Mailbox(ctx.cfg.common.stateDir, "pi-failures"); failureBoxes.set(ctx, box); } return box; };
const queues = new WeakMap<PiContext, SerialQueue>();
const queue = (ctx: PiContext) => { let q = queues.get(ctx); if (!q) { q = new SerialQueue(); queues.set(ctx, q); } return q; };
const exact = isDeepStrictEqual;
const text = (value: unknown, field: string): string => { if (typeof value !== "string" || !value.trim()) throw new Error(`${field} required`); return value; };
const laneFor = async (ctx: PiContext, key: string): Promise<Lane> => { const lane = await ctx.registry.read(text(key, "key")); if (!lane) throw new Error(`Unknown lane ${key}`); return lane; };
export const piTarget = (lane: Lane): PiTarget => {
  const target = (lane as Lane & { pi?: PiTarget }).pi;
  if ((lane.runtime as any)?.kind !== "pi" || (lane.runtime as any)?.backend !== "hc-pi" || !target || target.key !== lane.key || target.cwd !== lane.cwd || target.sessionId !== lane.runtime?.threadId || !target.address || !target.sessionFile || !target.controlDir || !target.node) throw new Error(`Pi target binding unavailable: ${lane.key}`);
  return target;
};
const currentTarget = async (ctx: PiContext, target: PiTarget, epoch?: { instance: string; generation: number }): Promise<Lane> => {
  const lane = await laneFor(ctx, target.key);
  if (!exact(piTarget(lane), target) || epoch && (lane.runtime?.hostInstanceId !== epoch.instance || lane.runtime?.generation !== epoch.generation) || (lane as any).piLead?.detachedAt || statusOf(lane) === "closed" || lane.retirement || lane.cleanupFence) throw new Error("Pi target epoch changed or retired");
  return lane;
};
export const inspectPiTarget = async (ctx: PiContext, lane: Lane): Promise<any> => {
  const target = piTarget(lane), snapshot = await callPi(target, "inspect");
  if (!snapshot || snapshot.key !== target.key || snapshot.instance !== target.instance || snapshot.cwd !== target.cwd || snapshot.sessionId !== target.sessionId || snapshot.sessionFile !== target.sessionFile || snapshot.threadId !== undefined && snapshot.threadId !== target.sessionId) throw new Error("Pi runtime identity mismatch");
  await currentTarget(ctx, target, { instance: lane.runtime!.hostInstanceId, generation: lane.runtime!.generation });
  return snapshot;
};
const authority = async (ctx: PiContext, caller: PiCaller, action: string, key?: string) => {
  if (caller.role === "admin") return;
  const lane = await laneFor(ctx, text(caller.key, "caller key"));
  if (!caller.instance || lane.runtime?.hostInstanceId !== caller.instance || statusOf(lane) === "closed") throw new Error("Stale Pi capability");
  if (caller.role === "lead") {
    if (caller.key !== "lead" || lane.role !== "lead") throw new Error("Current Pi lead required");
    if (!["status", "health", "mail-list", "approval-list", "input-status"].includes(action) && (lane.dispatchBlocked || lane.runtime?.held || lane.runtime?.state === "stopped")) throw new Error("Pi lead authority held");
    return;
  }
  if (key !== caller.key || !["status", "report", "checkpoint-record", "checkpoint-list", "lesson-add", "lesson-list"].includes(action)) throw new Error("Lane capability does not authorize this command");
};
const provenance = (mail: Mail): PiTarget | undefined => (mail.metadata as any)?.piTarget;
const assertMailEpoch = (mail: Mail, target: PiTarget, lane: Lane) => {
  if (mail.target !== target.key || mail.attachmentInstance !== lane.runtime?.hostInstanceId || (mail.metadata as any)?.piGeneration !== lane.runtime?.generation || (lane as any).piLead?.excludedInboxIds?.includes(mail.id) || !exact(provenance(mail), target)) throw new Error("Input belongs to another Pi epoch; never replay");
};
export const putPiMail = (ctx: PiContext, lane: Lane, mail: Mail): Mail => {
  const target = piTarget(lane);
  const previous = ctx.inbox.get(mail.id);
  const row = ctx.inbox.put({ ...mail, attachmentInstance: lane.runtime!.hostInstanceId, metadata: { ...(mail.metadata as object ?? {}), piTarget: target, piGeneration: lane.runtime!.generation } });
  assertMailEpoch(row, target, lane);
  if (previous && (previous.thread !== mail.thread || previous.source !== mail.source || previous.sourceMessageId !== mail.sourceMessageId || previous.ownerUser !== mail.ownerUser)) throw new Error("Operation ID reused with different authorization or thread");
  return row;
};
const receipt = (mail: Mail) => {
  if (!mail.turnId) throw new Error("Exact Pi session receipt unavailable");
  return { turnId: mail.turnId, receipt: (mail.metadata as any)?.piReceipt };
};
const reconcile = async (ctx: PiContext, row: Mail, target: PiTarget) => {
  const lane = await currentTarget(ctx, target), epoch = { instance: lane.runtime!.hostInstanceId, generation: lane.runtime!.generation };
  assertMailEpoch(row, target, lane);
  if (row.state === "sent") return receipt(row);
  if ((row.metadata as any)?.piReportBatch) {
    await reconcilePiReport(ctx, row);
    const latest = ctx.inbox.get(row.id)!;
    return latest.state === "sent" ? receipt(latest) : { operationId: row.id, state: latest.state, received: false };
  }
  if (row.state === "abandoned" || row.abandonment) throw new Error("Abandoned input cannot be reconciled or replayed");
  await inspectPiTarget(ctx, await laneFor(ctx, target.key));
  const op = await callPi(target, "operation", { operationId: row.id, text: row.text });
  await currentTarget(ctx, target, epoch);
  const latest = ctx.inbox.get(row.id)!;
  assertMailEpoch(latest, target, lane);
  if (latest.text !== row.text || latest.state === "abandoned" || latest.abandonment) throw new Error("Input changed during reconciliation");
  if (typeof op?.turnId !== "string" || !op.turnId) return { operationId: row.id, state: latest.state, received: false };
  const saved = ctx.inbox.mark(row.id, { state: "sent", turnId: op.turnId, metadata: { ...(latest.metadata as object), piReceipt: { operationId: row.id, turnId: op.turnId, target } } });
  return receipt(saved);
};
/** ctx.input owns durable submission; this wrapper fences epoch and reconciles exact native receipts. */
export const deliverPiMail = async (ctx: PiContext, id: string): Promise<any> => queue(ctx).run(`input:${id}`, async () => {
  let row = ctx.inbox.get(id); if (!row) throw new Error("Unknown mail");
  const lane = await laneFor(ctx, row.target), target = piTarget(lane), epoch = { instance: lane.runtime!.hostInstanceId, generation: lane.runtime!.generation };
  assertMailEpoch(row, target, lane);
  if (row.state === "sent") return receipt(row);
  if ((row.metadata as any)?.piReportBatch || row.state === "unknown" || row.state === "sending") return reconcile(ctx, row, target);
  if (row.state === "abandoned" || row.abandonment) throw new Error("Abandoned input cannot be replayed");
  const sourceId = row.source;
  const ingressSource = sourceId && ctx.cfg.common.ingress.find(source => source.id === sourceId);
  if (ingressSource && ingressSource.slackWork && row.target === "lead" && (!row.ownerUser || !ingressSource.owners.includes(row.ownerUser)))
    throw new Error("Restricted Slack input cannot be delivered to the lead");
  const snap = await inspectPiTarget(ctx, lane);
  const steer = row.ownerUser && row.source && lane.role === "lead" && snap.steerReady && ctx.cfg.common.ingress.some(i => i.id === row!.source && i.owners.includes(row!.ownerUser!));
  if (lane.dispatchBlocked || lane.runtime?.held || snap.held || (snap.inputReady === false && !steer) || !["idle", "running"].includes(snap.state)) return { queued: true, operationId: id };
  const current = await currentTarget(ctx, target, epoch);
  if (current.dispatchBlocked || current.runtime?.held) return { queued: true, operationId: id };
  try {
    const result = await ctx.input(row.target, row.text, id);
    await currentTarget(ctx, target, epoch);
    if (typeof result?.turnId !== "string" || !result.turnId) throw new Error("Missing exact Pi session receipt");
    row = ctx.inbox.mark(id, { state: "sent", turnId: result.turnId, metadata: { ...(row.metadata as object), piReceipt: { operationId: id, turnId: result.turnId, target } } });
    return receipt(row);
  } catch (error) {
    if (error instanceof DeliveryDeferred) return { queued: true, operationId: id };
    throw error;
  }
});

const readState = (path: string): any => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
export const piHealth = async (ctx: PiContext) => {
  const lead = await ctx.registry.read("lead"); let snapshot: any, error: string | undefined;
  if (lead && statusOf(lead) !== "closed") try { snapshot = await inspectPiTarget(ctx, lead); } catch { error = "Pi lead target unavailable or unverified"; }
  if (snapshot && lead && Object.hasOwn(snapshot, "serviceBinding") &&
      !savedServiceBinding(readState(join(ctx.cfg.common.stateDir, "pi-service-bindings.json")), piTarget(lead),
        JSON.stringify([lead.key,lead.runtime!.hostInstanceId,lead.runtime!.generation]), snapshot.serviceBinding)) {
    snapshot = undefined;
    error = "Pi lead service attachment is unavailable";
  }
  const target = snapshot && lead ? piTarget(lead) : null;
  const held = Boolean(lead?.dispatchBlocked || lead?.runtime?.held || snapshot?.held);
  const rows = ctx.inbox.list().filter(row => row.target === "lead" && target && row.attachmentInstance === lead!.runtime?.hostInstanceId && (row.metadata as any)?.piGeneration === lead!.runtime?.generation && !(lead as any).piLead?.excludedInboxIds?.includes(row.id) && exact(provenance(row), target));
  const ingress = ctx.cfg.common.ingress.map(source => ({ id: source.id, ...(readState(join(ctx.cfg.common.stateDir, "pi", "ingress", `${encodeURIComponent(source.id)}.json`)) ?? { process: "stopped" }) }));
  return { serviceReachable: true, phase: "ready", runtime: "pi", target: target ? { binding: target, verified: true } : null,
    delivery: { state: !snapshot ? "unavailable" : held ? "held" : snapshot.state === "idle" && snapshot.inputReady !== false ? "ready" : "busy", pending: rows.filter(r => r.state !== "sent" && r.state !== "abandoned").length, queued: rows.filter(r => r.state === "queued").length, unknown: rows.filter(r => ["unknown", "sending"].includes(r.state)).length },
    ingress, ...(error ? { error } : {}) };
};
// Host resource checks never enumerate or inspect unrelated terminals.
export const hostSample = async (ctx: PiContext, on?: string): Promise<HostSample> => {
  const run: Runner = on ? (argv, opts) => machineRun(ctx.cfg, on, argv, opts) : ctx.run;
  const num = (value: string | undefined, fallback: number) => value !== undefined && Number.isFinite(Number(value)) ? Number(value) : fallback;
  const load = await run(["sysctl", "-n", "vm.loadavg"]), linux = load.code ? await run(["cat", "/proc/loadavg"]) : null;
  const memory = await run(["memory_pressure", "-Q"]), meminfo = memory.code ? await run(["cat", "/proc/meminfo"]) : null;
  const df = await run(["df", "-k", "/"]), swap = await run(["sysctl", "-n", "vm.swapusage"]);
  const memTotal = num(/MemTotal:\s+(\d+)/.exec(meminfo?.out ?? "")?.[1], 0), memAvailable = num(/MemAvailable:\s+(\d+)/.exec(meminfo?.out ?? "")?.[1], 0);
  const panes = (await ctx.registry.open()).filter(lane => { try { return piTarget(lane).machine === on; } catch { return false; } }).length;
  return { load1: num((load.code ? linux?.out ?? "" : load.out.replace(/[{}]/g, "").trim()).split(/\s+/)[0], 0),
    memFreePct: memory.code ? memTotal ? memAvailable / memTotal * 100 : 0 : num(/free percentage: (\d+)%/.exec(memory.out)?.[1], 0),
    diskFreeGb: num(df.out.trim().split("\n").at(-1)?.trim().split(/\s+/)[3], 0) / 1048576,
    swapFreeGb: num(/free = ([\d.]+)M/.exec(swap.out)?.[1], 0) / 1024, panes };
};
const approvals = async (ctx: PiContext) => {
  const result: any[] = [];
  for (const lane of await ctx.registry.open()) {
    const target = (() => { try { return piTarget(lane); } catch { return undefined; } })(); if (!target) continue;
    await inspectPiTarget(ctx, lane);
    for (const request of await callPi<any[]>(target, "approvals")) result.push({ id: `pi:${lane.key}:${target.instance}:${encodeURIComponent(String(request.id))}`, key: lane.key, instance: target.instance, requestId: request.id, request: request.request });
  }
  return result;
};
const respond = async (ctx: PiContext, args: any, caller: PiCaller) => queue(ctx).run(`approval:${args.operationId}`, async () => {
  text(args.id, "id"); text(args.operationId, "operationId");
  if (args.response === undefined) throw new Error("response required");
  const prior = ctx.operations.get(args.operationId);
  const selected = (await approvals(ctx)).find(row => row.id === args.id);
  if (!selected && !prior) throw new Error("Expired approval");
  const key = selected?.key ?? prior!.target, lane = await laneFor(ctx, key), target = piTarget(lane), epoch = { instance: lane.runtime!.hostInstanceId, generation: lane.runtime!.generation };
  if (args.expectedTarget && !exact(args.expectedTarget,target) || args.expectedEpoch && !exact(args.expectedEpoch,epoch) ||
      selected && args.expectedRequest && !exact(args.expectedRequest,selected.request)) throw new Error("Native dialog or attachment changed");
  if (selected && selected.instance !== target.instance) throw new Error("Approval epoch changed");
  let source: Mail | undefined;
  if (caller.role === "lead") {
    text(args.sourceMessageId, "Original owner sourceMessageId");
    const sources = ctx.inbox.list().filter(row => row.sourceMessageId === args.sourceMessageId && row.target === "lead" && row.ownerUser && row.attachmentInstance === caller.instance && row.thread === lane.thread && ["sent"].includes(row.state) && ctx.cfg.common.ingress.some(i => i.id === row.source && i.owners.includes(row.ownerUser!)));
    source = sources.length === 1 ? sources[0] : undefined;
    const currentLead = await laneFor(ctx, "lead");
    if (!source || !source.turnId || !exact(provenance(source), piTarget(currentLead)) || (source.metadata as any)?.piGeneration !== currentLead.runtime?.generation || (currentLead as any).piLead?.excludedInboxIds?.includes(source.id)) throw new Error("Original owner authorization unavailable in current Pi epoch/thread");
    const proof = await callPi(piTarget(currentLead), "operation", { operationId: source.id, text: source.text });
    if (proof?.turnId !== source.turnId || !exact(ctx.inbox.get(source.id), source)) throw new Error("Original owner exact Pi receipt unavailable");
  }
  const payload = JSON.stringify({ type: "pi-approval", id: args.id, response: args.response, target, authorization: { caller, source: source ?? null } });
  const operation = ctx.operations.put({ id: args.operationId, target: key, text: payload, state: "queued", at: new Date().toISOString() });
  if (operation.state === "sent") return { responded: true, recorded: true };
  if (operation.state !== "queued") throw new Error("Approval outcome unknown; never replay");
  if (!selected) throw new Error("Expired approval");
  await authority(ctx, caller, "approval-respond", key);
  const current = await currentTarget(ctx, target, epoch); await inspectPiTarget(ctx, current);
  if (typeof args.beforeWrite === "function") await args.beforeWrite();
  ctx.operations.mark(operation.id, { state: "sending" });
  try {
    const result = await callPi(target, "approval", { id: selected.requestId, response: args.response, ...(args.expectedRequest ? { expectedRequest: args.expectedRequest } : {}) });
    await currentTarget(ctx, target, epoch);
    ctx.operations.mark(operation.id, { state: "sent", metadata: { result } }); return { responded: true, result };
  } catch (error) { ctx.operations.mark(operation.id, { state: "unknown" }); throw error; }
});

export const handleCommon = async (ctx: PiContext, action: string, args: any, caller: PiCaller): Promise<any> => {
  args ??= {}; const key = args.key ?? caller.key;
  await authority(ctx, caller, action, key);
  const cfg = ctx.cfg.common;
  if (action === "status") return key ? laneFor(ctx, key) : ctx.registry.list();
  if (action === "health") return piHealth(ctx);
  if (action === "input") {
    const lane = await laneFor(ctx, key);
    putPiMail(ctx, lane, { id: text(args.operationId, "operationId"), target: key, text: text(args.text, "text"), thread: args.thread ?? lane.thread, metadata: { authorization: caller }, state: "queued", at: new Date().toISOString() });
    return deliverPiMail(ctx, args.operationId);
  }
  if (action === "input-status") {
    const row = ctx.inbox.get(text(args.operationId, "operationId")); if (!row || row.target !== key) throw new Error("Unknown input operation");
    if (args.text !== undefined && row.text !== args.text) throw new Error("Operation ID reused with different content");
    return queue(ctx).run(`input:${row.id}`, async () => reconcile(ctx, row, piTarget(await laneFor(ctx, key))));
  }
  if (action === "report") {
    const lead = await laneFor(ctx, "lead");
    await recordReport(ctx.registry, mail => putPiMail(ctx, lead, mail), { ...args, key }); return { recorded: true };
  }
  if (action === "reply") {
    if (!cfg.hooks.threadReply) throw new Error("threadReply hook required");
    await postHook(ctx.outbox, ctx.run, text(args.operationId, "operationId"), cfg.hooks.threadReply, { key: key ?? "lead", thread: text(args.thread, "thread"), text: text(args.text, "text") });
    return { sent: true };
  }
  if (action === "mail-list") return { inbox: ctx.inbox.list(), outbox: ctx.outbox.list(), operations: ctx.operations.list(), failures: piFailures(ctx).list() };
  if (action === "mail-resolve") {
    if (caller.role !== "admin" || !["sent", "queued"].includes(args.state)) throw new Error("Operator reconciliation required");
    text(args.evidence, "Explicit reconciliation evidence");
    const box = args.box === "inbox" ? ctx.inbox : args.box === "outbox" ? ctx.outbox : undefined, row = box?.get(args.id);
    if (!box || !row || row.state !== "unknown") throw new Error("Only unknown mail can be reconciled");
    if (box === ctx.inbox) {
      if (args.state !== "sent") throw new Error("Uncertain Pi input cannot be replayed");
      const result = await reconcile(ctx, row, piTarget(await laneFor(ctx, row.target)));
      if (!("turnId" in result) || !result.turnId) throw new Error("Exact Pi session receipt unavailable; delivery remains unknown");
      return box.mark(row.id, { metadata: { ...(box.get(row.id)!.metadata as object ?? {}), reconciliation: { evidence: args.evidence, state: "sent", at: new Date().toISOString() } } });
    }
    return box.mark(row.id, { state: args.state, metadata: { ...(row.metadata as object ?? {}), reconciliation: { evidence: args.evidence, state: args.state, at: new Date().toISOString() } } });
  }
  if (action === "approval-list") return approvals(ctx);
  if (action === "approval-respond") return respond(ctx, args, caller);
  if (action.startsWith("worklog-")) {
    const log = new RequestWorklog(cfg.stateDir, realClock);
    if (action === "worklog-list") return log.list();
    if (action === "worklog-show") return log.read(args.requestId);
    if (action === "worklog-render") return { markdown: log.render() };
    if (action === "worklog-record") return log.record(args.eventId, args);
    if (action === "worklog-update") return log.update(args.eventId, args.requestId, args.patch);
  }
  if (["work-start", "work-stop", "work-similar"].includes(action)) {
    const timers = new WorkTimers(cfg.stateDir, realClock), tags = args.tags ?? [];
    if (!Array.isArray(tags) || tags.some((tag: unknown) => typeof tag !== "string") || args.title !== undefined && typeof args.title !== "string" || args.thread !== undefined && typeof args.thread !== "string") throw new Error("Invalid work title, tags or thread");
    if (action === "work-similar") return { workThresholdSec: cfg.workThresholdSec, matches: await timers.similar(args.title, tags) };
    return queue(ctx).run(`work:${args.operationId ?? args.id}`, async () => ({ workThresholdSec: cfg.workThresholdSec, work: action === "work-start" ? await timers.start(text(args.title, "title"), tags, args.thread, text(args.operationId, "operationId") as `${string}-${string}-${string}-${string}-${string}`) : await timers.stop(text(args.id, "id")) }));
  }
  if (action === "checkpoint-record" || action === "checkpoint-list") {
    const lane = await laneFor(ctx, key), checkpoints = new Checkpoints(cfg.stateDir, realClock);
    return action === "checkpoint-list" ? checkpoints.list(key) : checkpoints.record(lane, args);
  }
  if (action === "lesson-add" || action === "lesson-list") {
    const lane = key ? await laneFor(ctx, key) : undefined, repository = lane?.repository ?? lane?.cwd ?? args.repository;
    if (!repository || args.repository && lessonRepository(args.repository) !== lessonRepository(repository)) throw new Error("Lesson repository scope mismatch");
    const lessons = new Lessons(cfg.stateDir, repository, realClock);
    return action === "lesson-list" ? lessons.list() : lessons.add(args.eventId, args.text, args.evidence);
  }
  if (action === "can-launch" || action === "guard") { const sample = await hostSample(ctx, args.on); return action === "can-launch" ? canLaunch(sample, cfg.guard) : { sample, reasons: alertReasons(sample, cfg.guard) }; }
  if (action === "sync" || action === "dead-panes") {
    const rows: any[] = [], drift: string[] = [];
    for (const lane of await ctx.registry.open()) {
      try {
        const snap = await inspectPiTarget(ctx, lane);
        if (action === "sync" && args.write) await ctx.registry.update(lane.key, current => ({ ...current, runtime: current.runtime && { ...current.runtime, state: snap.state, activeTurnId: snap.activeTurnId, lastHeartbeatAt: new Date().toISOString() } }));
      } catch { drift.push(`${lane.key}: Pi target unreachable or identity mismatch`); }
      rows.push({ key: lane.key, thread: lane.thread, pane: (lane as any).pi?.address ?? "-", session: lane.runtime?.threadId ?? "-", status: statusOf(lane) });
    }
    return action === "dead-panes" ? drift.map(line => `RUNTIME_UNREACHABLE ${line}`) : { rows, drift, unregistered: [] };
  }
  if (action === "watch") {
    const result: any[] = [];
    for (const lane of await ctx.registry.open()) {
      try { await inspectPiTarget(ctx, lane); } catch { result.push(`RUNTIME_UNREACHABLE ${lane.key}`); continue; }
      const deps = ctx.flow(lane);
      const scoped = { ...deps, registry: new Proxy(ctx.registry, { get(target, property) { if (property === "open") return async () => [lane]; const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; } }) };
      result.push(...await watchTick(scoped));
    }
    return result;
  }
  if (action === "watchdog" || action === "watchdog-status") {
    if (action === "watchdog" && args.mode !== "status") throw new Error("Pi watchdog supports status; service tick owns monitoring");
    const health = await piHealth(ctx), saved = readState(join(cfg.stateDir, "pi", "watchdog.json"));
    return { ...(saved ?? { version: 1, incidents: [] }), health };
  }
  throw new Error(`Unknown Pi common action: ${action}`);
};

import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Lane } from "../registry.ts";
import type { Mail } from "../mailbox.ts";
import type { PiCaller, PiContext, PiLaunch, PiTarget } from "./types.ts";
import { callPi, exitedPi, findPi, inspectPiTerminal, startPi, stopPi } from "./transport.ts";

/** Attachment identity is deliberately separate from the identity of the native host. */
export type PiLeadState = {
  borrowed: boolean; attachedAt: string; detachedAt?: string; excludedInboxIds: string[];
  operationId?: string; nativeStopped?: boolean;
};
type ManagedLaunch = { kind: "managed"; launch: PiLaunch; before: Lead | null; nextInstance: string;
  phase: "start-pending" | "target-ready" | "done"; target?: PiTarget; result?: any };
type Lead = Lane & { pi?: PiTarget; piLead?: PiLeadState };
type Snapshot = { instance: string; key: string; sessionId: string; sessionFile: string; cwd: string;
  model: string; effort: string; state: NonNullable<Lane["runtime"]>["state"]; held?: boolean; activeTurnId?: string };
type Epoch = { instance: string; generation: number };
type Operation = {
  kind: "handoff" | "restart"; request: Record<string, unknown>; before: Lead; nextInstance: string;
  phase: "prepared" | "waiting-idle" | "stop-pending" | "stopped" | "start-pending" | "target-ready" | "done";
  target?: PiTarget; snapshot?: Snapshot; source?: Mail; requester?: string; result?: any;
  selected?: Mail[]; launch?: PiLaunch;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const now = () => new Date().toISOString();
const text = (value: unknown, name: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) throw new Error(`Valid bounded ${name} required`);
  return value;
};
const sessionId = (value: unknown): string => {
  const id = text(value, "Pi sessionId");
  if (!UUID.test(id)) throw new Error("Pi sessionId must be a UUID");
  return id;
};
const epoch = (lane: Lead): Epoch => ({ instance: lane.runtime!.hostInstanceId, generation: lane.runtime!.generation });
const matches = (lane: Lead, expected: Epoch) => lane.runtime?.hostInstanceId === expected.instance && lane.runtime?.generation === expected.generation;
const active = (lane: Lead) => Boolean(lane.pi && lane.piLead && !lane.piLead.detachedAt && lane.runtime?.state !== "stopped" && !lane.closedAt);
const assertPi = (lane: Lead) => {
  if (lane.key !== "lead" || lane.role !== "lead" || lane.runtime?.kind !== "pi" || lane.runtime.backend !== "hc-pi" || !lane.pi || !lane.piLead)
    throw new Error("Exact Pi lead attachment required");
};
const sameTarget = (a: PiTarget | undefined, b: PiTarget | undefined) => isDeepStrictEqual(a, b);
const requireCurrent = async (ctx: PiContext, expected: Epoch): Promise<Lead> => {
  const lane = await readLead(ctx);
  if (!matches(lane, expected) || !active(lane)) throw new Error("Lead attachment instance/generation changed");
  return lane;
};
async function readLead(ctx: PiContext): Promise<Lead> {
  const lane = await ctx.registry.read("lead") as Lead | null;
  if (!lane) throw new Error("No Pi lead attached");
  assertPi(lane); return lane;
}
function operator(caller: PiCaller) {
  if (caller.role !== "admin") throw new Error("Lead lifecycle requires operator capability");
}
function scoped(caller: PiCaller, lane: Lead) {
  if (caller.role !== "admin" && !(caller.role === "lead" && caller.key === "lead" && caller.instance === lane.runtime?.hostInstanceId && active(lane)))
    throw new Error("Current exact lead capability required");
}
async function inspect(target: PiTarget): Promise<Snapshot> {
  const snap = await callPi<Snapshot>(target, "inspect");
  if (target.key !== "lead" || !UUID.test(target.sessionId) || !isAbsolute(target.sessionFile) || !isAbsolute(target.cwd) ||
    snap.instance !== target.instance || snap.key !== "lead" || snap.sessionId !== target.sessionId || snap.sessionFile !== target.sessionFile || snap.cwd !== target.cwd ||
    !["starting", "idle", "running", "waiting_approval", "waiting_input", "pausing", "recovering", "failed", "stopped"].includes(snap.state) || !snap.model || !snap.effort)
    throw new Error("Pi host identity mismatch");
  return snap;
}
async function revalidate(ctx: PiContext, before: Lead, snap: Snapshot): Promise<Lead> {
  if (!before.dispatchBlocked || before.holdReason !== "recovery" || snap.held || !["idle", "running"].includes(snap.state) ||
    ctx.inbox.list().some(row => row.target === "lead" && row.attachmentInstance === before.runtime!.hostInstanceId && ["sending", "unknown"].includes(row.state))) return before;
  return await ctx.registry.update("lead", lane => {
    if (!matches(lane as Lead, epoch(before)) || !sameTarget((lane as Lead).pi, before.pi)) throw new Error("Revalidation attachment changed");
    return { ...lane, dispatchBlocked: false, holdReason: undefined, runtime: { ...lane.runtime!, held: false, state: snap.state } };
  }) as Lead;
}
function targetArgs(args: any) {
  const address = text(args.address ?? args.terminalId ?? args.pane, "Pi hc address");
  const id = sessionId(args.sessionId ?? args.threadId);
  if (args.cwd !== undefined && (typeof args.cwd !== "string" || !isAbsolute(args.cwd))) throw new Error("Absolute cwd required");
  return { address, sessionId: id, ...(args.cwd === undefined ? {} : { cwd: args.cwd }), ...(args.instance === undefined ? {} : { instance: text(args.instance, "host instance") }) };
}
async function adopt(ctx: PiContext, args: ReturnType<typeof targetArgs>) {
  const target = await inspectPiTerminal(ctx.cfg, args.address);
  if (target.address !== args.address || target.key !== "lead" || target.sessionId !== args.sessionId || args.cwd !== undefined && target.cwd !== args.cwd || args.instance !== undefined && target.instance !== args.instance)
    throw new Error("Pi terminal/session identity mismatch");
  const snapshot = await inspect(target);
  if (snapshot.state === "stopped" || snapshot.state === "failed") throw new Error("Pi target is unavailable");
  return { target, snapshot };
}
function replacement(ctx: PiContext, before: Lead | null, target: PiTarget, snap: Snapshot, borrowed: boolean, instance: string, operationId?: string): Lead {
  const held = Boolean(before?.dispatchBlocked && before.holdReason !== "recovery");
  return {
    ...(before ?? { key: "lead", title: "Iyen Pi lead", thread: "none", brief: "", done: "", openedAt: now() }),
    key: "lead", role: "lead", cwd: target.cwd, machine: target.machine, hcTerminal: target.address,
    model: snap.model, effort: snap.effort, pi: target, closedAt: undefined, status: before?.status === "closed" ? "working" : before?.status ?? "working",
    dispatchBlocked: held, holdReason: held ? before?.holdReason : undefined,
    runtimeHistory: [...(before?.runtimeHistory ?? []), ...(before?.runtime ? [before.runtime] : [])],
    runtime: { kind: "pi", backend: "hc-pi", hostInstanceId: instance, generation: (before?.runtime?.generation ?? 0) + 1,
      threadId: target.sessionId, state: held ? "recovering" : snap.state, held, activeTurnId: snap.activeTurnId,
      model: snap.model, effort: snap.effort, binaryVersion: "pi", lastHeartbeatAt: now() },
    piLead: { borrowed, attachedAt: now(), excludedInboxIds: ctx.inbox.list().filter(row => row.target === "lead").map(row => row.id), operationId },
  };
}
const opKey = (id: string) => `pi-lead:${text(id, "operationId", 200)}`;
function getOp(ctx: PiContext, id: string): Operation | undefined {
  const row = ctx.operations.get(opKey(id));
  if (!row) return;
  const op = row.metadata as Operation;
  if (row.target !== "lead" || !op || !["handoff", "restart"].includes(op.kind)) throw new Error("Operation ownership mismatch");
  return structuredClone(op);
}
function saveOp(ctx: PiContext, id: string, op: Operation) {
  ctx.operations.mark(opKey(id), { metadata: op, state: op.phase === "done" ? "sent" : "queued" });
}
function beginOp(ctx: PiContext, id: string, op: Operation) {
  ctx.operations.put({ id: opKey(id), target: "lead", text: JSON.stringify(op.request), state: "queued", metadata: op, at: now() });
}
function noPending(ctx: PiContext, except?: string) {
  if (ctx.operations.list().some(row => row.id.startsWith("pi-lead:") && row.id !== (except === undefined ? undefined : opKey(except)) && row.state !== "sent"))
    throw new Error("Recorded lead operation incomplete; retry its operationId first");
}
function checkReplay(op: Operation, kind: Operation["kind"], request: Record<string, unknown>) {
  if (op.kind !== kind || !isDeepStrictEqual(op.request, request)) throw new Error("Operation ID reused with different arguments or ownership");
}
function pristine(row: Mail) {
  return row.target === "lead" && row.state === "queued" && !row.turnId && !row.receipt && !row.abandonment && !row.source?.startsWith("reconciled:");
}
function eligible(ctx: PiContext, before: Lead) {
  return ctx.inbox.list().filter(row => pristine(row) && (!row.attachmentInstance || row.attachmentInstance === "unattached-lead" || row.attachmentInstance === before.runtime!.hostInstanceId));
}
function sourceArgs(args: any) {
  const fromInstance = text(args.fromInstance, "fromInstance");
  if (!Number.isSafeInteger(args.fromGeneration) || args.fromGeneration < 1) throw new Error("Explicit fromGeneration required");
  return { fromInstance, fromGeneration: args.fromGeneration as number,
    ...(args.fromSessionId === undefined && args.fromThreadId === undefined ? {} : { fromSessionId: sessionId(args.fromSessionId ?? args.fromThreadId) }) };
}
function checkSource(lane: Lead, source: ReturnType<typeof sourceArgs>) {
  if (!active(lane) || !matches(lane, { instance: source.fromInstance, generation: source.fromGeneration }) || source.fromSessionId !== undefined && lane.pi!.sessionId !== source.fromSessionId)
    throw new Error("Source attachment instance/generation mismatch");
}
async function handoff(ctx: PiContext, action: string, args: any) {
  const to = targetArgs(args), from = sourceArgs(args);
  if (action === "lead-handoff-preview") {
    noPending(ctx);
    const before = await readLead(ctx); checkSource(before, from);
    const { target } = await adopt(ctx, to);
    await requireCurrent(ctx, epoch(before));
    const rows = eligible(ctx, before);
    return { dispatches: false, ...from, target, eligibleMailIds: rows.map(row => row.id),
      historicalMailIds: rows.filter(row => row.attachmentInstance !== before.runtime!.hostInstanceId).map(row => row.id) };
  }
  const id = text(args.operationId, "operationId", 200);
  if (!Array.isArray(args.mailIds) || args.mailIds.some((v: unknown) => typeof v !== "string" || !v) || new Set(args.mailIds).size !== args.mailIds.length)
    throw new Error("Explicit unique mailIds selection required");
  const mailIds = [...args.mailIds as string[]].sort();
  const request = { ...from, ...to, mailIds };
  let op = getOp(ctx, id);
  if (op) { checkReplay(op, "handoff", request); if (op.phase === "done") return op.result; }
  noPending(ctx, id);
  if (!op) {
    const before = await readLead(ctx); checkSource(before, from);
    const { target, snapshot } = await adopt(ctx, to);
    const current = await requireCurrent(ctx, epoch(before));
    if (current.revision !== before.revision) throw new Error("Source attachment changed during preparation");
    if (sameTarget(target, before.pi)) throw new Error("Handoff target must differ from source");
    const allowed = new Set(eligible(ctx, before).map(row => row.id));
    if (mailIds.some(id => !allowed.has(id))) throw new Error("Invalid mail selection; attempted or foreign mail cannot transfer");
    op = { kind: "handoff", request, before, nextInstance: randomUUID(), target, snapshot, phase: "prepared",
      selected: mailIds.map(id => structuredClone(ctx.inbox.get(id)!)) };
    beginOp(ctx, id, op);
  }
  return finishReplacement(ctx, id, op, mailIds, true);
}
async function finishReplacement(ctx: PiContext, id: string, op: Operation, mailIds: string[], borrowed: boolean) {
  const target = op.target!, original = epoch(op.before);
  let current = await readLead(ctx);
  const nextEpoch = { instance: op.nextInstance, generation: original.generation + 1 };
  const installed = matches(current, nextEpoch) && current.piLead?.operationId === id && sameTarget(current.pi, target);
  if (!installed && (!matches(current, original) || !sameTarget(current.pi, op.before.pi))) throw new Error("Operation attachment ownership changed");
  if (!installed) {
    await ctx.registry.update("lead", lane => {
      if (!matches(lane as Lead, original)) throw new Error("Source attachment changed");
      return { ...lane, dispatchBlocked: true, holdReason: "recovery", runtime: { ...lane.runtime!, held: true } };
    });
  }
  const snapshot = await inspect(target);
  if (snapshot.state === "stopped" || snapshot.state === "failed") throw new Error("Recorded Pi target unavailable; operation remains held");
  for (const mailId of mailIds) {
    const row = ctx.inbox.get(mailId);
    const captured = op.selected?.find(mail => mail.id === mailId);
    if (!row || !pristine(row) || row.attachmentInstance && ![original.instance, op.nextInstance, "unattached-lead"].includes(row.attachmentInstance))
      throw new Error("Mail selection changed during handoff");
    if (!captured) throw new Error("Selected mail payload changed during handoff");
    const assignment = { attachmentInstance: op.nextInstance,
      metadata: { ...(captured.metadata as object ?? {}), piTarget: target, piGeneration: nextEpoch.generation } };
    const assigned = { ...captured, ...assignment };
    // Accept only the captured source, our exact durable assignment, or the
    // attachment-only write left by an older interrupted handoff implementation.
    if (!isDeepStrictEqual(row, captured) && !isDeepStrictEqual(row, assigned) &&
      !isDeepStrictEqual(row, { ...captured, attachmentInstance: op.nextInstance })) throw new Error("Selected mail payload changed during handoff");
    if (!isDeepStrictEqual(row, assigned)) ctx.inbox.mark(mailId, assignment);
  }
  if (!installed) {
    const next = replacement(ctx, op.before, target, snapshot, borrowed, op.nextInstance, id);
    next.piLead!.excludedInboxIds = next.piLead!.excludedInboxIds.filter(mailId => !mailIds.includes(mailId));
    await ctx.registry.update("lead", lane => {
      if (!matches(lane as Lead, original)) throw new Error("Source attachment changed");
      return { ...next, revision: lane.revision, dispatchBlocked: true, holdReason: "recovery", runtime: { ...next.runtime!, held: true } };
    });
  }
  // All selected assignments are durable before a new epoch becomes dispatchable.
  current = await ctx.registry.update("lead", lane => {
    if (!matches(lane as Lead, nextEpoch) || (lane as Lead).piLead?.operationId !== id || !sameTarget((lane as Lead).pi, target)) throw new Error("Replacement attachment changed");
    const held = Boolean(op.before.dispatchBlocked && op.before.holdReason !== "recovery");
    return { ...lane, dispatchBlocked: held, holdReason: held ? op.before.holdReason : undefined,
      runtime: { ...lane.runtime!, held, state: held ? "recovering" : snapshot.state, activeTurnId: snapshot.activeTurnId } };
  }) as Lead;
  const result = { attached: true, handedOff: op.kind === "handoff", restarted: op.kind === "restart", operationId: id,
    instance: nextEpoch.instance, generation: nextEpoch.generation, sessionId: target.sessionId, mailIds, lead: current };
  saveOp(ctx, id, { ...op, phase: "done", result });
  return result;
}

async function attach(ctx: PiContext, args: any) {
  noPending(ctx);
  const { target, snapshot } = await adopt(ctx, targetArgs(args));
  const before = await ctx.registry.read("lead") as Lead | null;
  if (before?.runtime && before.runtime.kind !== "pi") throw new Error("Cross-runtime attachment prohibited");
  if (before && active(before)) {
    assertPi(before);
    if (!sameTarget(before.pi, target)) throw new Error("A different lead is attached; use explicit handoff or detach");
    const lead = await revalidate(ctx, before, snapshot);
    return { attached: true, instance: before.runtime!.hostInstanceId, generation: before.runtime!.generation, lead };
  }
  const next = replacement(ctx, before, target, snapshot, true, randomUUID());
  await ctx.registry.write(next);
  return { attached: true, instance: next.runtime!.hostInstanceId, generation: next.runtime!.generation, lead: await readLead(ctx) };
}
function launchArgs(ctx: PiContext, args: any, instance: string): PiLaunch {
  const cwd = args.cwd ?? ctx.cfg.common.defaultCwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("Absolute cwd required");
  const model = text(args.model ?? ctx.cfg.common.runtime.roles.lead.model, "lead model");
  const effort = text(args.effort ?? ctx.cfg.common.runtime.roles.lead.effort, "lead effort");
  if (args.on !== undefined && !Object.hasOwn(ctx.cfg.machines, args.on)) throw new Error("Unknown Pi target machine");
  if (args.sessionFile !== undefined && (typeof args.sessionFile !== "string" || !isAbsolute(args.sessionFile))) throw new Error("Absolute sessionFile required");
  if (args.sessionId !== undefined && args.sessionFile === undefined) throw new Error("Resume requires an exact sessionFile with sessionId");
  return { key: "lead", role: "lead", instance, cwd, model, effort, ...(args.on === undefined ? {} : { on: args.on }),
    ...(args.sessionFile === undefined ? {} : { sessionFile: args.sessionFile }), ...(args.sessionId === undefined ? {} : { sessionId: sessionId(args.sessionId) }) };
}
async function managed(ctx: PiContext, args: any) {
  const before = await ctx.registry.read("lead") as Lead | null;
  if (before && active(before)) {
    assertPi(before);
    const pendingId = before.piLead!.operationId, pending = pendingId ? ctx.operations.get(opKey(pendingId)) : undefined;
    const installed = pending?.metadata as ManagedLaunch | undefined;
    const canFinish = installed?.kind === "managed" && installed.nextInstance === before.runtime!.hostInstanceId && sameTarget(installed.target, before.pi);
    noPending(ctx, canFinish ? pendingId : undefined);
    if (before.piLead!.borrowed) throw new Error("Borrowed lead cannot be managed; detach first");
    if (["cwd", "model", "effort"].some(k => args[k] !== undefined && args[k] !== (before as any)[k]) || args.on !== undefined && args.on !== before.pi!.machine ||
      args.sessionId !== undefined && args.sessionId !== before.pi!.sessionId || args.sessionFile !== undefined && args.sessionFile !== before.pi!.sessionFile)
      throw new Error("Managed lead launch arguments changed; use explicit handoff");
    const snapshot = await inspect(before.pi!);
    await requireCurrent(ctx, epoch(before));
    if (canFinish && pending!.state !== "sent") {
      const held = Boolean(installed!.before?.dispatchBlocked && installed!.before.holdReason !== "recovery");
      const lead = await ctx.registry.update("lead", current => {
        if (!matches(current as Lead, epoch(before))) throw new Error("Managed attachment changed during commit");
        return { ...current, dispatchBlocked: held, holdReason: held ? installed!.before!.holdReason : undefined,
          runtime: { ...current.runtime!, held, state: held ? "recovering" : snapshot.state } };
      });
      const result = { attached: true, resumed: Boolean(installed!.launch.sessionFile), lead, ...epoch(before) };
      ctx.operations.mark(pending!.id, { metadata: { ...installed, phase: "done", result }, state: "sent" });
      return result;
    }
    return { attached: true, resumed: true, lead: await revalidate(ctx, before, snapshot), ...epoch(before) };
  }
  if (before?.runtime && before.runtime.kind !== "pi") throw new Error("Cross-runtime managed launch prohibited");
  const previousManaged = before?.pi && before.piLead && !before.piLead.borrowed ? before : undefined;
  if (previousManaged && !previousManaged.piLead!.nativeStopped) {
    // A detach revokes service delivery, but does not imply native process exit.
    // Reattach the exact saved host rather than opening another session writer.
    noPending(ctx);
    if (["cwd", "model", "effort"].some(k => args[k] !== undefined && args[k] !== (previousManaged as any)[k]) ||
      args.on !== undefined && args.on !== previousManaged.pi!.machine || args.sessionId !== undefined && args.sessionId !== previousManaged.pi!.sessionId ||
      args.sessionFile !== undefined && args.sessionFile !== previousManaged.pi!.sessionFile) throw new Error("Detached managed host arguments changed; reattach its exact target first");
    if (await exitedPi(previousManaged.pi!)) {
      await ctx.registry.update("lead", current => {
        if (!matches(current as Lead, epoch(previousManaged)) || !sameTarget((current as Lead).pi, previousManaged.pi) || active(current as Lead)) throw new Error("Detached managed attachment changed");
        return { ...current, piLead: { ...(current as Lead).piLead!, nativeStopped: true } } as Lead;
      });
      return managed(ctx, args);
    }
    const snap = await inspect(previousManaged.pi!);
    if (["failed", "stopped"].includes(snap.state)) throw new Error("Managed native exit unconfirmed; reconcile before launching");
    const next = replacement(ctx, previousManaged, previousManaged.pi!, snap, false, randomUUID());
    await ctx.registry.write(next);
    return { attached: true, resumed: true, lead: await readLead(ctx), ...epoch(next) };
  }
  const effectiveArgs = previousManaged ? { cwd: previousManaged.cwd, on: previousManaged.pi!.machine, model: previousManaged.model, effort: previousManaged.effort,
    sessionFile: previousManaged.pi!.sessionFile, sessionId: previousManaged.pi!.sessionId, ...args } : args;
  const id = `managed-launch:${before?.runtime?.generation ?? 0}`;
  noPending(ctx, id);
  const key = opKey(id), prior = ctx.operations.get(key);
  let op: ManagedLaunch;
  if (prior) {
    op = structuredClone(prior.metadata) as ManagedLaunch;
    if (op.kind !== "managed" || prior.target !== "lead" || !isDeepStrictEqual(op.launch, launchArgs(ctx, effectiveArgs, op.launch.instance)) ||
      !isDeepStrictEqual(op.before, before)) throw new Error("Managed launch operation ownership or arguments changed");
    if (op.phase === "start-pending") {
      const target = await findPi(ctx.cfg, op.launch);
      if (!target) throw new Error("Managed Pi launch outcome unknown; reconcile the recorded instance before retrying");
      op = { ...op, target, phase: "target-ready" };
      ctx.operations.mark(key, { metadata: op });
    }
    if (op.phase === "done") return op.result;
  } else {
    const launch = launchArgs(ctx, effectiveArgs, randomUUID());
    op = { kind: "managed", launch, before, nextInstance: randomUUID(), phase: "start-pending" };
    ctx.operations.put({ id: key, target: "lead", text: JSON.stringify(launch), state: "queued", metadata: op, at: now() });
    const target = await startPi(ctx.cfg, launch);
    op = { ...op, target, phase: "target-ready" };
    ctx.operations.mark(key, { metadata: op });
  }
  const spec = op.launch, target = op.target!, instance = spec.instance;
  if (target.instance !== instance || target.machine !== spec.on || target.cwd !== spec.cwd || spec.sessionId && target.sessionId !== spec.sessionId || spec.sessionFile && target.sessionFile !== spec.sessionFile)
    throw new Error("Managed launch identity mismatch");
  const snap = await inspect(target);
  if (snap.model !== spec.model || snap.effort !== spec.effort || ["failed", "stopped"].includes(snap.state)) throw new Error("Managed Pi model/effort/state mismatch");
  const next = replacement(ctx, before, target, snap, false, op.nextInstance, id);
  await ctx.registry.write(next);
  const result = { attached: true, resumed: Boolean(spec.sessionFile), lead: await readLead(ctx), ...epoch(next) };
  ctx.operations.mark(key, { metadata: { ...op, phase: "done", result }, state: "sent" });
  return result;
}

function exactArgs(args: any, keys: string[]) {
  if (!args || Object.keys(args).length !== keys.length || keys.some(k => !Object.hasOwn(args, k))) throw new Error("Exact bounded restart operation/source arguments required");
}
function ownerSource(ctx: PiContext, lane: Lead, sourceMessageId: string): Mail {
  const matches = ctx.inbox.list().filter(row => row.sourceMessageId === sourceMessageId);
  if (matches.length !== 1) throw new Error("Restart requires one original authenticated owner source");
  const mail = matches[0]!, timestamp = Date.parse(mail.at), attachedAt = Date.parse(lane.piLead!.attachedAt);
  if (!active(lane) || lane.dispatchBlocked || lane.runtime!.held || lane.status !== "working" || lane.cleanupFence ||
    mail.target !== "lead" || mail.state !== "sent" || !mail.turnId || mail.abandonment || mail.attachmentInstance !== lane.runtime!.hostInstanceId ||
    lane.piLead!.excludedInboxIds.includes(mail.id) || !mail.source || !mail.ownerUser || !mail.thread || mail.thread === "none" ||
    !ctx.cfg.common.ingress.some(source => source.id === mail.source && source.owners.includes(mail.ownerUser!)) ||
    !Number.isFinite(timestamp) || !Number.isFinite(attachedAt) || timestamp < attachedAt || timestamp > Date.now() ||
    ctx.inbox.list().some(row => row.target === "lead" && row.attachmentInstance === lane.runtime!.hostInstanceId && ["sending", "unknown"].includes(row.state)))
    throw new Error("Restart original owner sender/thread/receipt/attachment mismatch");
  return structuredClone(mail);
}
function checkOwner(ctx: PiContext, op: Operation) {
  const mail = op.source!;
  if (!isDeepStrictEqual(ctx.inbox.get(mail.id), mail) || !ctx.cfg.common.ingress.some(source => source.id === mail.source && source.owners.includes(mail.ownerUser!)))
    throw new Error("Restart original owner authorization changed");
}
async function restart(ctx: PiContext, action: string, args: any, caller: PiCaller) {
  exactArgs(args, action === "lead-restart" ? ["operationId", "sourceMessageId"] : ["operationId"]);
  const id = text(args.operationId, "operationId", 200);
  let op = getOp(ctx, id);
  const current = await readLead(ctx); scoped(caller, current);
  if (op && (op.kind !== "restart" || caller.role !== "admin" && caller.instance !== op.requester && !(caller.instance === op.nextInstance && current.piLead!.operationId === id)))
    throw new Error("Restart operation ownership mismatch");
  if (action === "lead-restart-status") {
    if (!op) return { operationId: id, phase: "missing" };
    checkOwner(ctx, op);
    if (op.phase === "done") return op.result;
    return advanceRestart(ctx, id, op);
  }
  const request = { sourceMessageId: text(args.sourceMessageId, "sourceMessageId") };
  if (op) { checkReplay(op, "restart", request); checkOwner(ctx, op); if (op.phase === "done") return op.result; }
  noPending(ctx, id);
  if (!op) {
    const source = ownerSource(ctx, current, request.sourceMessageId);
    if (ctx.operations.list().some(row => (row.metadata as Operation)?.kind === "restart" && (row.metadata as Operation).source?.id === source.id)) throw new Error("Owner source already consumed by another restart");
    // Prove the delivered source exists in this exact native session, without replaying it.
    const proof = await callPi<{ turnId?: string }>(current.pi!, "operation", { operationId: source.id, text: source.text });
    if (proof.turnId !== source.turnId) throw new Error("Restart exact native owner receipt mismatch");
    const fresh = await requireCurrent(ctx, epoch(current));
    if (fresh.revision !== current.revision || !isDeepStrictEqual(ctx.inbox.get(source.id), source)) throw new Error("Restart source changed during preparation");
    op = { kind: "restart", request, source, before: current, nextInstance: randomUUID(), requester: caller.role === "lead" ? caller.instance : undefined, phase: "prepared" };
    beginOp(ctx, id, op);
  }
  return advanceRestart(ctx, id, op);
}
async function advanceRestart(ctx: PiContext, id: string, initial: Operation): Promise<any> {
  let op = initial;
  checkOwner(ctx, op);
  const current = await readLead(ctx), original = epoch(op.before);
  if (op.phase === "target-ready") return finishReplacement(ctx, id, op, [], false);
  if (!matches(current, original) || !sameTarget(current.pi, op.before.pi) || !active(current)) throw new Error("Restart attachment ownership changed");
  if (["prepared", "waiting-idle"].includes(op.phase)) {
    await ctx.registry.update("lead", lane => {
      if (!matches(lane as Lead, original)) throw new Error("Restart source attachment changed");
      return { ...lane, dispatchBlocked: true, holdReason: "recovery", runtime: { ...lane.runtime!, held: true } };
    });
    const snap = await inspect(op.before.pi!);
    await requireCurrent(ctx, original);
    if (snap.state !== "idle") {
      op = { ...op, phase: "waiting-idle" }; saveOp(ctx, id, op);
      return { operationId: id, phase: op.phase, ...original };
    }
    checkOwner(ctx, op);
    await callPi(op.before.pi!, "hold");
    const held = await inspect(op.before.pi!);
    if (!held.held || held.state !== "idle") throw new Error("Restart requires exact idle held Pi host");
    await requireCurrent(ctx, original);
    checkOwner(ctx, op);
    op = { ...op, phase: "stop-pending" }; saveOp(ctx, id, op);
    await stopPi(op.before.pi!);
    op = { ...op, phase: "stopped" }; saveOp(ctx, id, op);
  }
  if (op.phase === "stop-pending") {
    // A lost stop acknowledgement is not proof that this host exited. Never
    // launch a second writer to the same native session on transport failure.
    const exited = await exitedPi(op.before.pi!).catch(() => undefined);
    if (exited !== true) return { operationId: id, phase: "stop-pending", uncertain: true,
      problem: exited === false ? "exit-unconfirmed" : "observation-unavailable", ...original };
    op = { ...op, phase: "stopped" }; saveOp(ctx, id, op);
  }
  if (op.phase === "start-pending") {
    const target = await findPi(ctx.cfg, op.launch!);
    if (!target) return { operationId: id, phase: "start-pending", uncertain: true,
      problem: "launch-outcome-unknown", launch: op.launch, ...original };
    op = { ...op, target, snapshot: await inspect(target), phase: "target-ready" }; saveOp(ctx, id, op);
    return finishReplacement(ctx, id, op, [], false);
  }
  if (op.phase === "stopped") {
    const old = op.before.pi!;
    const spec = launchArgs(ctx, { cwd: old.cwd, on: old.machine, model: op.before.model, effort: op.before.effort, sessionId: old.sessionId, sessionFile: old.sessionFile }, randomUUID());
    // Persist the exact launch identity before crossing the transport boundary.
    op = { ...op, phase: "start-pending", launch: spec }; saveOp(ctx, id, op);
    const target = await startPi(ctx.cfg, spec), snapshot = await inspect(target);
    if (target.instance !== spec.instance || target.machine !== old.machine || target.sessionId !== old.sessionId || target.sessionFile !== old.sessionFile ||
      target.cwd !== old.cwd || snapshot.model !== spec.model || snapshot.effort !== spec.effort) throw new Error("Restart replacement identity mismatch");
    op = { ...op, target, snapshot, phase: "target-ready" }; saveOp(ctx, id, op);
    return finishReplacement(ctx, id, op, [], false);
  }
  throw new Error("Invalid restart phase");
}

/** Cold restore observes only the recorded machine/host; it never guesses a local fallback. */
export async function restoreLead(ctx: PiContext): Promise<Lead | null> {
  const lane = await ctx.registry.read("lead") as Lead | null;
  if (!lane || !active(lane)) return lane;
  assertPi(lane);
  try {
    const snap = await inspect(lane.pi!);
    await requireCurrent(ctx, epoch(lane));
    if (["failed", "stopped"].includes(snap.state)) throw new Error("Recorded Pi host unavailable");
    return await ctx.registry.update("lead", current => {
      if (!matches(current as Lead, epoch(lane))) throw new Error("Lead attachment changed during restore");
      const pending = ctx.operations.list().some(row => row.id.startsWith("pi-lead:") && row.state !== "sent");
      return { ...current, ...(pending ? { dispatchBlocked: true, holdReason: "recovery" as const } : {}),
        runtime: { ...current.runtime!, held: pending || current.runtime!.held, state: pending || current.dispatchBlocked ? "recovering" : snap.state, activeTurnId: snap.activeTurnId, lastHeartbeatAt: now() } };
    }) as Lead;
  } catch {
    return await ctx.registry.update("lead", current => matches(current as Lead, epoch(lane)) ? { ...current, dispatchBlocked: true, holdReason: "recovery", runtime: { ...current.runtime!, held: true, state: "recovering" } } : current) as Lead;
  }
}

export async function handleLead(ctx: PiContext, action: string, args: any, caller: PiCaller): Promise<any> {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Lead arguments required");
  if (action === "lead-restart" || action === "lead-restart-status") return restart(ctx, action, args, caller);
  if (action === "lead-detach") {
    noPending(ctx);
    const before = await readLead(ctx); scoped(caller, before);
    if (args.instance !== before.runtime!.hostInstanceId || args.generation !== before.runtime!.generation) throw new Error("Detach expected attachment instance/generation mismatch");
    if (args.stop !== undefined && typeof args.stop !== "boolean") throw new Error("Detach stop must be boolean");
    if (args.stop && before.piLead!.borrowed) throw new Error("Borrowed Pi host stop prohibited; detach preserves the host");
    if (!active(before) && (!args.stop || before.piLead!.nativeStopped)) return { detached: true, ...epoch(before), lead: before };
    await ctx.registry.update("lead", lane => {
      if (!matches(lane as Lead, epoch(before)) || !sameTarget((lane as Lead).pi, before.pi)) throw new Error("Detach attachment changed");
      return { ...lane, dispatchBlocked: true, holdReason: "recovery", runtime: { ...lane.runtime!, held: true },
        piLead: { ...(lane as Lead).piLead!, detachedAt: now() } } as Lead;
    });
    if (args.stop) await stopPi(before.pi!);
    const lead = await ctx.registry.update("lead", lane => {
      if (!matches(lane as Lead, epoch(before))) throw new Error("Detach attachment changed");
      return { ...lane, piLead: { ...(lane as Lead).piLead!, nativeStopped: Boolean(args.stop) }, runtime: { ...lane.runtime!, state: "stopped" } } as Lead;
    });
    return { detached: true, ...epoch(before), lead };
  }
  operator(caller);
  if (action === "pi") return managed(ctx, args);
  if (action === "lead-attach" || action === "lead-activate") return attach(ctx, args);
  if (action === "lead-handoff-preview" || action === "lead-handoff") return handoff(ctx, action, args);
  throw new Error(`Unsupported Pi lead action: ${action}`);
}

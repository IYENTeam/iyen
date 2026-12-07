import { createHash, randomUUID } from "node:crypto";
import { realpathSync, mkdirSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { claimDone, closeLane, objectDone } from "../done-flow.ts";
import { pauseLane, resumeLane } from "../pause.ts";
import { LANE_KEY, type Lane, statusOf, withStatus } from "../registry.ts";
import { doneSyntaxErrors } from "../signals.ts";
import { canLaunch } from "../routing.ts";
import { hostSample } from "./common.ts";
import { handleCfLane, launchCfLane } from "./cf-lanes.ts";
import { callPi, exitedPi, inspectPiTerminal, machineRun, startPi, stopPi } from "./transport.ts";
import { workIdFor, workThreads } from "./threads.ts";
import type { PiCaller, PiContext, PiLaunch, PiTarget } from "./types.ts";

type Intent = { action: string; instance: string; result?: unknown; previousTarget?: PiTarget };
const now = () => new Date().toISOString();
const required = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${label} required`);
  return value;
};
// CLI and native controls can construct object keys in different orders.
const canonical = (value: any): string => JSON.stringify(value, (_key, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const targetOf = (lane: Lane): PiTarget => {
  const target = lane.pi;
  if (!target || lane.runtime?.kind !== "pi" || lane.runtime.backend !== "hc-pi" || target.key !== lane.key ||
    target.instance !== lane.runtime.hostInstanceId || target.sessionId !== lane.runtime.threadId ||
    target.cwd !== lane.cwd || target.machine !== lane.machine || (target.address !== lane.hcTerminal && !(lane.runtime.state === "stopped" && lane.hcTerminal === undefined)))
    throw new Error("Exact managed Pi binding required; reconcile target identity");
  return target;
};
const assertTarget = (target: PiTarget, spec: PiLaunch): void => {
  if (!target || target.key !== spec.key || target.instance !== spec.instance || target.cwd !== spec.cwd ||
    target.machine !== spec.on || !target.address || !target.sessionId || !target.sessionFile || !target.controlDir || !target.node ||
    spec.sessionId && target.sessionId !== spec.sessionId || spec.sessionFile && target.sessionFile !== spec.sessionFile)
    throw new Error("Pi launch target identity mismatch; outcome unknown");
};
const inspect = async (target: PiTarget): Promise<any> => {
  const snap = await callPi(target, "inspect");
  if (!snap || snap.key !== target.key || snap.instance !== target.instance || snap.cwd !== target.cwd ||
    snap.sessionId !== target.sessionId || snap.sessionFile !== target.sessionFile || snap.threadId && snap.threadId !== target.sessionId)
    throw new Error("Pi native session identity mismatch");
  return snap;
};
const machine = (ctx: PiContext, on?: string) => {
  if (on !== undefined) required(on, "machine");
  const cfg = on === undefined ? ctx.cfg.local : ctx.cfg.machines[on];
  if (!cfg) throw new Error(`Unknown Pi machine ${on}`);
  return cfg;
};
const pathExists = async (ctx: PiContext, on: string | undefined, path: string): Promise<boolean> => {
  const result = await machineRun(ctx.cfg, on, [machine(ctx, on).node, "-e",
    'try { if (!require("node:fs").statSync(process.argv[1]).isDirectory()) process.exit(4); } catch(e) { process.exit(e.code === "ENOENT" ? 3 : 4); }', path], { cwd: "/" });
  if (result.code === 3) return false;
  if (result.code !== 0) throw new Error(`Cannot verify target directory ${path}`);
  return true;
};
const git = async (ctx: PiContext, on: string | undefined, cwd: string, args: string[]) =>
  machineRun(ctx.cfg, on, ["git", "-C", cwd, ...args], { cwd });
const gitOk = async (ctx: PiContext, on: string | undefined, cwd: string, args: string[]): Promise<string> => {
  const r = await git(ctx, on, cwd, args);
  if (r.code !== 0) throw new Error(`Target git ${args[0]} failed; inspect repository before retry`);
  return r.out.trim();
};
const sha = (value: string): string => {
  if (!/^[0-9a-f]{40,64}$/.test(value)) throw new Error("Invalid target Git revision");
  return value;
};

async function authorize(ctx: PiContext, caller: PiCaller, action: string, key: string) {
  if (caller.role === "lane") {
    if (action !== "claim-done" || caller.key !== key || !caller.instance) throw new Error("Lane capability does not authorize this command");
    const lane = await ctx.registry.read(key);
    if (lane?.runtime?.hostInstanceId !== caller.instance) throw new Error("Stale lane capability");
  } else if (caller.role === "lead") {
    const lead = await ctx.registry.read("lead");
    if (caller.key !== "lead" || !caller.instance || !lead || statusOf(lead) === "closed" || lead.retirement ||
      lead.runtime?.kind !== "pi" || lead.runtime.hostInstanceId !== caller.instance || lead.dispatchBlocked || lead.runtime.held)
      throw new Error("Current unheld Pi lead capability required");
    if (!lead.pi || lead.pi.key !== "lead" || lead.pi.sessionId !== lead.runtime.threadId ||
      lead.pi.cwd !== lead.cwd || lead.pi.machine !== lead.machine) throw new Error("Current Pi lead target required");
  } else if (caller.role !== "admin") throw new Error("Operator or scoped Pi capability required");
  if (!LANE_KEY.test(key) || key === "lead") throw new Error("Lane lifecycle cannot manage the lead");
  const lane = await ctx.registry.read(key);
  if (lane?.role === "lead") throw new Error("Lane lifecycle cannot manage the lead");
  if (lane?.retirement && action !== "retire" && action !== "close") throw new Error("Retired lane cannot accept new work; use a new key");
}

async function operation(ctx: PiContext, action: string, args: any, work: (intent: Intent) => Promise<any>) {
  const id = required(args.operationId, "Stable operationId");
  const existing = ctx.operations.get(id);
  const meta: Intent = existing?.metadata as Intent ?? { action, instance: randomUUID() };
  const row = ctx.operations.put({ id, target: args.key, text: canonical({ action, args }), state: "queued", at: now(), metadata: meta });
  if (meta.action !== action || !meta.instance) throw new Error("Operation intent is invalid");
  if (row.state === "sent") {
    if (meta.result === undefined) throw new Error("Operation receipt missing; inspect status");
    return meta.result;
  }
  if (row.state !== "queued") throw new Error("Operation outcome unknown; reconcile, do not replay");
  if (action === "launch") {
    machine(ctx, args.on);
    const verdict = canLaunch(await hostSample(ctx, args.on), ctx.cfg.common.guard);
    // Admission is read-only. Preserve this exact intent and instance for a
    // later retry, before any lane, brief, worktree or terminal is created.
    if (!verdict.ok) return { queued: true, retryable: true, operationId: id, reasons: verdict.reasons };
  }
  ctx.operations.mark(id, { state: "sending" });
  try {
    const result = await work(meta);
    const confirmed = !result?.startup?.startsWith("STARTUP_UNCONFIRMED");
    ctx.operations.mark(id, { state: confirmed ? "sent" : "unknown", metadata: { ...meta, result } });
    return result;
  } catch (error) {
    ctx.operations.mark(id, { state: "unknown" });
    throw error;
  }
}

async function validateNew(ctx: PiContext, args: any): Promise<{ original: string; text: string }> {
  if (args.role !== undefined && args.role !== "lane") throw new Error("Lane launch cannot create a lead");
  if (await ctx.registry.read(args.key)) throw new Error(`Lane ${args.key} already exists`);
  required(args.title, "title"); required(args.model, "Explicit model"); required(args.effort, "Explicit effort");
  if (args.model.startsWith("-") || args.effort.startsWith("-")) throw new Error("Invalid model or effort");
  const errors = doneSyntaxErrors(required(args.done, "Done line"));
  if (errors.length) throw new Error(`Done line is not checkable: ${errors.join("; ")}`);
  machine(ctx, args.on);
  // A remote cwd is a target path, never resolved against the operator's checkout.
  if (args.on !== undefined && (!args.cwd || !posix.isAbsolute(args.cwd))) throw new Error("Remote launch requires explicit absolute cwd");
  const original = args.on === undefined ? realpathSync(resolve(args.cwd ?? ctx.cfg.common.defaultCwd)) : posix.normalize(args.cwd);
  const text = args.briefText !== undefined ? required(args.briefText, "Brief text") : await Bun.file(required(args.brief, "Operator-local brief file")).text();
  if (!await pathExists(ctx, args.on, original)) throw new Error("Target cwd does not exist");
  return { original, text };
}

async function bind(ctx: PiContext, lane: Lane, target: PiTarget, spec: PiLaunch): Promise<Lane> {
  assertTarget(target, spec);
  const snap = await inspect(target);
  if (snap.model !== spec.model || snap.effort !== spec.effort || !["idle", "running", "waiting_approval", "waiting_input"].includes(snap.state))
    throw new Error("Pi native launch profile or readiness unconfirmed");
  return ctx.registry.update(lane.key, current => ({ ...current, pi: target, machine: target.machine, cwd: target.cwd,
    hcTerminal: target.address, pane: undefined, tab: undefined,
    runtime: { kind: "pi", backend: "hc-pi", hostInstanceId: target.instance, generation: current.runtime?.generation ?? 1,
      threadId: target.sessionId, state: snap.state, held: snap.held ?? false, binaryVersion: "pi", model: snap.model, effort: snap.effort } }));
}
const briefText = (lane: Lane, text: string) => `${text}\n\n## Iyen Pi lane contract\nKey: ${lane.key}\nDone = ${lane.done}\nModel: ${lane.model}; effort: ${lane.effort}\nUse scoped Iyen controls for reports, checkpoints and claim-done. Stay within this lane. Report to the lead; do not send messenger messages or spawn unregistered agents. After recovery, reconcile files, checks and uncertain operations before continuing. Never replay an uncertain side effect. Preserve worktrees until verified cleanup.\n`;

export const MATERIAL_QUESTION = "이 작업에 쓸 원본 자료를 알려 주세요. 파일이나 폴더 위치, 촬영일(예: 12/4 촬영분)을 적어 주시면 바로 시작할게요.";
const MATERIAL_REASK_MS = 4 * 3_600_000;
const MEDIA = ["video", "file"];

/**
 * Work on source material (video, files) cannot start without naming it. With no
 * material, no lane, brief, worktree or terminal is created: the work waits for
 * the owner and the lead's question is posted in the original thread.
 */
async function requireMaterial(ctx: PiContext, args: any, caller: PiCaller) {
  if (args.media === undefined) return undefined;
  if (!MEDIA.includes(args.media)) throw new Error(`--media must be one of ${MEDIA.join(", ")}`);
  const id = workIdFor(args);
  if (!id) throw new Error("A media lane needs --thread (or --work) so the owner can be asked for material");
  if (Array.isArray(args.material) && args.material.some((m: unknown) => typeof m === "string" && m.trim())) return undefined;
  const work = await workThreads(ctx).ask({ verb: "wait", id, title: args.title, wait: "info:material", nextAsk: Date.now() + MATERIAL_REASK_MS, text: MATERIAL_QUESTION },
    { role: caller.role === "lead" ? "lead" : "admin" });
  return { refused: true, code: 5, reason: "Target material required; no lane was created and the owner was asked in the thread", work };
}

async function bindWork(ctx: PiContext, id: string | undefined, key: string, address: string): Promise<unknown> {
  if (!id) return undefined;
  try { return await workThreads(ctx).attachLane(id, key, address); }
  catch (error) { return { unbound: error instanceof Error ? error.message : String(error) }; }
}

/** The record leaves a lane terminal before it is stopped; the monitor restores it if hc was unreachable here. */
async function releaseWork(ctx: PiContext, key: string) {
  try { return await workThreads(ctx).detachLane(key); }
  catch (error) { console.error(`Iyen threads: record of ${key} not moved before stop: ${error instanceof Error ? error.message : String(error)}`); return undefined; }
}

async function launch(ctx: PiContext, args: any, intent: Intent) {
  const { original, text: briefSource } = await validateNew(ctx, args);
  const materials = (args.material ?? []).filter((m: unknown): m is string => typeof m === "string" && Boolean(m.trim()));
  const text = materials.length ? `${briefSource}\n\n## Target material\n${materials.map((m: string) => `- ${m}`).join("\n")}\n` : briefSource;
  const cwd = args.worktree ? (args.on === undefined ? join(original, ".iyen-worktrees", args.key) : posix.join(original, ".iyen-worktrees", args.key)) : original;
  const baseSha = args.worktree ? sha(await gitOk(ctx, args.on, original, ["rev-parse", "HEAD"])) : undefined;
  const brief = join(ctx.cfg.common.stateDir, "briefs", `${args.key}.md`);
  let lane: Lane = { key: args.key, title: args.title, thread: args.thread ?? "none", role: "lane", brief, done: args.done,
    cwd, repository: original, machine: args.on, baseSha, worktrees: [], model: args.model, effort: args.effort,
    status: "working", cycle: 1, openedAt: now(), dispatchBlocked: true, holdReason: "recovery",
    runtime: { kind: "pi", backend: "hc-pi", state: "starting", hostInstanceId: intent.instance, generation: 1, binaryVersion: "pi" } };
  mkdirSync(join(ctx.cfg.common.stateDir, "briefs"), { recursive: true, mode: 0o700 });
  const prompt = briefText(lane, text);
  await Bun.write(brief, prompt);
  // Durable identity precedes Git mutations and terminal/process spawn. A path
  // becomes owned only after Git confirms its creation; a failed add must never
  // authorize cleanup of somebody else's existing directory or worktree.
  await ctx.registry.write(lane);
  if (args.worktree) {
    await gitOk(ctx, args.on, original, ["worktree", "add", "-b", `iyen/${args.key}-${intent.instance}`, cwd, baseSha!]);
    lane = await ctx.registry.update(lane.key, current => ({ ...current, worktrees: [cwd] }));
  }
  const spec: PiLaunch = { key: args.key, instance: intent.instance, cwd, on: args.on, model: args.model, effort: args.effort, role: "lane" };
  const target = await startPi(ctx.cfg, spec);
  // Retain the returned target even if the next read-only handshake fails.
  assertTarget(target, spec);
  lane = await ctx.registry.update(lane.key, current => ({ ...current, pi: target, hcTerminal: target.address,
    runtime: { ...current.runtime!, threadId: target.sessionId } }));
  lane = await bind(ctx, lane, target, spec);
  const work = await bindWork(ctx, workIdFor(args), lane.key, target.address);
  lane = await ctx.registry.update(lane.key, current => ({ ...current, dispatchBlocked: false, holdReason: undefined }));
  try {
    const receipt = await ctx.input(lane.key, prompt, `launch:${args.operationId}`);
    required(receipt?.turnId, "Native input receipt");
    return { lane: await ctx.registry.read(lane.key), startup: `STARTUP_OK ${lane.key} ${target.sessionId}`, turnId: receipt.turnId, ...(work ? { work } : {}) };
  } catch {
    await ctx.registry.update(lane.key, current => ({ ...current, dispatchBlocked: true, holdReason: "recovery" }));
    return { lane: await ctx.registry.read(lane.key), startup: `STARTUP_UNCONFIRMED ${lane.key}: initial input outcome unknown`, ...(work ? { work } : {}) };
  }
}

async function adopt(ctx: PiContext, args: any) {
  const sessionId = required(args.sessionId ?? args.threadId, "Exact Pi session ID");
  if (args.transferConfirmed !== true || args.worktree) throw new Error("Adopt requires confirmed exclusive transfer and existing cwd");
  const target = await inspectPiTerminal(ctx.cfg, required(args.address ?? args.pane, "Exact Pi terminal address"));
  const snapshot = await inspect(target);
  args = { ...args, on: args.on ?? target.machine, cwd: args.cwd ?? target.cwd,
    model: args.model ?? snapshot.model, effort: args.effort ?? snapshot.effort };
  const { original } = await validateNew(ctx, args);
  const spec: PiLaunch = { key: args.key, instance: target.instance, cwd: original, on: args.on, model: args.model, effort: args.effort, role: "lane", sessionId };
  assertTarget(target, spec);
  for (const other of await ctx.registry.list()) {
    if (other.pi?.machine === target.machine && (other.pi?.address === target.address || other.pi?.sessionFile === target.sessionFile))
      throw new Error("Pi terminal or session already registered");
  }
  const lane: Lane = { key: args.key, role: "lane", title: args.title, thread: args.thread ?? "none", brief: args.brief, done: args.done,
    cwd: original, repository: original, model: args.model, effort: args.effort, machine: args.on, status: "working", cycle: 1, openedAt: now(),
    dispatchBlocked: true, holdReason: "recovery", pi: target, hcTerminal: target.address,
    runtime: { kind: "pi", backend: "hc-pi", hostInstanceId: target.instance, threadId: target.sessionId, generation: 1, state: "recovering", binaryVersion: "pi" } };
  await ctx.registry.write(lane);
  const bound = await bind(ctx, lane, target, spec);
  const paused = await pauseLane(ctx.flow(bound), bound, "Exclusive Pi adoption; awaiting explicit resume");
  return { ...paused, adopted: paused.code === 0 };
}

async function restoreCwd(ctx: PiContext, lane: Lane) {
  const cwd = required(lane.cwd, "Recorded cwd");
  if (await pathExists(ctx, lane.machine, cwd)) return;
  const ref = lane.resumeRefs?.[cwd];
  const saved = ref && { sha: ref.sha.trim(), branch: ref.branch?.trim() };
  if (!saved || !lane.repository || !lane.worktrees?.includes(cwd)) throw new Error("Missing cwd has no owned resume point");
  sha(saved.sha);
  if (saved.branch) {
    const branch = await git(ctx, lane.machine, lane.repository, ["rev-parse", "--verify", "--quiet", `refs/heads/${saved.branch}^{commit}`]);
    if (branch.code !== 0 && branch.code !== 1) throw new Error("Target branch state unreadable");
    if (branch.code === 0) {
      if (branch.out.trim() !== saved.sha) throw new Error("Saved branch moved; reconcile worktree before recovery");
      await gitOk(ctx, lane.machine, lane.repository, ["worktree", "add", cwd, saved.branch]);
      return;
    }
  }
  await gitOk(ctx, lane.machine, lane.repository, ["worktree", "add", "--detach", cwd, saved.sha]);
}

async function recover(ctx: PiContext, action: string, args: any, intent: Intent) {
  let lane = (await ctx.registry.read(args.key))!;
  if (!lane) throw new Error(`Unknown lane ${args.key}`);
  if (action === "reopen" ? statusOf(lane) !== "closed" : statusOf(lane) === "closed") throw new Error(action === "reopen" ? "Lane is not closed" : "Use reopen for closed lanes");
  if (lane.cleanupFence && action !== "reopen") throw new Error("Completion cleanup owns this lane");
  const old = targetOf(lane);
  if (args.on !== undefined && args.on !== old.machine || args.cwd !== undefined && args.cwd !== old.cwd ||
    args.threadId && args.threadId !== old.sessionId || args.sessionId && args.sessionId !== old.sessionId)
    throw new Error("Recovery cannot replace recorded target scope");
  if (args.newSession && (args.newSession !== true || typeof args.handoff !== "string" || !args.handoff.trim())) throw new Error("New session requires explicit handoff");
  const protectedHold = statusOf(lane) === "paused" || lane.holdReason === "owner-pause" || statusOf(lane) === "done-claimed";
  if (protectedHold && (args.text || args.newSession)) throw new Error("Held recovery cannot dispatch input; reconcile or explicitly resume first");
  if (args.text !== undefined) required(args.text, "Recovery text");
  intent.previousTarget = old;
  ctx.operations.mark(args.operationId, { metadata: intent });
  lane = await ctx.registry.update(lane.key, current => ({ ...current, dispatchBlocked: true, holdReason: current.holdReason ?? "recovery" }));
  const work = await releaseWork(ctx, lane.key);
  // A transport failure never establishes absence. Only a confirmed stop permits a replacement.
  if (action !== "reopen" && lane.runtime?.state !== "stopped") {
    await stopPi(old);
    // Preserve confirmed shutdown even if later worktree restoration fails.
    lane = await ctx.registry.update(lane.key, current => ({ ...current, runtime: { ...current.runtime!, state: "stopped", held: true } }));
  } else if (action === "reopen" && lane.runtime?.state !== "stopped") throw new Error("Closed Pi runtime lacks confirmed stop evidence");
  await restoreCwd(ctx, lane);
  const spec: PiLaunch = { key: lane.key, instance: intent.instance, cwd: old.cwd, on: old.machine,
    model: required(lane.model, "Recorded model"), effort: required(lane.effort, "Recorded effort"), role: "lane",
    ...(!args.newSession ? { sessionId: old.sessionId, sessionFile: old.sessionFile } : {}) };
  const previous = lane.runtime!;
  lane = await ctx.registry.update(lane.key, current => ({ ...current, runtimeHistory: [...(current.runtimeHistory ?? []), previous],
    runtime: { ...previous, state: "starting", hostInstanceId: intent.instance, generation: previous.generation + 1, activeTurnId: undefined }, pi: undefined, hcTerminal: undefined }));
  const target = await startPi(ctx.cfg, spec);
  assertTarget(target, spec);
  lane = await ctx.registry.update(lane.key, current => ({ ...current, pi: target, hcTerminal: target.address,
    runtime: { ...current.runtime!, threadId: target.sessionId } }));
  lane = await bind(ctx, lane, target, spec);
  await bindWork(ctx, work?.id, lane.key, target.address);
  if (protectedHold) await callPi(target, "hold");
  lane = await ctx.registry.update(lane.key, current => action === "reopen"
    ? withStatus(current, "working", "Reopened", now(), { cycle: (current.cycle ?? 1) + 1, closedAt: undefined, claim: undefined,
      objection: undefined, cleanupFence: undefined, pausedFrom: undefined, pausedContinuation: undefined, dispatchBlocked: false, holdReason: undefined })
    : { ...current, dispatchBlocked: protectedHold, holdReason: protectedHold ? current.holdReason : undefined });
  const text = args.newSession ? `Continue from preserved Pi session ${old.sessionId}.\n${args.handoff}\nReconcile uncertain side effects before continuing; do not replay old work.` : args.text;
  if (text) {
    try { required((await ctx.input(lane.key, text, `recovery:${args.operationId}`))?.turnId, "Native input receipt"); }
    catch (error) {
      await ctx.registry.update(lane.key, current => ({ ...current, dispatchBlocked: true, holdReason: "recovery" }));
      throw error;
    }
  }
  return { recovering: true, key: lane.key, lane: await ctx.registry.read(lane.key), sessionId: target.sessionId };
}

async function retire(ctx: PiContext, args: any) {
  let lane = (await ctx.registry.read(args.key))!;
  if (!lane) throw new Error(`Unknown lane ${args.key}`);
  const target = targetOf(lane);
  const evidence = required(args.evidence, "Retirement evidence");
  const id = required(args.operationId, "Stable operationId");
  if (args.expectedInstance !== target.instance || args.expectedGeneration !== lane.runtime!.generation ||
    args.expectedTerminalId !== target.address) throw new Error("Exact Pi retirement instance, generation and terminal required");
  if (lane.claim || lane.cleanupFence || statusOf(lane) === "paused" || lane.holdReason === "owner-pause") throw new Error("Held or completing lane cannot retire");
  const payloadHash = digest(args);
  if (lane.retirement) {
    if (lane.retirement.operationId !== id || lane.retirement.payloadHash !== payloadHash) throw new Error("Retirement payload changed");
    if (lane.retirement.phase === "closed") return { retired: true, key: lane.key, filesPreserved: true, runtimeStop: "confirmed" };
    // Only read-only native evidence may reconcile an uncertain stop. Never send it twice.
    if (!await exitedPi(target) && (await inspect(target)).state !== "stopped") throw new Error("Retirement stop outcome unknown; no replay");
  } else {
    if (statusOf(lane) === "closed") throw new Error("Lane already closed");
    lane = await ctx.registry.update(lane.key, current => ({ ...current, dispatchBlocked: true, holdReason: "recovery",
      retirement: { operationId: id, evidence, payloadHash, scopeHash: digest(target), requestedAt: now(), phase: "stop-attempted", runtimeStop: "unknown" } }));
    await releaseWork(ctx, lane.key);
    await stopPi(target);
  }
  await ctx.registry.update(lane.key, current => withStatus(current, "closed", `Retired: ${evidence}`, now(), {
    closedAt: now(), dispatchBlocked: true, runtime: { ...current.runtime!, state: "stopped", held: true },
    retirement: { ...current.retirement!, phase: "closed", runtimeStop: "confirmed", closedAt: now() } }));
  return { retired: true, key: lane.key, filesPreserved: true, runtimeStop: "confirmed" };
}

export async function handleLanes(ctx: PiContext, action: string, args: any, caller: PiCaller): Promise<any> {
  args = { ...args, key: args?.key ?? caller.key };
  const key = required(args.key, "Lane key");
  await authorize(ctx, caller, action, key);
  if (args.newSession && caller.role !== "admin") throw new Error("New-session recovery requires operator");
  if (action === "launch") {
    const refused = await requireMaterial(ctx, args, caller);
    if (refused) return refused;
  }
  if (action === "launch" && args.kind !== undefined && args.kind !== "hc") {
    if (args.kind !== "cf") throw new Error("Lane kind must be hc or cf");
    return launchCfLane(ctx, args);
  }
  if (action === "launch" || action === "adopt" || action === "recover" || action === "reopen")
    return operation(ctx, action, args, intent => action === "launch" ? launch(ctx, args, intent) : action === "adopt" ? adopt(ctx, args) : recover(ctx, action, args, intent));
  if (action === "retire") return retire(ctx, args);
  const lane = await ctx.registry.read(key);
  if (!lane) throw new Error(`Unknown lane ${key}`);
  if (lane.kind === "cf") return handleCfLane(ctx, action, args, lane);
  targetOf(lane);
  const deps = ctx.flow(lane);
  if (action === "pause") return pauseLane(deps, lane, args.note ?? "Owner requested pause");
  if (action === "resume") {
    if (["working", "not-done"].includes(statusOf(lane)) && !lane.dispatchBlocked && !lane.holdReason)
      return { lane, lines: [`RESUMED ${key} already`], code: 0 };
    return resumeLane(deps, lane, args.note ?? "Owner requested resume");
  }
  if (action === "claim-done") return claimDone(deps, lane, required(args.evidence, "Evidence"));
  if (action === "object-done") {
    if (!Array.isArray(args.reasons) || !args.reasons.length) throw new Error("Reasons required");
    args.reasons.forEach((reason: unknown) => required(reason, "Objection reason"));
    if (statusOf(lane) === "not-done" && canonical(lane.objection?.reasons) === canonical(args.reasons)) return `LANE_NOT_DONE ${key} ${args.reasons.join("; ")}`;
    return objectDone(deps, lane, args.reasons);
  }
  if (action === "close") return closeLane(deps, lane, args.note ?? "Closed by lead");
  throw new Error(`Unsupported Pi lane action ${action}`);
}

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { claimDone, closeLane, objectDone, type FlowDeps } from "../done-flow.ts";
import { LANE_KEY, statusOf, type Lane } from "../registry.ts";
import { reportKinds, type WorkerReport } from "../reports.ts";
import type { RuntimeControl, RuntimeSnapshot } from "../runtime/types.ts";
import { doneSyntaxErrors } from "../signals.ts";
import { handleCommon } from "./common.ts";
import { handleThread, workIdFor } from "./threads.ts";
import type { PiCaller, PiContext } from "./types.ts";

// The lead only makes outbound calls to the Worker. No listener is opened on this machine.
export type CfClient = { endpoint: string; token: string };
export type Deliver = (report: WorkerReport) => Promise<void>;
type RunView = { run_id: string; status: string; last_seq: number; more: boolean;
  events: { seq: number; kind: WorkerReport["kind"]; summary: string; evidence_refs: string[] }[] };

const required = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} required`);
  return value;
};

/** Work state changes go through #69's transition command; a cf lane holds only the lane role. */
async function transition(ctx: PiContext, caller: PiCaller, req: Record<string, unknown>): Promise<void> {
  const result = await handleThread(ctx, "thread", req, caller);
  if (result?.refused && caller.role !== "lane") throw new Error(`Work ${req.id} refused ${req.verb}: ${result.reason}`);
}
const laneTransition = (kind: WorkerReport["kind"], lane: Lane, ref: string): Record<string, unknown> | undefined =>
  kind === "milestone" ? { verb: "progress", note: ref } :
  kind === "blocker" ? { verb: "block", block: "external" } :
  kind === "done" ? { verb: "propose", evidence: lane.done } : undefined;

export function cfClient(ctx: PiContext): CfClient {
  const cf = ctx.cfg.common.cloudflare;
  if (!cf) throw new Error("cf lanes need cloudflare.endpoint and cloudflare.tokenEnv in the config");
  const token = process.env[cf.tokenEnv];
  if (!token) throw new Error(`cf lead token variable ${cf.tokenEnv} is not set`);
  return { endpoint: cf.endpoint.replace(/\/+$/, ""), token };
}

async function api(client: CfClient, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${client.endpoint}${path}`, {
    method, headers: { authorization: `Bearer ${client.token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const cfLane = (lane: Lane | null, key: string): Lane & { cf: NonNullable<Lane["cf"]> } => {
  if (!lane || lane.kind !== "cf" || !lane.cf) throw new Error(`Lane ${key} is not a cf lane`);
  return lane as Lane & { cf: NonNullable<Lane["cf"]> };
};

async function ensureRun(ctx: PiContext, client: CfClient, key: string): Promise<Lane> {
  const lane = cfLane(await ctx.registry.read(key), key);
  if (lane.cf.runId) return lane;
  const { status, data } = await api(client, "POST", "/runs", {
    launch_id: lane.cf.launchId, lane_id: lane.key, brief: await Bun.file(lane.brief).text(),
    done_conditions: [lane.done], reply_to: `dori:lead/${lane.key}`, allowed_tools: lane.cf.allowedTools,
  });
  if ((status !== 202 && status !== 200) || typeof data?.run_id !== "string")
    throw new Error(`cf run creation for ${key} failed (HTTP ${status}${data?.error ? `: ${data.error}` : ""}); retry launch with the same key`);
  return ctx.registry.update(key, current => ({ ...current, cf: { ...cfLane(current, key).cf, runId: data.run_id, runStatus: data.status } }));
}

export async function launchCfLane(ctx: PiContext, args: any) {
  const key = required(args.key, "Lane key"), title = required(args.title, "title"), done = required(args.done, "Done line");
  if (!LANE_KEY.test(key) || key === "lead") throw new Error("Invalid lane key");
  const errors = doneSyntaxErrors(done);
  if (errors.length) throw new Error(`Done line is not checkable: ${errors.join("; ")}`);
  const allowedTools: string[] = args.allowedTools ?? [];
  if (!Array.isArray(allowedTools) || allowedTools.some(tool => typeof tool !== "string" || !tool.trim())) throw new Error("allowed tools must be names");
  const brief = args.briefText !== undefined ? required(args.briefText, "Brief text") : await Bun.file(required(args.brief, "Brief file")).text();
  const client = cfClient(ctx);
  const work = workIdFor(args);
  const existing = await ctx.registry.read(key);
  if (existing) {
    const lane = cfLane(existing, key);
    if (statusOf(lane) === "closed" || lane.title !== title || lane.done !== done || await Bun.file(lane.brief).text() !== brief ||
      JSON.stringify(lane.cf.allowedTools) !== JSON.stringify(allowedTools) || lane.cf.work !== work) throw new Error(`Lane ${key} already exists`);
  } else {
    if (work) await transition(ctx, { role: "admin" }, { verb: "take", id: work, title, owner: `lane:${key}` });
    const path = join(ctx.cfg.common.stateDir, "briefs", `${key}.md`);
    mkdirSync(join(ctx.cfg.common.stateDir, "briefs"), { recursive: true, mode: 0o700 });
    await Bun.write(path, brief);
    // The registry intent precedes the create call, so a lost response is retried under the same launch_id.
    await ctx.registry.write({ key, kind: "cf", title, thread: args.thread ?? "none", role: "lane", brief: path, done,
      status: "working", cycle: 1, openedAt: new Date().toISOString(), cf: { launchId: `${key}#1`, allowedTools, lastReportSeq: 0, ...(work ? { work } : {}) } });
  }
  const lane = await ensureRun(ctx, client, key);
  return { lane, startup: `STARTUP_OK ${key} cf:${lane.cf!.runId}` };
}

async function view(client: CfClient, lane: Lane): Promise<RunView> {
  const { cf } = cfLane(lane, lane.key);
  const { status, data } = await api(client, "GET", `/runs/${cf.runId}?after_seq=${cf.lastReportSeq}`);
  if (status !== 200) throw new Error(`cf run ${cf.runId} poll failed (HTTP ${status})`);
  return data as RunView;
}

const snapshot = (lane: Lane, status: string): RuntimeSnapshot => ({
  threadId: lane.cf?.runId ?? "", goal: null, held: true,
  state: status === "queued" || status === "running" ? "running" : status === "waiting" ? "waiting_input" : status === "cancelled" ? "stopped" : "idle",
});
function cfRuntime(ctx: PiContext, client: CfClient): RuntimeControl {
  const inspect = async (key: string) => { const lane = cfLane(await ctx.registry.read(key), key); return snapshot(lane, (await view(client, lane)).status); };
  return {
    inspect, hold: inspect, release: inspect,
    input: async () => { throw new Error("cf lanes accept no input in v1; launch a new run"); },
    stop: async key => {
      const lane = cfLane(await ctx.registry.read(key), key);
      if (!lane.cf.runId) return;
      const { status, data } = await api(client, "POST", `/runs/${lane.cf.runId}/cancel`);
      if (status !== 200) throw new Error(`cf run cancel unconfirmed (HTTP ${status})`);
      await ctx.registry.update(key, current => ({ ...current, cf: { ...cfLane(current, key).cf, runStatus: data.status } }));
    },
  };
}
export const cfFlow = (ctx: PiContext, lane: Lane, client = cfClient(ctx)): FlowDeps => ({ ...ctx.flow(lane), runtime: cfRuntime(ctx, client) });

/** The same delivery the scoped `report` command uses, so #69 reads cf reports like any other lane report. */
export const leadDelivery = (ctx: PiContext): Deliver => async report => { await handleCommon(ctx, "report", report, { role: "admin" }); };

/**
 * Delivers every event after lastReportSeq in order. Each report is delivered before its
 * sequence is saved; a redelivery after a crash carries the same event ID and is deduplicated.
 */
export async function pollCfLane(ctx: PiContext, key: string, deliver: Deliver, client = cfClient(ctx)): Promise<number> {
  let lane = await ctx.registry.read(key);
  if (!lane || lane.kind !== "cf" || statusOf(lane) === "closed") return 0;
  lane = await ensureRun(ctx, client, key);
  let delivered = 0;
  for (;;) {
    const run = await view(client, lane);
    for (const event of run.events) {
      const { cf } = cfLane(lane, key);
      if (event.seq <= cf.lastReportSeq) continue;
      if (!Number.isSafeInteger(event.seq) || !reportKinds.includes(event.kind)) throw new Error(`cf run ${cf.runId} sent an invalid event`);
      const text = event.evidence_refs.length ? `${event.summary} (evidence: ${event.evidence_refs.join(", ")})` : event.summary;
      await deliver({ key, kind: event.kind, text, eventId: `cf:${cf.runId}:${event.seq}` });
      const change = cf.work && laneTransition(event.kind, lane, `cf:${cf.runId!.slice(0, 12)}:${event.seq}`);
      if (change) await transition(ctx, { role: "lane", key }, { ...change, id: cf.work });
      // A done event is a completion claim. The lead verifies the Done signals and closes explicitly.
      if (event.kind === "done" && ["working", "not-done", "done-claimed"].includes(statusOf(lane)))
        await claimDone(cfFlow(ctx, lane, client), lane, `cf run ${cf.runId} seq ${event.seq}: ${text}`);
      lane = await ctx.registry.update(key, current => {
        const saved = cfLane(current, key).cf;
        return { ...current, cf: { ...saved, lastReportSeq: Math.max(saved.lastReportSeq, event.seq), runStatus: run.status } };
      });
      delivered++;
    }
    if (!run.more) break;
  }
  return delivered;
}

export async function pollCfLanes(ctx: PiContext, deliver: Deliver = leadDelivery(ctx)): Promise<void> {
  const failed: string[] = [];
  for (const lane of await ctx.registry.open()) {
    if (lane.kind !== "cf") continue;
    try { await pollCfLane(ctx, lane.key, deliver); } catch { failed.push(lane.key); }
  }
  if (failed.length) throw new Error(`cf poll incomplete: ${failed.join(", ")}`);
}

export async function handleCfLane(ctx: PiContext, action: string, args: any, lane: Lane) {
  const deps = cfFlow(ctx, lane);
  if (action === "claim-done") return claimDone(deps, lane, required(args.evidence, "Evidence"));
  if (action === "object-done") {
    if (!Array.isArray(args.reasons) || !args.reasons.length) throw new Error("Reasons required");
    args.reasons.forEach((reason: unknown) => required(reason, "Objection reason"));
    return objectDone(deps, lane, args.reasons);
  }
  if (action === "close") return closeLane(deps, lane, args.note ?? "Closed by lead");
  throw new Error(`cf lanes support claim-done, object-done and close; ${action} is not available`);
}

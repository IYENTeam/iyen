import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Mail } from "../mailbox.ts";
import { SerialQueue } from "../journal.ts";
import { reportKinds } from "../reports.ts";
import { statusOf, type Lane } from "../registry.ts";
import { inspectPiTarget, piTarget } from "./common.ts";
import { callPi } from "./transport.ts";
import { isPiInputDeferred, type PiContext } from "./types.ts";

// One bounded native user entry, with the original inbox rows retained as provenance.
export const REPORT_BATCH_ROWS = 64;
export const REPORT_BATCH_BYTES = 64 * 1024;
const queues = new WeakMap<PiContext, SerialQueue>();
const serial = (ctx: PiContext) => { let q = queues.get(ctx); if (!q) { q = new SerialQueue(); queues.set(ctx, q); } return q; };
const meta = (row: Mail): any => row.metadata ?? {};
export function isInternalPiReport(row: Mail): boolean {
  const m = meta(row);
  return row.target === "lead" && !row.source && !row.sourceMessageId && !row.ownerUser && !row.abandonment &&
    m.type === "worker-report" && typeof m.key === "string" && typeof m.eventId === "string" &&
    reportKinds.includes(m.kind) && typeof m.text === "string" && Boolean(m.text.trim()) &&
    row.id === `report:${m.key}:${m.eventId}` && row.text === `[REPORT] ${m.key} | ${m.kind} | ${m.text}`;
}
function current(row: Mail, lane: Lane): boolean {
  return row.attachmentInstance === lane.runtime?.hostInstanceId && meta(row).piGeneration === lane.runtime?.generation &&
    isDeepStrictEqual(meta(row).piTarget, lane.pi) && !lane.piLead?.excludedInboxIds?.includes(row.id);
}
function open(lane: Lane | null | undefined): lane is Lane {
  return Boolean(lane?.role === "lead" && lane.pi && lane.runtime && lane.runtime.state !== "stopped" &&
    statusOf(lane) !== "closed" && !lane.piLead?.detachedAt && !lane.retirement && !lane.cleanupFence);
}
const batchKind = "native-report-batch";
async function deliverBatch(ctx: PiContext, id: string, snapshot?: any): Promise<void> {
  let batch = ctx.operations.get(id);
  if (!batch || batch.state === "abandoned" || batch.abandonment || meta(batch).type !== batchKind) throw Error("Unknown Pi report batch");
  const lane = await ctx.registry.read("lead");
  if (!open(lane) || !current(batch, lane)) throw Error("Pi report batch epoch changed; never replay");
  const target = piTarget(lane), members: { id: string; text: string }[] = meta(batch).members;
  const rows = () => members.map(member => {
    const row = ctx.inbox.get(member.id);
    if (!row || !isInternalPiReport(row) || !current(row, lane) || row.text !== member.text ||
        row.state === "abandoned" || row.abandonment || meta(row).piReportBatch && meta(row).piReportBatch !== id) throw Error("Pi report batch provenance changed");
    if (row.state !== "queued" && meta(row).piReportBatch !== id ||
        row.state === "sent" && (batch!.state !== "sent" || row.turnId !== batch!.turnId)) throw Error("Pi report already dispatched outside this batch");
    return row;
  });
  const verify = async () => {
    const latest = await ctx.registry.read("lead");
    const saved = ctx.operations.get(id);
    if (!saved || saved.state === "abandoned" || saved.abandonment || saved.text !== batch!.text ||
        !isDeepStrictEqual(saved.metadata, batch!.metadata)) throw Error("Pi report batch changed or abandoned; never replay");
    if (!open(latest) || !current(batch!, latest)) throw Error("Pi report batch epoch changed; never replay");
    // Includes newly excluded rows, even if the target itself did not change.
    if (members.some(member => latest.piLead?.excludedInboxIds?.includes(member.id))) throw Error("Pi report batch member excluded");
    rows(); return latest;
  };
  rows();
  if (batch.state !== "sent") {
    if (batch.state === "queued") {
      const snap = snapshot ?? await inspectPiTarget(ctx, lane);
      if (snap.native !== true || lane.dispatchBlocked || lane.runtime?.held || snap.held ||
          !["idle", "running"].includes(snap.state) || snap.inputReady === false && !snap.steerReady) return;
      const latest = await verify();
      if (latest.dispatchBlocked || latest.runtime?.held) return;
      // Persist membership first. A crash before sending still uses this manifest;
      // a crash after sending reconciles this operation and never submits again.
      ctx.inbox.markMany(rows().map(row => ({ id: row.id, patch: { state: "unknown", metadata: { ...meta(row), piReportBatch: id } } })));
      batch = ctx.operations.mark(id, { state: "sending" });
      let deferred = false;
      try {
        const result = await callPi(target, "input", { operationId: id, text: batch.text, steer: true });
        await verify();
        deferred = isPiInputDeferred(result, id);
        if (!deferred && (typeof result?.turnId !== "string" || !result.turnId.startsWith(`pi-entry:${target.sessionId}:`) || result.turnId === `pi-entry:${target.sessionId}:`)) throw Error("Missing exact native report receipt");
        if (!deferred) batch = ctx.operations.mark(id, { state: "sent", turnId: result.turnId });
      } catch (error) { ctx.operations.mark(id, { state: "unknown" }); throw error; }
      if (deferred) {
        // Persist the proof before restoring members. A crash between these
        // writes can safely retry this manifest, even with unknown members.
        batch = ctx.operations.mark(id, { state: "queued" });
        ctx.inbox.markMany(rows().map(row => ({ id: row.id, patch: { state: "queued" } })));
        return;
      }
    } else {
      const result = await callPi(target, "operation", { operationId: id, text: batch.text });
      await verify();
      if (typeof result?.turnId !== "string" || !result.turnId.startsWith(`pi-entry:${target.sessionId}:`) || result.turnId === `pi-entry:${target.sessionId}:`) return;
      batch = ctx.operations.mark(id, { state: "sent", turnId: result.turnId });
    }
  }
  await verify();
  if (!batch.turnId) throw Error("Missing native report batch receipt");
  ctx.inbox.markMany(rows().filter(row => row.state !== "sent").map(row => ({ id: row.id, patch: {
    state: "sent", turnId: batch!.turnId, metadata: { ...meta(row), piReportBatch: id,
      piReceipt: { operationId: id, turnId: batch!.turnId, target, memberId: row.id } },
  } })));
}

/** Called once per monitor pass, rather than inspecting a busy host for every report. */
export async function deliverPiReports(ctx: PiContext, handled = new Set<string>()): Promise<Set<string>> {
  return serial(ctx).run("lead", async () => {
    const lane = await ctx.registry.read("lead");
    if (!open(lane)) return handled;
    const candidates = ctx.inbox.list().filter(row => isInternalPiReport(row) && current(row, lane) && ["queued", "unknown", "sending"].includes(row.state));
    if (!candidates.length) return handled;
    const manifests = ctx.operations.list().filter(row => meta(row).type === batchKind && current(row, lane));
    const reserved = new Set<string>(manifests.flatMap(row => meta(row).members.map((member: any) => member.id)));
    // Legacy uncertain rows keep their individual operation IDs. Never assign
    // them to a new batch or suppress the monitor's receipt reconciliation.
    for (const row of candidates) if (row.state === "queued" || meta(row).piReportBatch || reserved.has(row.id)) handled.add(row.id);
    // A pending manifest owns its members even after a crash before assignment.
    const pending = manifests.find(row => row.state !== "abandoned" && !row.abandonment &&
      meta(row).members.every((member: any) => {
        const mail = ctx.inbox.get(member.id);
        return mail && isInternalPiReport(mail) && current(mail, lane) && mail.text === member.text &&
          mail.state !== "abandoned" && !mail.abandonment &&
          (!meta(mail).piReportBatch || meta(mail).piReportBatch === row.id) &&
          (mail.state === "queued" || meta(mail).piReportBatch === row.id) &&
          (mail.state !== "sent" || row.state === "sent" && mail.turnId === row.turnId);
      }) &&
      (row.state !== "sent" || meta(row).members.some((member: any) => ctx.inbox.get(member.id)?.state !== "sent")));
    if (pending) {
      await deliverBatch(ctx, pending.id); return handled;
    }
    const snap = await inspectPiTarget(ctx, lane);
    if (snap.native !== true) { handled.clear(); return handled; }
    if (lane.dispatchBlocked || lane.runtime?.held || snap.held || !["idle", "running"].includes(snap.state) || snap.inputReady === false && !snap.steerReady) return handled;
    const members: { id: string; text: string }[] = [];
    const header = "[INTERNAL WORKER REPORTS]\n", overhead = Buffer.byteLength(header) + 2;
    let bytes = overhead;
    for (const row of candidates) {
      if (row.state !== "queued" || meta(row).piReportBatch || reserved.has(row.id)) continue;
      const size = Buffer.byteLength(JSON.stringify({ id: row.id, text: row.text })) + (members.length ? 1 : 0);
      if (size + overhead > REPORT_BATCH_BYTES) {
        // Idle hosts can accept this via the existing individual path after
        // the bounded small batch. Busy hosts must keep it queued.
        if (snap.state === "idle" && snap.inputReady !== false) handled.delete(row.id);
        continue;
      }
      if (members.length >= REPORT_BATCH_ROWS || bytes + size > REPORT_BATCH_BYTES) break;
      members.push({ id: row.id, text: row.text }); bytes += size;
    }
    if (!members.length) return handled;
    const text = header + JSON.stringify(members);
    const id = `report-batch:${createHash("sha256").update(JSON.stringify([lane.pi, lane.runtime!.hostInstanceId, lane.runtime!.generation, members])).digest("hex")}`;
    ctx.operations.put({ id, target: "lead", text, state: "queued", at: new Date().toISOString(), attachmentInstance: lane.runtime!.hostInstanceId,
      metadata: { type: batchKind, piTarget: lane.pi, piGeneration: lane.runtime!.generation, members } });
    await deliverBatch(ctx, id, snap);
    return handled;
  });
}
export async function reconcilePiReport(ctx: PiContext, row: Mail): Promise<void> {
  return serial(ctx).run("lead", () => deliverBatch(ctx, meta(row).piReportBatch));
}

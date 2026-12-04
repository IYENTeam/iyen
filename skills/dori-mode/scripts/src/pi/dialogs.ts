import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import type { IngressConfig } from "../config.ts";
import { atomicJson, SerialQueue } from "../journal.ts";
import { postHook, type Mail } from "../mailbox.ts";
import { statusOf, type Lane } from "../registry.ts";
import { handleCommon, inspectPiTarget, piTarget } from "./common.ts";
import { callPi } from "./transport.ts";
import type { PiContext, PiTarget } from "./types.ts";

/** Pi RPC's extension_ui_response payload. The host supplies type and native id. */
export type PiDialogResponse = { value: string } | { confirmed: boolean } | { cancelled: true };
type Request = { type: "extension_ui_request"; id: string; method: "select" | "confirm" | "input" | "editor";
  title: string; options?: string[]; message?: string; placeholder?: string; prefill?: string; timeout?: number };
export type PiDialog = {
  token: string; approvalId: string; key: string; target: PiTarget; attachment: string; generation: number;
  request: Request; origin: Mail; createdAt: string; expiresAt?: number; state: "open" | "stale" | "applied";
  responseOperationId?: string;
};
export type PiDialogAcceptance = { accepted: true; operationId: string; token: string; status: "applied" | "unknown" };
type Answer = { token: string; event: unknown; source: string; response: PiDialogResponse; operationId: string;
  state: "sending" | "unknown" | "applied" };
type State = { version: 1; dialogs: Record<string, PiDialog>; answers: Record<string, Answer> };
const queues = new Map<string, SerialQueue>();
const queue = (ctx: PiContext) => {
  const dir = ctx.cfg.common.stateDir;
  let q = queues.get(dir); if (!q) { q = new SerialQueue(); queues.set(dir, q); } return q;
};
const path = (ctx: PiContext) => join(ctx.cfg.common.stateDir, "pi", "dialogs.json");
const save = (ctx: PiContext, state: State) => atomicJson(path(ctx), state);
const read = (ctx: PiContext): State => {
  const state: State = existsSync(path(ctx)) ? JSON.parse(readFileSync(path(ctx), "utf8")) : { version: 1, dialogs: {}, answers: {} };
  if (state.version !== 1 || !state.dialogs || !state.answers) throw new Error("Invalid Pi dialog journal");
  for (const answer of Object.values(state.answers)) if (answer.state === "sending") answer.state = "unknown";
  return state;
};
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bounded = (v: unknown, max = 1024) => typeof v === "string" && !!v.trim() && v.length <= max;
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const secret = (r: any) => !!(r.secret || r.sensitive || r.password || r.isSecret || r.inputType === "password");
const validRequest = (r: any, id: string): r is Request => object(r) && !secret(r) && r.type === "extension_ui_request" &&
  r.id === id && bounded(id, 512) && bounded(r.title, 65536) && ["select", "confirm", "input", "editor"].includes(r.method) &&
  (r.timeout === undefined || typeof r.timeout === "number" && Number.isFinite(r.timeout) && r.timeout > 0) &&
  ["message", "placeholder", "prefill"].every(k => r[k] === undefined || typeof r[k] === "string" && r[k].length <= 1024 * 1024) &&
  (r.method !== "confirm" || typeof r.message === "string") &&
  (r.method !== "select" || Array.isArray(r.options) && r.options.length > 0 && r.options.every((s: unknown) => bounded(s, 65536)) && new Set(r.options).size === r.options.length);
const expiry = (item: any, now: number): number | undefined => {
  const raw = item.expiresAt ?? item.request.expiresAt;
  if (raw !== undefined) {
    const value = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN;
    return Number.isFinite(value) ? value : 0;
  }
  return item.request.timeout === undefined ? undefined : now + item.request.timeout;
};
const eligibleLane = (lane: Lane) => !lane.retirement && !lane.cleanupFence && !lane.piLead?.detachedAt &&
  !["closed", "done-claimed", "verified-done"].includes(statusOf(lane)) && lane.runtime?.state !== "stopped";
const held = (lane: Lane) => lane.dispatchBlocked || lane.runtime?.held || statusOf(lane) === "paused";
const ownerSource = (ctx: PiContext, mail: Mail) => mail.source && mail.ownerUser && mail.sourceMessageId && mail.thread && mail.thread !== "none" &&
  ctx.cfg.common.ingress.some(s => s.id === mail.source && s.owners.includes(mail.ownerUser!)) &&
  equal((mail.metadata as any)?.ingressAuthorization, { source: mail.source, user: mail.ownerUser, authority: "owner", sourceMessageId: mail.sourceMessageId, thread: mail.thread });
const current = async (ctx: PiContext, row: PiDialog, allowHeld = false): Promise<Lane> => {
  const lane = await ctx.registry.read(row.key);
  if (!lane || !eligibleLane(lane) || !equal(piTarget(lane), row.target) || lane.runtime?.hostInstanceId !== row.attachment ||
    lane.runtime?.generation !== row.generation || !allowHeld && held(lane)) throw new Error("Pi dialog binding changed or held");
  return lane;
};
const sourceCurrent = (ctx: PiContext, row: PiDialog) => {
  const mail = ctx.inbox.get(row.origin.id);
  if (!mail || !equal(mail, row.origin) || !ownerSource(ctx, mail)) throw new Error("Pi dialog original owner source changed");
};
const sourceEpoch = (mail: Mail, lane: Lane) => mail.target === lane.key && mail.state === "sent" && !mail.abandonment &&
  mail.attachmentInstance === lane.runtime?.hostInstanceId && (mail.metadata as any)?.piGeneration === lane.runtime?.generation &&
  equal((mail.metadata as any)?.piTarget, piTarget(lane)) && !lane.piLead?.excludedInboxIds?.includes(mail.id);
const origin = async (ctx: PiContext, lane: Lane, snapshot: any): Promise<Mail | undefined> => {
  // Pi dialogs have no source metadata. Never guess the latest owner/thread: require the exact active user entry.
  if (!bounded(snapshot.activeTurnId, 1024)) return;
  const candidates = ctx.inbox.list().filter(m => m.turnId === snapshot.activeTurnId && sourceEpoch(m, lane) && ownerSource(ctx, m));
  if (candidates.length !== 1) return;
  const mail = clone(candidates[0]!);
  const receipt = await callPi(piTarget(lane), "operation", { operationId: mail.id, text: mail.text });
  if (receipt?.turnId !== mail.turnId || !equal(ctx.inbox.get(mail.id), mail)) return;
  return mail;
};
const render = (row: PiDialog) => {
  const r = row.request, lines = [`[${row.key}] Pi ${r.method}: ${r.title}`];
  if (r.message) lines.push(r.message);
  if (r.options) r.options.forEach((option, i) => lines.push(`${i + 1}. ${option}`));
  if (r.placeholder) lines.push(r.placeholder);
  if (r.prefill !== undefined) lines.push(`Current text: ${r.prefill}`);
  lines.push(`Dialog token: ${row.token}`, r.method === "confirm" ? `Reply with iyen answer ${row.token} yes or iyen answer ${row.token} no.` : `Reply with iyen answer ${row.token} value followed by the exact answer.`, `To cancel, reply with iyen answer ${row.token} cancel.`);
  if (row.expiresAt !== undefined) lines.push(`Expires: ${new Date(row.expiresAt).toISOString()}`);
  return lines.join("\n");
};
const noticeId = (row: PiDialog) => `pi-dialog-notice:${row.token}`;

/** Call on the parent's serialized tick. Only verified active-turn owners receive notices. */
export const pollPiDialogs = (ctx: PiContext): Promise<PiDialog[]> => queue(ctx).run("dialogs", async () => {
  const state = read(ctx);
  for (const row of Object.values(state.dialogs)) {
    if (row.state !== "open") continue;
    try { await current(ctx, row, true); sourceCurrent(ctx, row); if (row.expiresAt !== undefined && row.expiresAt <= Date.now()) row.state = "stale"; }
    catch { row.state = "stale"; }
  }
  save(ctx, state);
  for (const lane of await ctx.registry.open()) {
    if (!eligibleLane(lane) || held(lane)) continue;
    try {
      const target = piTarget(lane), snapshot = await inspectPiTarget(ctx, lane);
      for (const row of Object.values(state.dialogs)) if (row.key === lane.key && equal(row.target, target) && row.state === "open" &&
        snapshot.activeTurnId !== row.origin.turnId) row.state = "stale";
      save(ctx, state);
      if (snapshot.capabilities?.approvalReply === false || snapshot.held || !["running", "waiting_approval", "waiting_input"].includes(snapshot.state)) continue;
      const items = await callPi<any[]>(target, "approvals");
      if (!Array.isArray(items) || items.some(i => !object(i) || !bounded(i.id, 512)) || new Set(items.map(i => i.id)).size !== items.length) continue;
      for (const row of Object.values(state.dialogs)) if (row.key === lane.key && equal(row.target, target) && row.state === "open" &&
        !items.some(i => i.id === row.request.id && equal(i.request, row.request) && validRequest(i.request, i.id))) row.state = "stale";
      save(ctx, state);
      for (const item of items) {
        if (!validRequest(item.request, item.id)) continue;
        const now = Date.now(), expiresAt = expiry(item, now);
        if (expiresAt !== undefined && expiresAt <= now) continue;
        const token = `iyen-pi-${hash([target, lane.runtime!.hostInstanceId, lane.runtime!.generation, item.id]).slice(0, 32)}`;
        let row = state.dialogs[token];
        if (row && (row.state !== "open" || !equal(row.request, item.request))) continue;
        if (!row) {
          const mail = await origin(ctx, lane, snapshot); if (!mail) continue;
          row = { token, approvalId: `pi:${lane.key}:${target.instance}:${encodeURIComponent(item.id)}`, key: lane.key, target: clone(target),
            attachment: lane.runtime!.hostInstanceId, generation: lane.runtime!.generation, request: clone(item.request), origin: mail,
            createdAt: new Date(now).toISOString(), ...(expiresAt === undefined ? {} : { expiresAt }), state: "open" };
        }
        const active = await current(ctx, row); sourceCurrent(ctx, row);
        const after = await inspectPiTarget(ctx, active);
        if (after.held || after.activeTurnId !== row.origin.turnId) {
          if (state.dialogs[token]) { row.state = "stale"; save(ctx, state); }
          continue;
        }
        // Recheck after awaits: observations cannot change the source or attachment used for the notice.
        await current(ctx, row); sourceCurrent(ctx, row);
        state.dialogs[token] = row; save(ctx, state);
        if (ctx.cfg.common.hooks.threadReply) {
          const posted = ctx.outbox.get(noticeId(row));
          if (!posted || posted.state === "queued") await postHook(ctx.outbox, ctx.run, noticeId(row), ctx.cfg.common.hooks.threadReply,
            { thread: row.origin.thread!, text: render(row), key: row.key });
        }
      }
    } catch { /* A disconnected native host or unknown hook delivery never authorizes a retry. */ }
  }
  save(ctx, state);
  return clone(Object.values(state.dialogs).filter(r => r.state === "open" && !r.responseOperationId));
});

const responseFor = (request: Request, response: unknown): PiDialogResponse => {
  if (!object(response) || Object.keys(response).length !== 1) throw new Error("Invalid native Pi dialog response");
  if (response.cancelled === true) return { cancelled: true };
  if (request.method === "confirm" && typeof response.confirmed === "boolean") return { confirmed: response.confirmed };
  if (request.method !== "confirm" && typeof response.value === "string" && response.value.length <= 1024 * 1024 &&
    (request.method !== "select" || request.options!.includes(response.value))) return { value: response.value };
  throw new Error("Answer does not match the offered native Pi dialog");
};
const interaction = (event: any): { token: string; response: unknown } | null => {
  if (!object(event)) return null;
  if (Object.hasOwn(event, "interaction")) {
    const i = event.interaction;
    if (event.control !== undefined || !object(i) || !bounded(i.token, 128) || Object.keys(i).some(k => !["token", "response"].includes(k))) throw new Error("Malformed Pi interaction envelope");
    return { token: i.token, response: i.response };
  }
  if (event.control?.action === "approval-respond") {
    const args = event.control.args;
    if (!object(args) || !bounded(args.id, 128) || Object.keys(args).some(k => !["id", "response"].includes(k))) throw new Error("Malformed Pi approval envelope");
    if (!args.id.startsWith("iyen-pi-")) return null; // Existing authenticated lane control envelope.
    return { token: args.id, response: args.response };
  }
  const text = typeof event.text === "string" ? event.text.trim() : "";
  const match = /^iyen answer (iyen-pi-[a-f0-9]{32}) (yes|no|cancel|value ([\s\S]+))$/.exec(text);
  if (match) {
    const response = match[2] === "cancel" ? { cancelled: true } : match[3] !== undefined ? { value: match[3] } : { confirmed: match[2] === "yes" };
    return { token: match[1]!, response };
  }
  return null;
};

/** Run BEFORE ordinary ingress requires text. Recognized failures must never fall through to prompt input. */
export const acceptPiDialog = async (ctx: PiContext, source: IngressConfig | string, event: unknown): Promise<PiDialogAcceptance | null> => {
  const answer = interaction(event); if (!answer) return null;
  // Snapshot adapter-owned input before any await; caller mutation cannot swap authorization or answer.
  const incoming: any = clone(event), input = clone(answer), sourceId = typeof source === "string" ? source : source.id;
  return queue(ctx).run("dialogs", async () => {
    const configured = ctx.cfg.common.ingress.find(s => s.id === sourceId);
    if (!configured || !bounded(incoming.id, 512) || !bounded(incoming.thread, 1024) || !bounded(incoming.user, 512) ||
      incoming.authority === "guest" || !configured.owners.includes(incoming.user)) throw new Error("Pi dialog requires the configured owner source");
    const state = read(ctx), row = state.dialogs[input.token];
    if (!row || row.origin.source !== sourceId || row.origin.thread !== incoming.thread || row.origin.ownerUser !== incoming.user) throw new Error("Pi dialog belongs to another owner, source or thread");
    const response = responseFor(row.request, input.response);
    const sourceKey = hash([sourceId, incoming.thread, incoming.id]);
    const operationId = `pi-dialog-response:${sourceKey}`, previous = state.answers[sourceKey];
    const lane = await current(ctx, row); sourceCurrent(ctx, row);
    if (ctx.inbox.get(`inbound:${sourceId}:${incoming.thread}:${incoming.id}`)) throw new Error("Source message already used as conversation");
    if (previous) {
      if (previous.token !== row.token || !equal(previous.event, incoming) || !equal(previous.response, response)) throw new Error("Source message reused with another answer");
      // Pi has no response-status RPC. A durable common receipt may prove success; missing/unknown never allows a write.
      if (ctx.operations.get(operationId)?.state === "sent") { previous.state = "applied"; row.state = "applied"; save(ctx, state); }
      return { accepted: true, operationId, token: row.token, status: previous.state === "applied" ? "applied" : "unknown" };
    }
    if (row.state !== "open" || row.responseOperationId || row.expiresAt !== undefined && row.expiresAt <= Date.now()) throw new Error("Stale or expired Pi dialog");
    if (ctx.outbox.get(noticeId(row))?.state !== "sent") throw new Error("Pi dialog notice has no confirmed delivery");
    const snapshot = await inspectPiTarget(ctx, lane);
    if (snapshot.held || snapshot.activeTurnId !== row.origin.turnId) throw new Error("Pi dialog active turn changed or held");
    const requests = await callPi<any[]>(row.target, "approvals");
    const live = Array.isArray(requests) ? requests.filter(r => r.id === row.request.id) : [];
    if (live.length !== 1 || !validRequest(live[0].request, row.request.id) || !equal(live[0].request, row.request) ||
      (expiry(live[0], Date.now()) ?? Infinity) <= Date.now()) throw new Error("Stale or expired native Pi dialog snapshot");
    const proof = await callPi(row.target, "operation", { operationId: row.origin.id, text: row.origin.text });
    if (proof?.turnId !== row.origin.turnId) throw new Error("Pi dialog original source receipt unavailable");
    await current(ctx, row); sourceCurrent(ctx, row);
    // Persist the original owner event and reserve both source and request BEFORE the common handler can write.
    state.answers[sourceKey] = { token: row.token, source: sourceId, event: incoming, response, operationId, state: "sending" };
    row.responseOperationId = operationId; save(ctx, state);
    try {
      await handleCommon(ctx, "approval-respond", { id: row.approvalId, response, operationId, expectedRequest: row.request,
        expectedTarget: row.target, expectedEpoch: { instance: row.attachment, generation: row.generation },
        beforeWrite: async () => {
          const latest = await current(ctx, row);
          const native = await inspectPiTarget(ctx, latest);
          if (native.held || native.activeTurnId !== row.origin.turnId) throw new Error("Pi dialog active turn changed or held");
          await current(ctx, row); sourceCurrent(ctx, row);
          if (!ctx.cfg.common.ingress.some(s => s.id === sourceId && s.owners.includes(incoming.user))) throw new Error("Pi dialog owner authorization changed");
          if (row.expiresAt !== undefined && row.expiresAt <= Date.now()) throw new Error("Expired Pi dialog");
        } }, { role: "admin" });
      state.answers[sourceKey]!.state = "applied"; row.state = "applied"; save(ctx, state);
      return { accepted: true, operationId, token: row.token, status: "applied" };
    } catch {
      state.answers[sourceKey]!.state = "unknown"; save(ctx, state);
      return { accepted: true, operationId, token: row.token, status: "unknown" };
    }
  });
};

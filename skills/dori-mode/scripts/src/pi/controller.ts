import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readJson } from "../ipc.ts";
import { atomicJson } from "../journal.ts";
import { statusOf, type Lane } from "../registry.ts";
import type { PiContext, PiTarget } from "./types.ts";
import { callPi, withPiServiceCalls } from "./transport.ts";

export type ServiceBinding = { serviceId: string; attachment: string; token: string };
type SavedBinding = { target: PiTarget; binding: ServiceBinding; revoked?: boolean; pending?: boolean };
type Scope = { controller: PiController; explicit: boolean; touched: Set<string>; controlId?: string };
const scope = new AsyncLocalStorage<Scope>();
const lifecycle = new Set(["pi", "lead-attach", "lead-activate", "lead-handoff", "lead-restart", "lead-restart-status", "lead-detach", "launch", "adopt", "recover", "reopen"]);
const mutations = new Set(["input", "hold", "release", "stop", "approval", "take-control", "claim-control", "finish-control"]);
const identity = (target: PiTarget) => createHash("sha256").update(JSON.stringify([target.machine ?? "", target.instance, target.sessionId, target.sessionFile, target.cwd, target.controlDir, target.key])).digest("hex");
const attachment = (lane: Lane) => JSON.stringify([lane.key, lane.runtime?.hostInstanceId, lane.runtime?.generation]);
const active = (lane: Lane) => lane.pi && lane.runtime && lane.runtime.state !== "stopped" && statusOf(lane) !== "closed" && !lane.piLead?.detachedAt;

/** Only the service's explicitly invoked lifecycle may install a new capability.
 * Transport carries it across every asynchronous host mutation. Startup and
 * monitor reads never obtain authority from the host's current manifest. */
export class PiController {
  readonly serviceId: string;
  private readonly path: string;
  private readonly bindings: Record<string, SavedBinding>;
  constructor(private readonly ctx: PiContext) {
    this.path = join(ctx.cfg.common.stateDir, "pi-service-bindings.json");
    const saved = existsSync(this.path) ? readJson<{ serviceId: string; bindings: Record<string, SavedBinding> }>(this.path) : { serviceId: randomUUID(), bindings: {} };
    if (!saved.serviceId || !saved.bindings) throw new Error("Invalid Pi service identity");
    this.serviceId = saved.serviceId;
    this.bindings = saved.bindings;
    this.persist();
  }
  private persist() { atomicJson(this.path, { serviceId: this.serviceId, bindings: this.bindings }); }
  run<T>(action: string, effect: () => Promise<T>): Promise<T> {
    const parent = scope.getStore();
    return withPiServiceCalls(serviceCallArgs, () => scope.run({ controller: this, explicit: lifecycle.has(action), touched: new Set(), controlId: parent?.controlId }, async () => {
      const before = lifecycle.has(action) ? await this.ctx.registry.list() : [];
      const result = await effect();
      if (lifecycle.has(action)) await this.reconcile(before, ["pi", "lead-attach", "lead-activate"].includes(action));
      return result;
    }));
  }
  async bindingFor(target: PiTarget, action: string): Promise<ServiceBinding> {
    const key = identity(target), saved = this.bindings[key];
    const lane = (await this.ctx.registry.list()).find(lane => lane.pi && identity(lane.pi) === key && (active(lane) || (action === "stop" && scope.getStore()?.explicit && !lane.piLead?.borrowed)));
    if (!lane) throw new Error("Pi service attachment expired");
    if (saved && !saved.revoked && saved.binding.attachment === attachment(lane)) {
      if (saved.pending && scope.getStore()?.explicit) return this.bind(lane);
      return saved.binding;
    }
    if (!active(lane) || !scope.getStore()?.explicit) throw new Error("Pi host requires explicit service attachment");
    return this.bind(lane);
  }
  private async bind(lane: Lane, rotate = false): Promise<ServiceBinding> {
    const target = lane.pi!, key = identity(target);
    const saved = this.bindings[key];
    const binding = !rotate && saved?.pending && !saved.revoked && saved.binding.attachment === attachment(lane) ? saved.binding
      : { serviceId: this.serviceId, attachment: attachment(lane), token: randomUUID() };
    // Record the proposed token first: an interrupted remote ACK is reconciled
    // with the same token, never by discovering/reclaiming the host's owner.
    this.bindings[key] = { target, binding, pending: true }; this.persist();
    await callPi(target, "bind-service", { binding, controlId: scope.getStore()?.controlId });
    this.bindings[key]!.pending = false; this.persist();
    scope.getStore()?.touched.add(key);
    return binding;
  }
  private async reconcile(before: Lane[], rotateLead: boolean) {
    const lanes = await this.ctx.registry.list();
    for (const lane of lanes) {
      if (!active(lane)) continue;
      const key = identity(lane.pi!), saved = this.bindings[key];
      const previous = before.find(previous => previous.key === lane.key);
      if (previous && active(previous) && previous.pi && identity(previous.pi) === key && attachment(previous) === attachment(lane) && !saved?.pending && !(rotateLead && lane.key === "lead")) continue;
      const rotate = rotateLead && lane.key === "lead" && !scope.getStore()?.touched.has(key);
      if (!saved || saved.revoked || saved.pending || saved.binding.attachment !== attachment(lane) || rotate) await this.bind(lane, rotate);
    }
    for (const [key, saved] of Object.entries(this.bindings)) {
      if (saved.revoked || lanes.some(lane => active(lane) && lane.pi && identity(lane.pi) === key && attachment(lane) === saved.binding.attachment)) continue;
      // A different service may already have taken this host. Never unbind its
      // capability, and retain the local tombstone to prevent implicit restore.
      try { await callPi(saved.target, "unbind-service", { _serviceBinding: saved.binding, controlId: scope.getStore()?.controlId }); }
      catch (error) {
        const snapshot = await callPi(saved.target, "inspect").catch(() => undefined);
        if (snapshot && isDeepStrictEqual(snapshot.serviceBinding, saved.binding)) throw error;
      }
      saved.revoked = true; this.persist();
    }
  }
  withControl<T>(id: string, effect: () => Promise<T>): Promise<T> {
    const current = scope.getStore();
    if (!current) throw new Error("Pi service control scope required");
    return scope.run({ ...current, controlId: id }, effect);
  }
}

/** Called by transport after native/terminal identity checks. No ambient scope
 * means an ordinary interactive caller, which must explicitly identify itself
 * with _interactive when mutating an attached host. */
export async function serviceCallArgs(target: PiTarget, action: string, args: any): Promise<any> {
  const current = scope.getStore();
  if (!current || !mutations.has(action)) return args;
  // ACKs must retain their original epoch even if a lifecycle control rotated it.
  const binding = args?._serviceBinding ?? await current.controller.bindingFor(target, action);
  return { ...args, _serviceBinding: binding };
}

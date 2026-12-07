import { isDeepStrictEqual } from "node:util";
import { existsSync } from "node:fs";
import { Registry, statusOf, type Lane } from "../registry.ts";
import { DeliveryDeferred, Mailbox } from "../mailbox.ts";
import { realClock, run } from "../run.ts";
import type { FlowDeps } from "../done-flow.ts";
import type { RuntimeSnapshot } from "../runtime/types.ts";
import { callPi, machineRun, stopPi } from "./transport.ts";
import { isPiInputDeferred, type PiConfig, type PiContext } from "./types.ts";

// Runs on the machine that owns the worktree. Return only the requested
// predicate, so large or private files never pass through the operator host.
const checkFile = `
const fs = require("node:fs"), path = require("node:path");
const sig = JSON.parse(process.argv[1]), cwd = process.argv[2];
const home = require("node:os").homedir();
const file = path.resolve(cwd, sig.path === "~" ? home : sig.path.startsWith("~/") ? path.join(home, sig.path.slice(2)) : sig.path);
const stat = fs.statSync(file);
if (!stat.isFile()) process.exit(1);
if (sig.sha256 && require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== sig.sha256) process.exit(1);
if (sig.json) {
  let val = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const k of sig.json.path) {
    if (!val || typeof val !== "object" || !Object.hasOwn(val, k)) process.exit(1);
    val = val[k];
  }
  if (JSON.stringify(val) !== JSON.stringify(sig.json.value)) process.exit(1);
}`;

export function createPiContext(cfg: PiConfig): PiContext {
  const dir = cfg.common.stateDir, registry = new Registry(dir);
  registry.enableJournal(dir);
  const inbox = new Mailbox(dir, "inbox"), outbox = new Mailbox(dir, "outbox"), operations = new Mailbox(dir, "operations");
  async function bound(key: string, action?: "stop") {
    const lane = await registry.read(key);
    if (!lane?.pi || lane.runtime?.kind !== "pi" || lane.piLead?.detachedAt || (lane.cleanupFence && action !== "stop") || lane.runtime.state === "stopped" || lane.retirement || lane.pi.sessionId !== lane.runtime.threadId || statusOf(lane) === "closed") {
      throw new DeliveryDeferred(`No open Pi session for ${key}`);
    }
    return { lane, target: lane.pi, epoch: lane.runtime.hostInstanceId, generation: lane.runtime.generation };
  }

  const input: PiContext["input"] = async (key, text, operationId) => {
    if (!text || !operationId) throw new Error("Input requires text and operationId");
    const { lane, target, epoch, generation } = await bound(key);
    const provenance = { piTarget: target, piGeneration: generation };
    const verify = async () => {
      // Once a submission may have happened, losing the binding is ambiguity,
      // never the pre-dispatch DeliveryDeferred signal used to restore queued.
      let current;
      try { current = await bound(key); }
      catch { throw new Error("Session unavailable during input; reconcile before retry"); }
      if (current.epoch !== epoch || current.generation !== generation || !isDeepStrictEqual(current.target,target)) throw new Error("Session changed during input");
    };
    const mail = inbox.put({ id: operationId, target: key, text, thread: lane.thread, state: "queued", attachmentInstance: epoch, metadata: provenance, at: new Date().toISOString() });
    const metadata = mail.metadata as Partial<typeof provenance> | undefined;
    if (metadata?.piGeneration !== generation || !isDeepStrictEqual(metadata?.piTarget,target)) throw new DeliveryDeferred("Input session provenance changed");
    if (mail.attachmentInstance !== epoch || lane.piLead?.excludedInboxIds?.includes(mail.id)) throw new DeliveryDeferred("Input belongs to a different Pi attachment");
    if (mail.state === "sent" && mail.turnId) return { turnId: mail.turnId };
    if (lane.dispatchBlocked || lane.runtime?.held) throw new DeliveryDeferred("Pi session input is held");
    if (mail.state === "unknown") {
      const receipt = await callPi(target, "operation", { operationId, text });
      if (!receipt?.turnId) throw new Error("Input outcome unknown; a matching session receipt is required");
      await verify();
      inbox.mark(mail.id, { state: "sent", turnId: receipt.turnId });
      return { turnId: receipt.turnId };
    }
    const delivered = await inbox.deliver(operationId, async () => {
      const status = await callPi<RuntimeSnapshot & {steerReady?: boolean}>(target, "inspect");
      const steer = Boolean(mail.ownerUser && mail.source && lane.role === "lead" && status.steerReady && cfg.common.ingress.some(i => i.id === mail.source && i.owners.includes(mail.ownerUser!)));
      if (!["idle","running"].includes(status.state) || status.held || (status.inputReady === false && !steer)) throw new DeliveryDeferred("Pi session is waiting for input or approval");
      await verify();
      if (steer) inbox.mark(mail.id, { metadata: { ...(mail.metadata as object), piSteering: true } });
      const result = await callPi(target, "input", { text, operationId, ...(steer ? {steer:true} : {}) });
      await verify();
      if (isPiInputDeferred(result, operationId)) throw new DeliveryDeferred("Native Pi deferred input before dispatch");
      if (typeof result?.turnId !== "string" || !result.turnId) throw new Error("Pi input has no durable receipt");
      return { turnId: result.turnId };
    });
    if (!delivered.turnId) throw new Error("Missing Pi session receipt");
    return { turnId: delivered.turnId };
  };
  const flow = (lane: Lane): FlowDeps => {
    const on = lane.machine ?? lane.pi?.machine;
    const machine = on ? cfg.machines[on] : cfg.local;
    if (!machine) throw new Error(`Unknown hc machine ${on}`);
    const remote: FlowDeps["run"] = (args, opts) => machineRun(cfg, on, args, opts);
    const invoke = async (key: string, action: string) => {
      const { target, epoch } = await bound(key);
      const snapshot = await callPi<RuntimeSnapshot>(target, action);
      if (action === "hold" || action === "release") await registry.update(key, current => {
        if (current.runtime?.hostInstanceId !== epoch) throw new Error("Pi binding changed during hold or release");
        return { ...current, runtime: { ...current.runtime!, state: snapshot.state, held: snapshot.held, activeTurnId: snapshot.activeTurnId } };
      });
      return snapshot;
    };
    return {
      config: cfg.common, registry, clock: realClock, run: on ? remote : run,
      runtime: {
        inspect: key => invoke(key, "inspect"), input, hold: key => invoke(key, "hold"), release: key => invoke(key, "release"),
        stop: async key => {
          const saved = await registry.read(key);
          if (saved?.role !== "lead" && saved?.runtime?.state === "stopped" && saved.pi?.instance === saved.runtime.hostInstanceId && !saved.hcTerminal) return;
          const { lane: current, target, epoch } = await bound(key, "stop");
          if (current.role === "lead") throw new Error("Use the Pi lead lifecycle for the lead");
          if (current.runtime?.state === "stopped") return;
          // Closing a lane is not completing its work: the record moves to a holder first.
          await (await import("./threads.ts")).workThreads(ctxRef!).detachLane(key).catch(error => console.error(`Iyen threads: record of ${key} not moved before stop: ${error instanceof Error ? error.message : String(error)}`));
          await stopPi(target);
          await registry.update(key, l => {
            if (l.runtime?.hostInstanceId !== epoch) throw new Error("Pi host changed during stop");
            return { ...l, hcTerminal: undefined, runtime: { ...l.runtime!, state: "stopped" } };
          });
        },
      },
      exists: on ? async path => {
        const result = await remote([machine.node, "-e", 'try {require("node:fs").statSync(process.argv[1])} catch(e){process.exit(e.code==="ENOENT"?42:1)}', path]);
        if (result.code !== 0 && result.code !== 42) throw new Error("Cannot verify remote worktree");
        return result.code === 0;
      } : existsSync,
      signalIo: on ? { checkFile: async (sig,cwd) => {
        const result = await remote([machine.node,"-e",checkFile,JSON.stringify(sig),cwd ?? lane.cwd!]);
        return { ok: result.code === 0, detail: result.code === 0 ? "verified on " + on : "file evidence unavailable or did not match on " + on };
      } } : undefined,
      queueInput: async (key,text,id) => {
        const { epoch, generation, target } = await bound(key);
        inbox.put({ metadata: { piTarget: target, piGeneration: generation }, id, target: key, text, state: "queued", attachmentInstance: epoch, at: new Date().toISOString() });
      },
    };
  };
  const ctxRef: PiContext = { cfg, registry, inbox, outbox, operations, run, input, flow };
  return ctxRef;
}

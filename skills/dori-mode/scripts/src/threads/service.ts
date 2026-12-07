import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicJson, SerialQueue } from "../journal.ts";
import type { Check } from "../signals.ts";
import { type Actor, botTicket, type Labels, type Request, sign, stateOf, threadLabels, threadOf, transition, TransitionError, verified } from "./model.ts";
import type { HcThreadStore, TerminalRecord } from "./store.ts";

export type ThreadDeps = {
  readonly store: Pick<HcThreadStore, "list" | "createHolder" | "write" | "remove">;
  readonly key: Uint8Array;
  readonly stateDir: string;
  readonly now: () => number;
  /** Re-reads completion evidence; the lead's word is never enough. */
  readonly verify: (evidence: string) => Promise<Check[]>;
  readonly notifyLead: (id: string, text: string, thread: string) => Promise<void>;
  readonly post: (operationId: string, thread: string, text: string) => Promise<string>;
  readonly recover: (laneKey: string, operationId: string) => Promise<void>;
};
export type WorkView = { address: string; live: boolean; id: string; state: string; kind: string; owner?: string; since?: number; title?: string;
  wait?: string; askTs?: string; nextAsk?: number; block?: string; to?: string; end?: string; evidence?: string; parent?: string; claim?: string };

export const RECEIVED_ALERT_MS = 2 * 60_000;
export const STALL_MS = 10 * 60_000;
const num = (value: string | undefined) => value === undefined ? undefined : Number(value);
export const view = (r: TerminalRecord): WorkView => {
  const l = r.labels;
  return Object.fromEntries(Object.entries({ address: r.address, live: r.live, id: l["th.id"], state: l["th.state"], kind: l["th.kind"], owner: l["th.owner"],
    since: num(l["th.since"]), title: l["th.title"], wait: l["th.wait"], askTs: l["th.ask_ts"], nextAsk: num(l["th.next_ask"]), block: l["th.block"],
    to: l["th.to"], end: l["th.end"], evidence: l["th.evidence"], parent: l["th.parent"], claim: l["th.claim"] }).filter(([, v]) => v !== undefined)) as WorkView;
};
const laneOf = (owner: string | undefined) => owner?.startsWith("lane:") ? owner.slice(5) : undefined;

/**
 * The single writer of `th.*` labels. Every mutation runs in one queue, so
 * concurrent and duplicate requests see the previous write; there is no other
 * state store. Unsigned changes made directly with hc are reverted or ignored.
 */
export class WorkThreads {
  private readonly queue = new SerialQueue();
  /** Last labels this service wrote or verified, by terminal address: the revert source for tampering. */
  private readonly trusted = new Map<string, Labels>();
  private records: TerminalRecord[] = [];
  constructor(private readonly deps: ThreadDeps) {}

  private serial<T>(work: () => Promise<T>): Promise<T> { return this.queue.run("threads", work); }
  private signed(labels: Labels) { return sign(this.deps.key, labels); }
  private ok(r: TerminalRecord) { return verified(this.deps.key, r.labels) && Boolean(r.labels["th.id"]); }

  private async alert(id: string, marker: string, text: string) {
    await this.deps.notifyLead(`thread:${id}:${marker}`, `[THREAD] ${id} | ${text}`, threadOf(id));
  }

  /** Reconciles the cached view with hc: restores tampered or deleted records from the last trusted write. */
  private async reconcile(): Promise<TerminalRecord[]> {
    const listed = await this.deps.store.list();
    const seen = new Set(listed.map(r => r.address));
    const current: TerminalRecord[] = [];
    for (const r of listed) {
      if (this.ok(r)) { this.trusted.set(r.address, threadLabels(r.labels)); current.push(r); continue; }
      const good = this.trusted.get(r.address);
      if (good) {
        await this.deps.store.write(r.address, good, threadLabels(r.labels));
        current.push({ ...r, labels: good });
        await this.alert(good["th.id"]!, `tamper:${r.address}:${good["th.rev"]}:${Bun.hash(JSON.stringify(threadLabels(r.labels)))}`, `unsigned label change on ${r.address} was reverted; use iyen thread commands`);
      } else if (r.labels["th.id"]) {
        await this.alert(r.labels["th.id"], `unsigned:${r.address}`, `record on ${r.address} was not written by iyen thread and is ignored`);
      }
    }
    for (const [address, good] of [...this.trusted]) {
      if (seen.has(address)) continue;
      this.trusted.delete(address);
      const restored = this.signed({ ...good, "th.kind": "holder" });
      const fresh = await this.deps.store.createHolder(restored);
      this.trusted.set(fresh, restored);
      current.push({ address: fresh, live: false, status: null, statusMs: null, finishedMs: this.deps.now(), labels: restored });
      await this.alert(good["th.id"]!, `restored:${address}:${good["th.rev"]}`, `record on ${address} was removed outside iyen and restored on ${fresh}`);
    }
    this.records = current;
    this.writeIndex();
    return current;
  }

  /** Handed-off bot ticket threads, read by the messenger adapter process to admit role bot replies. */
  private writeIndex() {
    const handoffs = this.records.filter(r => stateOf(r.labels) === "handed_off" && r.labels["th.to"])
      .map(r => ({ thread: threadOf(botTicket(r.labels["th.to"]) ?? r.labels["th.to"]!), id: r.labels["th.id"]! }))
      .filter(row => row.thread.startsWith("slack:"));
    mkdirSync(join(this.deps.stateDir, "threads"), { recursive: true, mode: 0o700 });
    atomicJson(join(this.deps.stateDir, "threads", "handoffs.json"), handoffs);
  }

  private async find(id: string): Promise<TerminalRecord | undefined> {
    const rows = (await this.reconcile()).filter(r => r.labels["th.id"] === id);
    // Relocation writes the new copy before clearing the old one; the higher revision wins.
    return rows.sort((a, b) => Number(b.labels["th.rev"] ?? 0) - Number(a.labels["th.rev"] ?? 0))[0];
  }

  private async put(record: TerminalRecord | undefined, next: Labels): Promise<WorkView> {
    const labels = this.signed(next);
    const address = record ? record.address : await this.deps.store.createHolder(labels);
    if (record) await this.deps.store.write(record.address, labels, record.labels);
    this.trusted.set(address, labels);
    const saved = { address, live: record?.live ?? false, status: record?.status ?? null, statusMs: record?.statusMs ?? null, finishedMs: record?.finishedMs ?? null, labels };
    this.records = [...this.records.filter(r => r.address !== address), saved];
    this.writeIndex();
    return view(saved);
  }

  private async applyLocked(req: Request, actor: Actor): Promise<WorkView> {
    const record = await this.find(req.id);
    const next = transition(record?.labels, req, actor, this.deps.now());
    if (req.verb === "receive" && record) return view(record);
    if (req.verb === "done" && req.end === "completed") {
      const checks = await this.deps.verify(req.evidence!);
      const failed = checks.filter(c => !c.ok);
      if (!checks.length || failed.length) throw new TransitionError(`Completion evidence does not hold: ${failed.map(c => `${c.signal} -> ${c.detail}`).join("; ") || "no checks"}`);
    }
    return this.put(record, next);
  }

  apply(req: Request, actor: Actor): Promise<WorkView> { return this.serial(() => this.applyLocked(req, actor)); }

  ask(req: Request & { text: string }, actor: Actor): Promise<WorkView> {
    return this.serial(async () => {
      const record = await this.find(req.id);
      transition(record?.labels, { ...req, askTs: "1.1" }, actor, this.deps.now());
      const rev = record?.labels["th.rev"] ?? "0";
      const askTs = await this.deps.post(`thread-ask:${req.id}:${rev}`, threadOf(req.id), req.text);
      return this.applyLocked({ ...req, askTs }, actor);
    });
  }

  /** Binds an owner reply to exactly one awaited question in that thread; anything else is ambiguous. */
  answer(thread: string, answerTs: string, actor: Actor, wait?: string): Promise<WorkView> {
    return this.serial(async () => {
      const waiting = (await this.reconcile()).filter(r => stateOf(r.labels) === "waiting_owner" && threadOf(r.labels["th.id"]!) === threadOf(thread) &&
        (wait === undefined || r.labels["th.wait"] === wait));
      if (waiting.length !== 1) throw new TransitionError(waiting.length
        ? `Ambiguous answer: ${waiting.length} questions await the owner in ${thread} (${waiting.map(r => r.labels["th.wait"]).join(", ")}); ask which one it answers`
        : `No question awaits the owner in ${thread}${wait ? ` for ${wait}` : ""}`);
      return this.applyLocked({ verb: "answer", id: waiting[0]!.labels["th.id"]!, answerTs }, actor);
    });
  }

  list(): Promise<WorkView[]> { return this.serial(async () => (await this.reconcile()).map(view)); }
  rawRecords(): Promise<Labels[]> { return this.serial(async () => (await this.deps.store.list()).map(r => r.labels)); }
  handoffFor(thread: string): Promise<string[]> {
    return this.serial(async () => (await this.reconcile())
      .filter(r => stateOf(r.labels) === "handed_off" && threadOf(botTicket(r.labels["th.to"]) ?? r.labels["th.to"] ?? "") === threadOf(thread))
      .map(r => r.labels["th.id"]!));
  }

  attachLane(id: string, laneKey: string, address: string): Promise<WorkView> {
    return this.serial(async () => {
      const record = await this.find(id);
      let next: Labels = record ? threadLabels(record.labels) : transition(undefined, { verb: "take", id, owner: `lane:${laneKey}` }, { role: "admin" }, this.deps.now());
      if (record && stateOf(record.labels) === "received") next = transition(record.labels, { verb: "take", id, owner: `lane:${laneKey}` }, { role: "admin" }, this.deps.now());
      const owned = ["active", "blocked"].includes(stateOf(next)!);
      next = { ...next, "th.kind": "lane", ...(owned ? { "th.owner": `lane:${laneKey}` } : {}), "th.rev": String(Number(next["th.rev"] ?? 0) + 1) };
      const target: TerminalRecord = { address, live: true, status: null, statusMs: null, finishedMs: null, labels: {} };
      const saved = await this.put(target, next);
      if (record && record.address !== address) await this.drop(record);
      return saved;
    });
  }

  /** Before a lane terminal is stopped or replaced, its record moves to a holder so it is neither lost nor misread as a crash. */
  detachLane(laneKey: string): Promise<WorkView | undefined> {
    return this.serial(async () => {
      const record = (await this.reconcile()).find(r => r.labels["th.kind"] === "lane" && r.labels["th.owner"] === `lane:${laneKey}`);
      if (!record) return undefined;
      const next = { ...threadLabels(record.labels), "th.kind": "holder", "th.rev": String(Number(record.labels["th.rev"] ?? 0) + 1) };
      const saved = await this.put(undefined, next);
      await this.drop(record);
      return saved;
    });
  }

  private async drop(record: TerminalRecord) {
    this.trusted.delete(record.address);
    this.records = this.records.filter(r => r.address !== record.address);
    if (record.labels["th.kind"] === "holder" && !record.live) await this.deps.store.remove(record.address);
    else await this.deps.store.write(record.address, {}, threadLabels(record.labels));
    this.writeIndex();
  }

  private async mark(record: TerminalRecord, patch: Labels) {
    await this.put(record, { ...threadLabels(record.labels), ...patch });
  }

  /** One pass of the monitor: on start, after every hc event and once a minute for time conditions and missed events. */
  async tick(): Promise<string[]> {
    const resumes: { id: string; lane: string; since: number; block: string }[] = [];
    const lines = await this.serial(async () => {
      const lines: string[] = [], now = this.deps.now();
      const records = await this.reconcile();
      const byId = new Map(records.map(r => [r.labels["th.id"]!, r]));
      for (const r of records) {
        const l = r.labels, id = l["th.id"]!, state = stateOf(l), since = Number(l["th.since"] ?? 0), lane = laneOf(l["th.owner"]);
        try {
          if (state === "received" && now - since >= RECEIVED_ALERT_MS && l["th.alerted"] !== `received:${since}`) {
            await this.alert(id, `received:${since}`, `received ${Math.round((now - since) / 60000)} min ago and not taken; acknowledge it in the thread`);
            await this.mark(r, { "th.alerted": `received:${since}` });
            lines.push(`UNACKED ${id}`);
          } else if (state === "active" && l["th.kind"] === "lane" && !r.live) {
            await this.put(r, transition(l, { verb: "block", id, block: "exited" }, { role: "watcher" }, now));
            lines.push(`LANE_EXITED ${id}`);
          } else if (state === "active" && l["th.kind"] === "lane" && r.live && ["error", "blocked"].includes(r.status ?? "") && r.statusMs !== null && now - r.statusMs >= STALL_MS) {
            await this.put(r, transition(l, { verb: "block", id, block: "stalled" }, { role: "watcher" }, now));
            lines.push(`LANE_STALLED ${id}`);
          } else if (state === "blocked" && lane && ["exited", "stalled"].includes(l["th.block"]!)) {
            if (Number(l["th.resumes"] ?? 0) === 0) {
              // The attempt is recorded before it starts, so a crash or a duplicate tick never retries it.
              await this.mark(r, { "th.resumes": "1" });
              resumes.push({ id, lane, since, block: l["th.block"]! });
            } else if (l["th.alerted"] !== `blocked:${since}`) {
              await this.alert(id, `blocked:${since}`, `lane ${lane} ${l["th.block"]} again after its one automatic resume; no further automatic retries`);
              await this.mark(r, { "th.alerted": `blocked:${since}` });
              lines.push(`STILL_BLOCKED ${id}`);
            }
          } else if (state === "waiting_owner" && !l["th.ask_ts"] && l["th.alerted"] !== `relay:${since}`) {
            await this.alert(id, `relay:${since}`, `waiting for the owner (${l["th.wait"]}) but nothing was asked yet; ask in ${threadOf(id)} with iyen thread ask`);
            await this.mark(r, { "th.alerted": `relay:${since}` });
            lines.push(`RELAY ${id}`);
          } else if (state === "waiting_owner" && l["th.next_ask"] && now >= Number(l["th.next_ask"]) && l["th.nudged"] !== l["th.next_ask"]) {
            await this.alert(id, `reask:${l["th.next_ask"]}`, `no answer to ${l["th.wait"]}; repeat the same question (asked at ${l["th.ask_ts"]}) in ${threadOf(id)} with iyen thread ask`);
            await this.mark(r, { "th.nudged": l["th.next_ask"]! });
            lines.push(`REASK ${id}`);
          } else if (state === "handed_off") {
            const target = byId.get(botTicket(l["th.to"]) ?? l["th.to"]!);
            if (target && stateOf(target.labels) === "done" && l["th.alerted"] !== `handoff:${target.labels["th.rev"]}`) {
              await this.alert(id, `handoff:${target.labels["th.rev"]}`, `handoff target ${l["th.to"]} is done; verify its evidence and close this work`);
              await this.mark(r, { "th.alerted": `handoff:${target.labels["th.rev"]}` });
              lines.push(`HANDOFF_DONE ${id}`);
            }
          }
        } catch (error) { lines.push(`THREAD_TICK_FAILED ${id} ${error instanceof Error ? error.message : String(error)}`); }
      }
      return lines;
    });
    // Recovery relocates the record through this queue, so it runs after the pass releases it.
    for (const { id, lane, since, block } of resumes) {
      try {
        await this.deps.recover(lane, `thread-resume:${id}:${since}`);
        await this.serial(async () => {
          const after = await this.find(id);
          if (after && stateOf(after.labels) === "blocked") await this.put(after, transition(after.labels, { verb: "resume", id }, { role: "watcher" }, this.deps.now()));
        });
        lines.push(`RESUMED ${id}`);
      } catch (error) {
        await this.alert(id, `resume-failed:${since}`, `lane ${lane} ${block}; the single automatic resume failed (${error instanceof Error ? error.message : String(error)}). Decide the next step or ask the owner`);
        lines.push(`RESUME_FAILED ${id}`);
      }
    }
    return lines;
  }
}

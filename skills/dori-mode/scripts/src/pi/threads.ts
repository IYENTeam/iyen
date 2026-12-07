import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fill } from "../config.ts";
import { Mailbox } from "../mailbox.ts";
import { statusOf } from "../registry.ts";
import { checkDone } from "../signals.ts";
import { auditThreads, auditWindow, ownerRequestThreads, renderAudit, writeAudit } from "../threads/audit.ts";
import { type Actor, isWorkId, type Request, TransitionError } from "../threads/model.ts";
import { WorkThreads } from "../threads/service.ts";
import { HcThreadStore } from "../threads/store.ts";
import { putPiMail } from "./common.ts";
import type { PiCaller, PiContext } from "./types.ts";

const signingKey = (stateDir: string): Uint8Array => {
  const dir = join(stateDir, "threads"), path = join(dir, "key");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(path)) writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
  return readFileSync(path);
};

/** Thread notices for the lead are kept durably even while no lead is attached. */
const notices = new WeakMap<PiContext, Mailbox>();
export const threadNotices = (ctx: PiContext): Mailbox => {
  let box = notices.get(ctx);
  if (!box) { box = new Mailbox(ctx.cfg.common.stateDir, "thread-notices"); notices.set(ctx, box); }
  return box;
};

export const forwardThreadNotices = async (ctx: PiContext): Promise<void> => {
  const lead = await ctx.registry.read("lead");
  if (!lead?.pi || lead.role !== "lead" || statusOf(lead) === "closed" || lead.runtime?.state === "stopped" || lead.piLead?.detachedAt) return;
  const box = threadNotices(ctx);
  for (const row of box.list().filter(row => row.state === "queued")) {
    putPiMail(ctx, lead, { id: row.id, target: "lead", text: row.text, thread: row.thread, state: "queued", at: row.at });
    box.mark(row.id, { state: "sent" });
  }
};

const instances = new WeakMap<PiContext, WorkThreads>();
export const workThreads = (ctx: PiContext): WorkThreads => {
  let threads = instances.get(ctx);
  if (threads) return threads;
  const cfg = ctx.cfg.common;
  threads = new WorkThreads({
    store: new HcThreadStore(ctx.run), key: signingKey(cfg.stateDir), stateDir: cfg.stateDir, now: () => Date.now(),
    verify: evidence => checkDone(evidence, ctx.run, { cwd: cfg.defaultCwd }),
    notifyLead: async (id, text, thread) => {
      threadNotices(ctx).put({ id, target: "lead", text, thread, state: "queued", at: new Date().toISOString() });
      await forwardThreadNotices(ctx);
    },
    post: async (operationId, thread, text) => {
      const hook = cfg.hooks.threadReply;
      if (!hook) throw new Error("threadReply hook required to ask in the owner thread");
      ctx.outbox.put({ id: operationId, target: thread, text, state: "queued", at: new Date().toISOString() });
      const row = await ctx.outbox.deliver(operationId, async () => {
        const result = await ctx.run(fill(hook, { key: "lead", thread, text }), { timeoutMs: 120_000 });
        const ts = /SENT (\d+\.\d+)/.exec(result.out)?.[1];
        if (result.code !== 0 || !ts) throw new Error("Owner thread question delivery unknown; inspect outbox");
        return { metadata: { ts } };
      });
      return String((row.metadata as any)?.ts);
    },
    recover: async (key, operationId) => { await (await import("./lanes.ts")).handleLanes(ctx, "recover", { key, operationId }, { role: "admin" }); },
  });
  instances.set(ctx, threads);
  return threads;
};

const actorOf = (caller: PiCaller): Actor => caller.role === "lane" ? { role: "lane", key: caller.key } : { role: caller.role };

export const handleThread = async (ctx: PiContext, action: string, args: any, caller: PiCaller): Promise<any> => {
  const threads = workThreads(ctx), actor = actorOf(caller);
  try {
    if (action === "thread-list") return await threads.list();
    if (action === "thread-answer") {
      if (caller.role === "lane") throw new TransitionError("Only the lead binds owner answers");
      return await threads.answer(String(args.thread ?? ""), String(args.answerTs ?? ""), actor, args.wait);
    }
    if (action === "thread-audit") {
      if (caller.role === "lane") throw new TransitionError("Only the lead runs the rule audit");
      const window = args.date ? auditWindow(Date.parse(`${args.date}T06:30:00+09:00`)) : auditWindow(Date.now());
      const audit = auditThreads(await threads.rawRecords(), ownerRequestThreads(ctx.inbox.list(), ctx.cfg.common.ingress, window.since, window.until), window);
      return { audit, board: renderAudit(audit), ...(args.write ? writeAudit(ctx.cfg.common.stateDir, audit) : {}) };
    }
    if (action !== "thread") throw new Error(`Unknown thread action ${action}`);
    const req: Request = { verb: args.verb, id: args.id, title: args.title, owner: args.owner, wait: args.wait, askTs: args.askTs, nextAsk: args.nextAsk,
      block: args.block, to: args.to, end: args.end, evidence: args.evidence, parent: args.parent, note: args.note, answerTs: args.answerTs };
    if (typeof args.text === "string" && args.text.trim() && ["wait", "ask"].includes(req.verb)) return await threads.ask({ ...req, text: args.text }, actor);
    return await threads.apply(req, actor);
  } catch (error) {
    if (error instanceof TransitionError) return { refused: true, code: 2, reason: error.message };
    throw error;
  }
};

export const workIdFor = (args: { thread?: string; work?: string }): string | undefined => {
  const id = args.work ?? (args.thread && args.thread !== "none" ? args.thread : undefined);
  return id && isWorkId(id) ? id : undefined;
};

/**
 * Follows `hc events` for managed terminals. The first line of each connection is
 * a snapshot, so every (re)connect reconciles before relying on later events.
 */
export const followThreadEvents = (onChange: () => void, spawn: (argv: string[]) => { stdout: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void } =
  argv => Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore" })): (() => void) => {
  let stopped = false, child: ReturnType<typeof spawn> | undefined, wake: (() => void) | undefined;
  void (async () => {
    for (let attempt = 0; !stopped; attempt++) {
      try {
        child = spawn(["hc", "events", "--json", "--label", "th.managed=1"]);
        const decoder = new TextDecoder(); let pending = "";
        for await (const chunk of child.stdout) {
          pending += decoder.decode(chunk, { stream: true });
          let at: number;
          while ((at = pending.indexOf("\n")) !== -1) { pending = pending.slice(at + 1); attempt = 0; onChange(); }
        }
        await child.exited;
      } catch { /* reconnect below; the minute tick covers the gap */ }
      if (!stopped) await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))); });
    }
  })();
  return () => { stopped = true; child?.kill(); wake?.(); };
};

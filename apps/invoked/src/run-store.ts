import { DurableObject } from "cloudflare:workers";
import { ACTIVE, canonical, sha256, type CreateRun, type EventKind, type RunEvent, type RunStatus, type RunView } from "./protocol.ts";
import { runStep, type Env, type Message, type Skill, type StepIO, type StepOutcome } from "./runner.ts";

export type Reply = { status: number; body: unknown };
type Run = {
  run_id: string; lead_id: string; launch_id: string; request: string; request_hash: string;
  skill_uri: string | null; skill_digest: string | null; skill_text: string | null;
  status: RunStatus; step: number; attempt: number; next_wake_at: number | null; result: string | null;
};
type Pending = { step: number; tool: string };
type Buffered = { messages: Message[]; events: { kind: EventKind; summary: string; refs: string[] }[] };
const MAX_ATTEMPTS = 3;
const PAGE = 200;

export class RunStore extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private skillVerified = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`create table if not exists run (id integer primary key check (id = 1), run_id text not null, lead_id text not null,
        launch_id text not null, request text not null, request_hash text not null, skill_uri text, skill_digest text, skill_text text,
        status text not null, step integer not null, attempt integer not null, next_wake_at integer, result text,
        created_at integer not null, updated_at integer not null)`);
      this.sql.exec(`create table if not exists run_events (seq integer primary key autoincrement, kind text not null, summary text not null,
        evidence_refs text not null, created_at integer not null)`);
      this.sql.exec("create table if not exists transcript (n integer primary key autoincrement, step integer not null, message text not null)");
      this.sql.exec("create table if not exists pending (step integer primary key, tool text not null, started_at integer not null)");
      // A polled or restarted object resumes its own schedule from the checkpoint.
      const run = this.run();
      if (run && ACTIVE.has(run.status) && await ctx.storage.getAlarm() === null) await ctx.storage.setAlarm(Date.now());
    });
  }

  private run(): Run | undefined { return this.sql.exec<Run>("select * from run where id = 1").toArray()[0]; }
  private pending(): Pending | undefined { return this.sql.exec<Pending>("select step, tool from pending").toArray()[0]; }
  private patch(fields: Partial<Run>): void {
    const entries = Object.entries(fields);
    this.sql.exec(`update run set ${entries.map(([k]) => `${k} = ?`).join(", ")}, updated_at = ? where id = 1`, ...entries.map(([, v]) => v), Date.now());
  }
  private event(kind: EventKind, summary: string, refs: string[] = []): void {
    this.sql.exec("insert into run_events (kind, summary, evidence_refs, created_at) values (?, ?, ?, ?)", kind, summary, JSON.stringify(refs), Date.now());
  }
  private async schedule(): Promise<void> {
    const at = Date.now() + Number(this.env.STEP_DELAY_MS ?? 0);
    this.patch({ next_wake_at: at });
    await this.ctx.storage.setAlarm(at);
  }
  private block(reason: string): void {
    this.ctx.storage.transactionSync(() => { this.patch({ status: "blocked", next_wake_at: null }); this.event("blocker", reason); });
  }
  private owned(lead: string): Run | undefined {
    const run = this.run();
    return run && run.lead_id === lead ? run : undefined;
  }

  async create(lead: string, request: CreateRun): Promise<Reply> {
    const hash = await sha256(canonical(request));
    const existing = this.run();
    if (existing) {
      if (existing.lead_id !== lead || existing.request_hash !== hash) return { status: 409, body: { error: "launch_id already used with a different request", run_id: existing.run_id } };
      return { status: 200, body: { run_id: existing.run_id, status: existing.status, existing: true } };
    }
    const run_id = this.ctx.id.toString(), now = Date.now();
    this.sql.exec(`insert into run (id, run_id, lead_id, launch_id, request, request_hash, status, step, attempt, next_wake_at, created_at, updated_at)
      values (1, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?, ?)`, run_id, lead, request.launch_id, JSON.stringify(request), hash, now, now, now);
    await this.ctx.storage.setAlarm(now);
    return { status: 202, body: { run_id, status: "queued" } };
  }

  read(lead: string, afterSeq: number): Reply {
    const run = this.owned(lead);
    if (!run) return { status: 404, body: { error: "run not found" } };
    const rows = this.sql.exec<{ seq: number; kind: EventKind; summary: string; evidence_refs: string; created_at: number }>(
      "select * from run_events where seq > ? order by seq limit ?", afterSeq, PAGE + 1).toArray();
    const events: RunEvent[] = rows.slice(0, PAGE).map(row => ({ seq: row.seq, kind: row.kind, summary: row.summary,
      evidence_refs: JSON.parse(row.evidence_refs), created_at: new Date(row.created_at).toISOString() }));
    const last = this.sql.exec<{ seq: number | null }>("select max(seq) as seq from run_events").one().seq ?? 0;
    const view: RunView = { run_id: run.run_id, status: run.status, step: run.step, last_seq: last, events, more: rows.length > PAGE };
    return { status: 200, body: view };
  }

  async cancel(lead: string): Promise<Reply> {
    const run = this.owned(lead);
    if (!run) return { status: 404, body: { error: "run not found" } };
    if (run.status === "done" || run.status === "cancelled") return { status: 200, body: { run_id: run.run_id, status: run.status } };
    const inflight = this.pending();
    this.ctx.storage.transactionSync(() => {
      this.patch({ status: "cancelled", next_wake_at: null });
      this.event("halted", inflight
        ? `Cancelled by the lead while tool ${inflight.tool} (step ${inflight.step}) was in flight; its outcome is unknown and it will not be replayed`
        : `Cancelled by the lead at step ${run.step}`);
    });
    await this.ctx.storage.deleteAlarm();
    return { status: 200, body: { run_id: run.run_id, status: "cancelled" } };
  }

  async alarm(): Promise<void> {
    const run = this.run();
    if (!run || !ACTIVE.has(run.status)) return;
    const inflight = this.pending();
    if (inflight) return this.block(`Tool ${inflight.tool} started at step ${inflight.step} has an unknown outcome after an interruption; it was not replayed`);
    const maxSteps = Number(this.env.MAX_STEPS ?? 40);
    if (run.step >= maxSteps) return this.block(`Step limit ${maxSteps} reached without finish`);
    this.patch({ status: "running", attempt: run.attempt + 1 });
    const skill: Skill | null = run.skill_uri && run.skill_digest && run.skill_text !== null ? { uri: run.skill_uri, digest: run.skill_digest, text: run.skill_text } : null;
    const verify = Boolean(skill) && !this.skillVerified;
    const buffered: Buffered = { messages: [], events: [] };
    const io: StepIO = {
      env: this.env, request: JSON.parse(run.request) as CreateRun, skill,
      transcript: this.sql.exec<{ message: string }>("select message from transcript order by n").toArray().map(row => JSON.parse(row.message) as Message),
      append: message => { buffered.messages.push(message); },
      event: (kind, summary, refs = []) => { buffered.events.push({ kind, summary, refs }); },
      begin: tool => { this.sql.exec("insert into pending (step, tool, started_at) values (?, ?, ?)", run.step, tool, Date.now()); },
      finish: () => { this.sql.exec("delete from pending"); },
      cancelled: () => this.run()?.status === "cancelled",
    };
    let outcome: StepOutcome;
    try { outcome = await runStep(io, verify); }
    catch (error) {
      if (this.run()?.status === "cancelled") return;
      const reason = error instanceof Error ? error.message : "step failed";
      if (this.pending() || run.attempt + 1 >= MAX_ATTEMPTS) return this.block(`Step ${run.step} failed: ${reason}`);
      this.patch({ status: "queued" });
      await this.schedule();
      return;
    }
    if (this.run()?.status !== "running") return;
    if (verify && outcome.kind !== "blocked") this.skillVerified = true;
    await this.commit(run.step, outcome, buffered);
  }

  private async commit(step: number, outcome: StepOutcome, buffered: Buffered): Promise<void> {
    if (outcome.kind === "cancelled") return;
    if (outcome.kind === "blocked") return this.block(outcome.reason);
    this.ctx.storage.transactionSync(() => {
      for (const message of buffered.messages) this.sql.exec("insert into transcript (step, message) values (?, ?)", step, JSON.stringify(message));
      for (const event of buffered.events) this.event(event.kind, event.summary, event.refs);
      if (outcome.kind === "pinned") {
        this.patch({ skill_uri: outcome.skill.uri, skill_digest: outcome.skill.digest, skill_text: outcome.skill.text, step: step + 1, attempt: 0, status: "queued" });
        this.event("milestone", `Pinned skill ${outcome.skill.uri} (sha256 ${outcome.skill.digest.slice(0, 12)})`, [outcome.skill.uri]);
      } else if (outcome.kind === "continue") this.patch({ step: step + 1, attempt: 0, status: "queued" });
      else if (outcome.kind === "waiting") this.patch({ step: step + 1, attempt: 0, status: "waiting", next_wake_at: null });
      else {
        this.patch({ step: step + 1, attempt: 0, status: "done", next_wake_at: null, result: JSON.stringify({ summary: outcome.summary, evidence_refs: outcome.refs }) });
        this.event("done", outcome.summary, outcome.refs);
      }
    });
    if (outcome.kind === "pinned") this.skillVerified = true;
    if (outcome.kind === "pinned" || outcome.kind === "continue") await this.schedule();
  }
}

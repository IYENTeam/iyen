import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { acquireFileFence } from "../src/binding-fence.ts";
import { piMigrate, piWatchdog as watch, handlePiWatchdogNotification, type PiWatchOptions } from "../src/pi/maintenance.ts";
import type { PiConfig, PiContext } from "../src/pi/types.ts";

const piWatchdog: typeof watch = (cfg, mode, opts) => watch(cfg, mode, { graceMs: 0, recoveryGraceMs: 0, native: async () => { throw new Error("Native fixture required"); }, ...opts });
const roots: string[] = [];
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-maintenance-test-")); roots.push(root); chmodSync(root, 0o700);
  const sourceDir = join(root, "legacy"), stateDir = join(root, "pi"); mkdirSync(sourceDir, { mode: 0o700 });
  const cfg = { common: { stateDir }, local: { binary: "unused-pi", node: "node", root: join(root, "hosts") }, machines: {} } as PiConfig;
  return { root, sourceDir, stateDir, cfg, source: { sourceDir, offline: true as const } };
}
function put(root: string, name: string, data: unknown) {
  const path = join(root, name); mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data), { mode: 0o600 });
  return path;
}
const workId = "12345678-1234-1234-1234-123456789abc";
const work = { id: workId, title: "Independent work", tags: ["pi"], startedAt: "2026-12-04T01:00:00.000Z", endedAt: "2026-12-04T01:01:00.000Z", elapsedSec: 60 };
const event = (eventId: string, payload: unknown) => JSON.stringify({ eventId, at: work.startedAt, payload }) + "\n";
const healthy = () => Promise.resolve({ serviceReachable: true, phase: "ready", runtime: "pi", target: { verified: true }, delivery: { state: "ready", unknown: 0 }, ingress: [] });
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("migration dry run leaves source and absent destination unchanged", async () => {
  const f = fixture(), path = put(f.sourceDir, "inbox/events.jsonl", "queued legacy operation\n"), before = lstatSync(path);
  const result = await piMigrate(f.cfg, false, f.source);
  expect(result.applied).toBe(false); expect(result.authorityImported).toBe(false);
  expect(existsSync(f.stateDir)).toBe(false); expect(readFileSync(path, "utf8")).toBe("queued legacy operation\n");
  expect(lstatSync(path).mtimeMs).toBe(before.mtimeMs);
});

test("legacy authority stays in evidence; eligible work imports privately; repeat apply is no-op", async () => {
  const f = fixture(); put(f.sourceDir, `work/${workId}.json`, work);
  put(f.sourceDir, "lanes/lead.json", { runtime: { kind: "omp" }, pane: "old", token: "secret" });
  for (const dir of ["operations", "attachments", "checkpoints"]) put(f.sourceDir, `${dir}/events.jsonl`, "legacy operation\n");
  put(f.sourceDir, "binary-evidence", Buffer.from([0, 128, 255]));
  const result = await piMigrate(f.cfg, true, f.source);
  expect(result.applied).toBe(true); expect(result.artifacts).toEqual([`work/${workId}.json`]);
  expect(read(join(f.stateDir, `work/${workId}.json`))).toEqual(work);
  for (const name of ["lanes", "operations", "attachments", "checkpoints"]) expect(existsSync(join(f.stateDir, name))).toBe(false);
  const evidence = join(f.stateDir, "migrations", result.importId!, "evidence/source");
  expect(read(join(evidence, "lanes/lead.json")).token).toBe("secret");
  expect(readFileSync(join(evidence, "binary-evidence"))).toEqual(Buffer.from([0, 128, 255]));
  expect(lstatSync(join(evidence, "lanes/lead.json")).mode & 0o777).toBe(0o600);
  expect(lstatSync(join(f.stateDir, "migrations")).mode & 0o777).toBe(0o700);
  expect((await piMigrate(f.cfg, true, f.source)).noOp).toBe(true);
  expect(read(join(f.stateDir, "pi-maintenance.json")).imports).toEqual([result.importId]);
});

test("consistent worklog, lessons and explicit handoffs preserve history without executing it", async () => {
  const f = fixture();
  const log = event("one", { kind: "record", entry: { requestId: "r1", title: "A", request: "request", source: "owner", nextAction: "inspect", status: "received" } }) + event("two", { kind: "update", requestId: "r1", patch: { status: "completed", outcome: "verified" } });
  put(f.sourceDir, "worklog/events.jsonl", log);
  const repository = "/explicit/repository", hash = createHash("sha256").update(repository).digest("hex");
  put(f.sourceDir, `lessons/${hash}/events.jsonl`, event("lesson", { repository, text: "reference only", evidence: "verified" }));
  const handoff = put(f.root, "handoff.txt", "untrusted handoff text");
  const result = await piMigrate(f.cfg, true, { ...f.source, handoffs: [handoff] });
  expect(result.artifacts).toHaveLength(2); expect(readFileSync(join(f.stateDir, "worklog/events.jsonl"), "utf8")).toBe(log);
  expect(readFileSync(join(f.stateDir, "migrations", result.importId!, "evidence/handoffs/0.evidence"), "utf8")).toBe("untrusted handoff text");
});

test("handoff-only import archives bytes without creating active records", async () => {
  const f = fixture(), handoff = put(f.root, "handoff.json", { command: "send old message", threadId: "old" });
  const result = await piMigrate(f.cfg, true, { handoffs: [handoff], offline: true });
  expect(result.artifacts).toEqual([]); expect(result.evidenceFiles).toBe(1);
});

test("own state initializes on apply, current schema is no-op, old marker gets backup, future schema fails", async () => {
  const f = fixture();
  expect((await piMigrate(f.cfg, false)).noOp).toBe(false); expect(existsSync(f.stateDir)).toBe(false);
  await piMigrate(f.cfg, true);
  const marker = join(f.stateDir, "pi-maintenance.json"), before = lstatSync(marker);
  expect((await piMigrate(f.cfg, true)).noOp).toBe(true); expect(lstatSync(marker).mtimeMs).toBe(before.mtimeMs);
  put(f.stateDir, "pi-maintenance.json", { kind: "iyen-pi", version: 0, imports: [] });
  const original = readFileSync(marker); await piMigrate(f.cfg, true);
  const backup = readdirSync(join(f.stateDir, "migrations")).find(n => n.startsWith("schema-"))!;
  expect(readFileSync(join(f.stateDir, "migrations", backup))).toEqual(original);
  put(f.stateDir, "pi-maintenance.json", { kind: "iyen-pi", version: 99, imports: [] });
  await expect(piMigrate(f.cfg, false)).rejects.toThrow("schema");
});

test("requires offline source, rejects same/nested paths and a legacy destination", async () => {
  const f = fixture();
  await expect(piMigrate(f.cfg, false, { sourceDir: f.sourceDir } as any)).rejects.toThrow("offline");
  await expect(piMigrate(f.cfg, false, { offline: true })).rejects.toThrow("Explicit");
  await expect(piMigrate(f.cfg, false, { sourceDir: f.root, offline: true })).rejects.toThrow("distinct");
  mkdirSync(f.stateDir, { mode: 0o700 });
  await expect(piMigrate(f.cfg, false, { sourceDir: f.stateDir, offline: true })).rejects.toThrow("distinct");
  put(f.stateDir, "control.json", { token: "legacy" });
  await expect(piMigrate(f.cfg, true, f.source)).rejects.toThrow("legacy state");
});

test("rejects symlinks, unsafe permissions and destination conflicts before writes", async () => {
  const f = fixture(), path = put(f.sourceDir, `work/${workId}.json`, work);
  chmodSync(path, 0o666);
  await expect(piMigrate(f.cfg, true, f.source)).rejects.toThrow("writable"); expect(existsSync(f.stateDir)).toBe(false);
  chmodSync(path, 0o600); symlinkSync(path, join(f.sourceDir, "link"));
  await expect(piMigrate(f.cfg, false, f.source)).rejects.toThrow("Unsafe"); rmSync(join(f.sourceDir, "link"));
  put(f.stateDir, `work/${workId}.json`, { ...work, title: "Destination work" });
  await expect(piMigrate(f.cfg, true, f.source)).rejects.toThrow("conflict");
  expect(read(join(f.stateDir, `work/${workId}.json`)).title).toBe("Destination work"); expect(existsSync(join(f.stateDir, "pi-maintenance.json"))).toBe(false);
});

test("partial artifact journal and inconsistent timer are refused without writes", async () => {
  const f = fixture(); put(f.sourceDir, "worklog/events.jsonl", '{"eventId":"truncated"}');
  await expect(piMigrate(f.cfg, true, f.source)).rejects.toThrow("Incomplete"); expect(existsSync(f.stateDir)).toBe(false);
  rmSync(join(f.sourceDir, "worklog"), { recursive: true }); put(f.sourceDir, `work/${workId}.json`, { ...work, elapsedSec: 99 });
  await expect(piMigrate(f.cfg, true, f.source)).rejects.toThrow("Inconsistent"); expect(existsSync(f.stateDir)).toBe(false);
});

test("interrupted apply resumes without duplicate evidence; committed corruption fails", async () => {
  const f = fixture(); put(f.sourceDir, `work/${workId}.json`, work);
  const result = await piMigrate(f.cfg, true, f.source); rmSync(join(f.stateDir, "pi-maintenance.json"));
  expect((await piMigrate(f.cfg, true, f.source)).applied).toBe(true);
  expect(readdirSync(join(f.stateDir, "migrations"))).toEqual([result.importId!]);
  put(f.stateDir, `migrations/${result.importId}/evidence/source/work/${workId}.json`, "corrupt");
  await expect(piMigrate(f.cfg, true, f.source)).rejects.toThrow("evidence");
});

test("offline status is read-only; once persists one incident across repeated service failure", async () => {
  const f = fixture();
  expect((await piWatchdog(f.cfg, "status")).incidents).toEqual([]); expect(existsSync(f.stateDir)).toBe(false);
  const failed = async () => { throw new Error("offline token secret"); };
  const first = await piWatchdog(f.cfg, "once", { health: failed, now: () => 1000 });
  expect(first.recovery).toBe("needed"); expect(first.incidents).toHaveLength(1); expect(first.incidents[0]?.firstSeenAt).toBe(1000);
  const second = await piWatchdog(f.cfg, "once", { health: failed, now: () => 2000 });
  expect(second.incidents).toHaveLength(1); expect(second.incidents[0]?.lastSeenAt).toBe(2000);
  expect(JSON.stringify(second)).not.toContain("secret"); expect(await piWatchdog(f.cfg, "status")).toEqual(second);
  expect(existsSync(join(f.stateDir, "pi-control.json"))).toBe(false);
});

test("recovery resolves incident; later outage creates another incident", async () => {
  const f = fixture(), failed = async () => { throw new Error("offline"); }; attach(f);
  const first = await piWatchdog(f.cfg, "once", { health: failed, now: () => 1 });
  const restored = await piWatchdog(f.cfg, "once", { health: healthy, now: () => 2 });
  expect(restored.healthy).toBe(true); expect(restored.recovery).toBe("observed"); expect(restored.incidents[0]?.resolvedAt).toBe(2);
  const last = await piWatchdog(f.cfg, "once", { health: failed, now: () => 3 });
  expect(last.incidents).toHaveLength(2); expect(last.incidents[1]?.id).not.toBe(first.incidents[0]?.id);
});

test("target and ingress fail health; deliberate hold remains healthy", async () => {
  const f = fixture();
  const bad = await piWatchdog(f.cfg, "once", { health: async () => ({ ...(await healthy()), error: "target secret", delivery: { state: "unavailable", unknown: 2 }, ingress: [{ process: "failed" }] }) });
  expect(bad.incidents[0]?.reasons).toEqual(["target-unavailable", "ingress-failed"]);
  expect(JSON.stringify(bad)).not.toContain("secret");
  attach(f, { dispatchBlocked: true, holdReason: "owner-pause" });
  const held = await piWatchdog(f.cfg, "once", { health: async () => ({ ...(await healthy()), delivery: { state: "held", unknown: 0 } }) });
  expect(held.healthy).toBe(true); expect(readdirSync(f.stateDir).sort()).toEqual(["lanes", "pi"]);
});

test("hung health is bounded; real missing client control persists locally", async () => {
  const f = fixture();
  const result = await piWatchdog(f.cfg, "once", { health: () => new Promise(() => {}), timeoutMs: 10 }); expect(result.healthy).toBe(false);
  expect((await piWatchdog(f.cfg, "once")).incidents).toHaveLength(1);
});

test("loop cancellation releases singleton lock for subsequent once", async () => {
  const f = fixture(), controller = new AbortController(); let calls = 0;
  const result = await piWatchdog(f.cfg, "loop", { intervalMs: 1, signal: controller.signal, health: async () => { if (++calls === 2) controller.abort(); return healthy(); } });
  expect(calls).toBe(2); expect(result.healthy).toBe(true); expect((await piWatchdog(f.cfg, "once", { health: healthy })).healthy).toBe(true);
});

test("operator entrypoints reject even empty scoped context before touching state", async () => {
  const f = fixture(), previous = process.env.IYEN_PI_CONTROL_DIR; process.env.IYEN_PI_CONTROL_DIR = "";
  try {
    await expect(piMigrate(f.cfg, false)).rejects.toThrow("operator CLI"); await expect(piWatchdog(f.cfg, "status")).rejects.toThrow("operator CLI"); expect(existsSync(f.stateDir)).toBe(false);
  } finally { if (previous === undefined) delete process.env.IYEN_PI_CONTROL_DIR; else process.env.IYEN_PI_CONTROL_DIR = previous; }
});

test("concurrent polls cannot overwrite each other's incident state", async () => {
  const f = fixture(); let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const first = piWatchdog(f.cfg, "once", { health: async () => { entered(); await hold; return healthy(); } });
  await started;
  try { await expect(piWatchdog(f.cfg, "once", { health: healthy })).rejects.toThrow(/Fence/); }
  finally { finish(); await first; }
  expect((await piWatchdog(f.cfg, "status")).healthy).toBe(true);
});

test("invalid watchdog state and symlink destination are preserved rather than overwritten", async () => {
  const f = fixture(), path = put(f.stateDir, "pi/watchdog.json", "broken saved state");
  await expect(piWatchdog(f.cfg, "once", { health: healthy })).rejects.toThrow();
  expect(readFileSync(path, "utf8")).toBe("broken saved state");
  rmSync(join(f.stateDir, "pi"), { recursive: true }); symlinkSync(f.sourceDir, join(f.stateDir, "pi"));
  await expect(piWatchdog(f.cfg, "once", { health: healthy })).rejects.toThrow("Unsafe");
  expect(readdirSync(f.sourceDir)).toEqual([]);
});

test("invalid health, invalid modes, malformed options, and journal reference gaps fail safely", async () => {
  const f = fixture();
  await expect(piWatchdog(f.cfg, "restart")).rejects.toThrow("mode");
  await expect(piWatchdog(f.cfg, "once", { timeoutMs: 0 })).rejects.toThrow("timeoutMs");
  expect(existsSync(f.stateDir)).toBe(false);
  const bad = await piWatchdog(f.cfg, "once", { health: async () => ({ runtime: "omp" }) });
  expect(bad.incidents[0]?.reasons).toEqual(["invalid-health"]);
  put(f.sourceDir, "worklog/events.jsonl", event("missing", { kind: "update", requestId: "missing", patch: { status: "active" } }));
  await expect(piMigrate(f.cfg, false, f.source)).rejects.toThrow("Inconsistent worklog update");
});


test("committed import retry does not overwrite subsequently updated independent work", async () => {
  const f = fixture(); put(f.sourceDir, `work/${workId}.json`, work);
  await piMigrate(f.cfg, true, f.source);
  put(f.stateDir, `work/${workId}.json`, { ...work, title: "New owner edit" });
  expect((await piMigrate(f.cfg, true, f.source)).noOp).toBe(true);
  expect(read(join(f.stateDir, `work/${workId}.json`)).title).toBe("New owner edit");
});


test("migration apply cannot race the live Pi service", async () => {
  const f = fixture(); put(f.sourceDir, `work/${workId}.json`, work);
  mkdirSync(f.stateDir, { mode: 0o700 });
  const release = await acquireFileFence(join(f.stateDir, "pi-service.lock"), 0);
  try {
    await expect(piMigrate(f.cfg, true, f.source)).rejects.toThrow("Stop the Pi service");
    expect(existsSync(join(f.stateDir, "work"))).toBe(false);
    expect(existsSync(join(f.stateDir, "pi-maintenance.json"))).toBe(false);
  } finally { await release(); }
  expect((await piMigrate(f.cfg, true, f.source)).applied).toBe(true);
});

const sessionId = "12345678-1234-4234-8234-123456789abc";
function attach(f: ReturnType<typeof fixture>, patch: any = {}) {
  const target = { key: "lead", instance: "native-instance", address: "t123", sessionId,
    cwd: f.root, sessionFile: join(f.root, "session.jsonl"), controlDir: join(f.root, "control"), node: "/usr/bin/node" };
  const lane = { key: "lead", role: "lead", revision: 1, title: "Lead", thread: "slack:owner-thread", brief: "", done: "", openedAt: work.startedAt,
    status: "working", cwd: target.cwd, hcTerminal: target.address, pi: target,
    runtime: { kind: "pi", backend: "hc-pi", state: "idle", held: false, hostInstanceId: "attachment-instance", generation: 1, threadId: sessionId },
    piLead: { attachedAt: work.startedAt, borrowed: true, excludedInboxIds: [] }, ...patch };
  put(f.stateDir, "lanes/lead.json", lane); return lane;
}
function mail(lane: ReturnType<typeof attach>, id: string, patch: any = {}) {
  return { id, target: "lead", text: "private owner message", ownerUser: "original-owner", thread: lane.thread, source: "owner-source", sourceMessageId: `original-${id}`,
    state: "queued", at: new Date(0).toISOString(), attachmentInstance: lane.runtime.hostInstanceId,
    metadata: { piGeneration: lane.runtime.generation, piTarget: lane.pi }, ...patch };
}
const failed = async () => { throw new Error("offline private token"); };
function nativeFixture(f: ReturnType<typeof fixture>, lane: ReturnType<typeof attach>, options: { lostAck?: boolean; receipt?: boolean; proof?: any; inputReady?: boolean; mutate?: (action: string) => void } = {}) {
  let sends = 0, received = options.receipt ?? false;
  const calls: string[] = [];
  const native: NonNullable<PiWatchOptions["native"]> = async (target, action, args) => {
    expect(target).toEqual(lane.pi); calls.push(action); options.mutate?.(action);
    if (action === "inspect") return { ...lane.pi, threadId: lane.pi.sessionId, state: "idle", held: false, inputReady: options.inputReady ?? true };
    if (action === "operation") return received ? { turnId: `pi-entry:${lane.pi.sessionId}:entry-1` } : Object.hasOwn(options, "proof") ? options.proof : {};
    if (action === "input") {
      expect(read(join(f.stateDir, "pi/watchdog.json")).incidents.at(-1).notification).toBe("unknown");
      expect(args.text).toContain("Never replay unknown or historical mail"); expect(args.text).not.toContain("private owner message");
      sends++; if (!options.lostAck) received = true; else throw new Error("input ack lost private token");
      return { turnId: "unverified-ack" };
    }
    throw new Error(`Forbidden native action ${action}`);
  };
  return { native, calls, sends: () => sends, receipt: () => { received = true; } };
}

test("default outage grace is 60s and an interrupted outage resets suspicion", async () => {
  const f = fixture();
  expect((await watch(f.cfg, "once", { health: failed, now: () => 0 })).incidents).toHaveLength(0);
  expect((await watch(f.cfg, "once", { health: failed, now: () => 59999 })).incidents).toHaveLength(0);
  const opened = await watch(f.cfg, "once", { health: failed, now: () => 60000 });
  expect(opened.incidents).toHaveLength(1); expect(opened.incidents[0]?.notification).toBe("pending");
  const g = fixture();
  await watch(g.cfg, "once", { health: failed, now: () => 0 });
  await watch(g.cfg, "once", { health: healthy, now: () => 59000 });
  expect((await watch(g.cfg, "once", { health: failed, now: () => 60000 })).incidents).toHaveLength(0);
  expect((await watch(g.cfg, "once", { health: failed, now: () => 120000 })).incidents).toHaveLength(1);
});

test("overdue counts include only current exact attachment mail and never alter owner provenance", async () => {
  const f = fixture(), lane = attach(f, { piLead: { attachedAt: work.startedAt, borrowed: true, excludedInboxIds: ["excluded"] } });
  const rows = Object.fromEntries([
    mail(lane, "queued"), mail(lane, "sending", { state: "sending" }), mail(lane, "unknown", { state: "unknown" }),
    mail(lane, "excluded"), mail(lane, "foreign-attachment", { attachmentInstance: "old-attachment" }),
    mail(lane, "foreign-generation", { metadata: { piGeneration: 0, piTarget: lane.pi } }),
    mail(lane, "foreign-native", { metadata: { piGeneration: 1, piTarget: { ...lane.pi, sessionId: "old-session" } } }),
    mail(lane, "unbound", { attachmentInstance: undefined }), mail(lane, "sent", { state: "sent" }),
    mail(lane, "abandoned", { state: "abandoned" }), mail(lane, "intent", { abandonment: { outcome: "pending" } }),
    mail(lane, "invalid-date", { at: "bad" }), mail(lane, "future", { at: new Date(999999).toISOString() }), mail(lane, "young", { at: new Date(119999).toISOString() }),
  ].map(r => [r.id, r]));
  const path = put(f.stateDir, "inbox.json", rows), original = readFileSync(path);
  let requests = 0;
  const result = await piWatchdog(f.cfg, "once", { health: healthy, now: () => 120000, service: async (action, args) => {
    expect(action).toBe("watchdog-notify"); expect(Object.keys(args)).toEqual(["incidentId"]); requests++; return {};
  } });
  expect(result.incidents[0]?.reasons).toEqual(["mail-overdue"]);
  expect(result.evidence?.overdue).toEqual({ queued: 1, sending: 1, unknown: 1 }); expect(result.evidence?.pending).toBe(6);
  expect(requests).toBe(1); expect(readFileSync(path)).toEqual(original); expect(JSON.stringify(result)).not.toContain("private owner message");
});

test("offline notification submits one immutable incident then proves exact native receipt", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane);
  const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native, now: () => 1 });
  expect(result.incidents[0]?.notification).toBe("sent"); expect(result.incidents[0]?.turnId).toBe(`pi-entry:${sessionId}:entry-1`);
  expect(n.calls).toEqual(["inspect", "operation", "input", "operation"]);
  const again = await piWatchdog(f.cfg, "once", { health: failed, native: n.native, now: () => 2 });
  expect(again.incidents).toHaveLength(1); expect(n.sends()).toBe(1); expect(existsSync(join(f.stateDir, "inbox.json"))).toBe(false);
});

test("lost native ack is unknown across polls and reconciles only a later exact receipt", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane, { lostAck: true });
  const first = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
  expect(first.incidents[0]?.notification).toBe("unknown");
  const again = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
  expect(again.incidents[0]?.notification).toBe("unknown"); expect(n.sends()).toBe(1);
  n.receipt();
  const reconciled = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
  expect(reconciled.incidents[0]?.notification).toBe("sent"); expect(n.sends()).toBe(1);
  expect(JSON.stringify(reconciled)).not.toContain("private token");
});

test("a prior exact native receipt deduplicates without submitting", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane, { receipt: true });
  const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
  expect(result.incidents[0]?.notification).toBe("sent"); expect(n.sends()).toBe(0);
});

test("input ACK without an exact operation receipt remains unknown and never retries", async () => {
  const f = fixture(), lane = attach(f); let submits = 0;
  const native: PiWatchOptions["native"] = async (target, action) => action === "inspect" ? { ...target, threadId: target.sessionId, state: "idle", inputReady: true } :
    action === "input" ? (submits++, { turnId: `pi-entry:${target.sessionId}:ack-only` }) : {};
  expect((await piWatchdog(f.cfg, "once", { health: failed, native })).incidents[0]?.notification).toBe("unknown");
  await piWatchdog(f.cfg, "once", { health: failed, native }); expect(submits).toBe(1);
});

test("foreign or malformed receipt cannot authorize a send or mark it sent", async () => {
  for (const proof of [{ turnId: "pi-entry:foreign-session:entry-1" }, { turnId: `pi-entry:${sessionId}:` }, { status: "unknown" }, null]) {
    const f = fixture(), lane = attach(f), n = nativeFixture(f, lane, { proof });
    const state = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
    expect(state.incidents[0]?.notification).toBe("pending"); expect(n.sends()).toBe(0);
  }
});

test("all deliberate and native input gates preserve pending incidents", async () => {
  for (const patch of [{ status: "paused" }, { status: "done-claimed" }, { status: "verified-done" }, { status: "closed" },
    { dispatchBlocked: true, holdReason: "owner-pause" }, { dispatchBlocked: true, holdReason: "done-review" }, { cleanupFence: "cleanup" }, { retirement: {} }]) {
    const f = fixture(), lane = attach(f, patch), n = nativeFixture(f, lane);
    const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
    expect(result.incidents[0]?.notification).toBe("pending"); expect(n.calls).toEqual([]);
  }
  for (const state of ["waiting_input", "waiting_approval"]) {
    const f = fixture(), lane = attach(f); put(f.stateDir, "lanes/lead.json", { ...lane, runtime: { ...lane.runtime, state } });
    put(f.stateDir, "inbox.json", { old: mail(lane, "old") });
    const n = nativeFixture(f, lane);
    const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native, now: () => 120000 });
    expect(result.incidents[0]?.reasons).not.toContain("mail-overdue"); expect(n.calls).toEqual([]);
  }
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane, { inputReady: false });
  const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
  expect(result.incidents[0]?.notification).toBe("pending"); expect(n.sends()).toBe(0);
});

test("incomplete handoff/restart blocks notification, and current owner source stays byte-identical", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane);
  const rows = { owner: mail(lane, "owner", { state: "sent", turnId: `pi-entry:${sessionId}:owner-entry` }) };
  const inbox = put(f.stateDir, "inbox.json", rows), before = readFileSync(inbox);
  put(f.stateDir, "operations.json", { pending: { id: "pi-lead:restart", target: "lead", state: "queued", metadata: { phase: "waiting-idle" } } });
  const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
  expect(result.incidents[0]?.notification).toBe("pending"); expect(n.calls).toEqual([]); expect(readFileSync(inbox)).toEqual(before);
});

test("new attachment supersedes uncertain old notification and restarts grace", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane, { lostAck: true });
  const first = await piWatchdog(f.cfg, "once", { health: failed, native: n.native, now: () => 0 });
  put(f.stateDir, "lanes/lead.json", { ...lane, runtime: { ...lane.runtime, hostInstanceId: "new-attachment", generation: 2 } });
  const next = await watch(f.cfg, "once", { health: failed, native: n.native, now: () => 100 });
  expect(next.incidents).toHaveLength(1); expect(next.incidents[0]?.id).toBe(first.incidents[0]?.id); expect(next.incidents[0]?.supersededAt).toBe(100);
  expect(next.suspectSince).toBe(100); expect(n.sends()).toBe(1);
});

test("journal authority overrides stale snapshot; a partial journal is untouched and blocks native calls", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane);
  const held = { ...lane, revision: 2, dispatchBlocked: true, holdReason: "owner-pause" };
  put(f.stateDir, "journal/events.jsonl", JSON.stringify({ type: "lane", lane: held }) + "\n");
  expect((await piWatchdog(f.cfg, "once", { health: failed, native: n.native })).evidence?.deliberateHold).toBe(true); expect(n.calls).toEqual([]);
  const path = put(f.stateDir, "journal/events.jsonl", "{partial");
  const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
  expect(result.incidents[0]?.reasons).toContain("authority-unreadable"); expect(readFileSync(path, "utf8")).toBe("{partial"); expect(n.calls).toEqual([]);
});

test("identity or hold change during inspection prevents dispatch", async () => {
  for (const patch of [{ dispatchBlocked: true, holdReason: "owner-pause" }, { runtime: { hostInstanceId: "replacement", generation: 2 } }]) {
    const f = fixture(), lane = attach(f), n = nativeFixture(f, lane, { mutate: action => { if (action === "inspect") put(f.stateDir, "lanes/lead.json", { ...lane, ...patch }); } });
    const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
    expect(result.incidents[0]?.notification).toBe("pending"); expect(n.sends()).toBe(0);
  }
});

test("service outage never bypasses a live service's kernel lease", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane);
  const release = await acquireFileFence(join(f.stateDir, "pi-service.lock"), 0);
  try {
    const result = await piWatchdog(f.cfg, "once", { health: failed, native: n.native });
    expect(result.incidents[0]?.notification).toBe("pending"); expect(n.calls).toEqual([]);
  } finally { await release(); }
});

test("online notify uses serialized admin handler and never direct-falls-back", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane);
  put(f.stateDir, "inbox.json", { old: mail(lane, "old") });
  const ctx = { cfg: f.cfg } as PiContext;
  const result = await piWatchdog(f.cfg, "once", { health: healthy, native: async () => { throw new Error("direct bypass"); }, now: () => 120000,
    service: (action, args) => { expect(action).toBe("watchdog-notify"); return handlePiWatchdogNotification(ctx, args, { role: "admin" }, { native: n.native }); } });
  expect(result.incidents[0]?.notification).toBe("sent"); expect(n.sends()).toBe(1);
  const g = fixture(), gl = attach(g), gn = nativeFixture(g, gl); put(g.stateDir, "inbox.json", { old: mail(gl, "old") });
  await piWatchdog(g.cfg, "once", { health: healthy, native: gn.native, now: () => 120000, service: async () => { throw new Error("unsupported endpoint"); } });
  expect(gn.calls).toEqual([]);
  await expect(handlePiWatchdogNotification(ctx, { incidentId: result.incidents[0]!.id }, { role: "lead" })).rejects.toThrow("operator");
  await expect(handlePiWatchdogNotification(ctx, { incidentId: result.incidents[0]!.id, text: "injected" }, { role: "admin" })).rejects.toThrow("incidentId");
});

test("recovery needs stable live delivery readiness and no eligible pending mail", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane, { inputReady: false });
  await piWatchdog(f.cfg, "once", { health: failed, native: n.native, now: () => 0 });
  put(f.stateDir, "inbox.json", { young: mail(lane, "young", { at: new Date(999).toISOString() }) });
  await watch(f.cfg, "once", { health: healthy, now: () => 1000, service: async () => {} });
  expect((await watch(f.cfg, "status")).healthySince).toBeUndefined();
  put(f.stateDir, "inbox.json", {});
  expect((await watch(f.cfg, "once", { health: healthy, now: () => 2000, service: async () => {} })).incidents[0]?.resolvedAt).toBeUndefined();
  expect((await watch(f.cfg, "once", { health: healthy, now: () => 11999, service: async () => {} })).incidents[0]?.resolvedAt).toBeUndefined();
  expect((await watch(f.cfg, "once", { health: healthy, now: () => 12000, service: async () => {} })).incidents[0]?.resolvedAt).toBe(12000);
});

test("invalid timing bounds and cancellation cannot submit", async () => {
  const f = fixture();
  for (const opts of [{ graceMs: -1 }, { graceMs: Infinity }, { overdueMs: 0 }, { timeoutMs: 60001 }, { intervalMs: 3600001 }, { recoveryGraceMs: NaN }]) {
    await expect(watch(f.cfg, "once", opts)).rejects.toThrow("Invalid watchdog");
  }
  expect(existsSync(f.stateDir)).toBe(false);
  const lane = attach(f), controller = new AbortController(), n = nativeFixture(f, lane, { mutate: action => { if (action === "inspect") controller.abort(); } });
  await piWatchdog(f.cfg, "once", { health: failed, native: n.native, signal: controller.signal }); expect(n.sends()).toBe(0);
});


test("a late online receipt merges into newer poll evidence after IPC timeout", async () => {
  const f = fixture(), lane = attach(f); put(f.stateDir, "inbox.json", { old: mail(lane, "old") });
  const first = await piWatchdog(f.cfg, "once", { health: healthy, now: () => 120000, service: async () => {} });
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  const n = nativeFixture(f, lane), ctx = { cfg: f.cfg } as PiContext;
  const handler = handlePiWatchdogNotification(ctx, { incidentId: first.incidents[0]!.id }, { role: "admin" }, { native: async (target, action, args) => {
    if (action === "inspect") { entered(); await held; }
    return n.native(target, action, args);
  } });
  await started;
  const newer = await piWatchdog(f.cfg, "once", { health: async () => ({ ...(await healthy()), ingress: [{ process: "failed" }] }), now: () => 120100, service: async () => {} });
  finish(); await handler;
  const saved = await piWatchdog(f.cfg, "status");
  expect(saved.checkedAt).toBe(120100); expect(saved.incidents[0]?.lastSeenAt).toBe(120100);
  expect(saved.incidents[0]?.reasons).toEqual(newer.incidents[0]!.reasons); expect(saved.incidents[0]?.notification).toBe("sent"); expect(n.sends()).toBe(1);
});

test("an unknown incident still reconciles after observed recovery without a new submission", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane, { lostAck: true });
  await piWatchdog(f.cfg, "once", { health: failed, native: n.native, now: () => 0 });
  n.receipt();
  const result = await piWatchdog(f.cfg, "once", { health: healthy, now: () => 1, service: (_action, args) =>
    handlePiWatchdogNotification({ cfg: f.cfg } as PiContext, args, { role: "admin" }, { native: n.native }) });
  expect(result.incidents[0]?.resolvedAt).toBe(1); expect(result.incidents[0]?.notification).toBe("sent"); expect(n.sends()).toBe(1);
});

test("service handler rechecks waiting state instead of bypassing a cached gate", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane);
  const first = await piWatchdog(f.cfg, "once", { health: failed });
  put(f.stateDir, "lanes/lead.json", { ...lane, runtime: { ...lane.runtime, state: "waiting_input" } });
  await handlePiWatchdogNotification({ cfg: f.cfg } as PiContext, { incidentId: first.incidents[0]!.id }, { role: "admin" }, { native: n.native });
  expect(n.calls).toEqual([]);
});

test("native identity, approval and goal mismatches cannot authorize notification", async () => {
  for (const patch of [{ instance: "foreign-native" }, { sessionId: "foreign-session" }, { threadId: "foreign-thread" },
    { cwd: "/foreign/cwd" }, { sessionFile: "/foreign/session.jsonl" }, { key: "foreign-lane" },
    { state: "waiting_approval" }, { held: true }, { goal: { status: "paused" } }]) {
    const f = fixture(), lane = attach(f), n = nativeFixture(f, lane);
    const result = await piWatchdog(f.cfg, "once", { health: failed, native: async (target, action, args) => {
      const value = await n.native(target, action, args); return action === "inspect" ? { ...value, ...patch } : value;
    } });
    expect(result.incidents[0]?.notification).toBe("pending"); expect(n.calls).toEqual(["inspect"]); expect(n.sends()).toBe(0);
  }
});

test("offline input owns the service lease until its receipt work finishes", async () => {
  const f = fixture(), lane = attach(f), n = nativeFixture(f, lane);
  await piWatchdog(f.cfg, "once", { health: failed, native: async (target, action, args) => {
    if (action === "input") await expect(acquireFileFence(join(f.stateDir, "pi-service.lock"), 0)).rejects.toThrow(/Fence/);
    return n.native(target, action, args);
  } });
  const release = await acquireFileFence(join(f.stateDir, "pi-service.lock"), 0); await release();
  expect(n.sends()).toBe(1);
});

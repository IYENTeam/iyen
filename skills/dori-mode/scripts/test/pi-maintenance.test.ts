import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { acquireFileFence } from "../src/binding-fence.ts";
import { piMigrate, piWatchdog } from "../src/pi/maintenance.ts";
import type { PiConfig } from "../src/pi/types.ts";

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
  const f = fixture(), failed = async () => { throw new Error("offline"); };
  const first = await piWatchdog(f.cfg, "once", { health: failed, now: () => 1 });
  const restored = await piWatchdog(f.cfg, "once", { health: healthy, now: () => 2 });
  expect(restored.healthy).toBe(true); expect(restored.recovery).toBe("observed"); expect(restored.incidents[0]?.resolvedAt).toBe(2);
  const last = await piWatchdog(f.cfg, "once", { health: failed, now: () => 3 });
  expect(last.incidents).toHaveLength(2); expect(last.incidents[1]?.id).not.toBe(first.incidents[0]?.id);
});

test("target, ingress and unknown delivery fail health; deliberate hold remains healthy", async () => {
  const f = fixture();
  const bad = await piWatchdog(f.cfg, "once", { health: async () => ({ ...(await healthy()), error: "target secret", delivery: { state: "unavailable", unknown: 2 }, ingress: [{ process: "failed" }] }) });
  expect(bad.incidents[0]?.reasons).toEqual(["target-unavailable", "delivery-outcome-unknown", "ingress-failed"]);
  expect(JSON.stringify(bad)).not.toContain("secret");
  const held = await piWatchdog(f.cfg, "once", { health: async () => ({ ...(await healthy()), delivery: { state: "held", unknown: 0 } }) });
  expect(held.healthy).toBe(true); expect(readdirSync(f.stateDir).sort()).toEqual(["pi"]);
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

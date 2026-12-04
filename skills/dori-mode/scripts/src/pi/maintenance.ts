import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { acquireFileFence } from "../binding-fence.ts";
import { atomicJson } from "../journal.ts";
import { piClient } from "./client.ts";
import type { PiConfig } from "./types.ts";

const VERSION = 1;
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const scopedVariables = ["DORI_CONTEXT", "DORI_LANE_KEY", "DORI_LANE_TOKEN", "IYEN_PI_CONTROL_DIR", "IYEN_PI_INSTANCE", "IYEN_PI_CONTEXT", "IYEN_PI_LANE_TOKEN", "IYEN_PI_HOST"];
/** These are local operator commands, never service-routed lane capabilities. */
function operatorOnly() {
  if (scopedVariables.some(key => process.env[key] !== undefined)) throw new Error("Pi maintenance requires the operator CLI, outside a scoped agent session");
}
function safe(path: string, directory: boolean) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error(`Unsafe maintenance path: ${path}`);
  if (process.getuid && stat.uid !== process.getuid()) throw new Error(`Maintenance path has another owner: ${path}`);
  if (stat.mode & 0o022) throw new Error(`Maintenance path is writable by other users: ${path}`);
  return stat;
}
// Inspect existing descendants without following symlinks. Never chmod user data.
function safeBelow(root: string, path: string) {
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("Maintenance path escapes state directory");
  let cursor = root;
  if (existsSync(cursor)) safe(cursor, true);
  for (const part of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    // lstat also detects dangling links, unlike existsSync.
    try { const s = lstatSync(cursor); safe(cursor, s.isDirectory()); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
function stateRoot(cfg: PiConfig) {
  const path = cfg.common.stateDir;
  if (!isAbsolute(path)) throw new Error("Absolute Pi stateDir required");
  // Canonicalize ancestors, but reject a symlink at the state root itself.
  const canonical = (p: string): string => {
    if (existsSync(p)) { safe(p, true); return realpathSync(p); }
    try { if (lstatSync(p).isSymbolicLink()) throw new Error("Symlink state directory"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return join(realAncestor(dirname(p)), relative(dirname(p), p));
  };
  return canonical(resolve(path));
}
function realAncestor(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  return join(realAncestor(dirname(path)), relative(dirname(path), path));
}
function privateDir(root: string, path: string) {
  safeBelow(root, path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  safeBelow(root, path);
}
function json(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
type Schema = { kind: "iyen-pi"; version: number; imports: string[] };
function schema(root: string): Schema | null {
  const path = join(root, "pi-maintenance.json"); safeBelow(root, path);
  if (!existsSync(path)) return null;
  const value = json(path);
  if (value?.kind !== "iyen-pi" || !Number.isInteger(value.version) || value.version < 0 || value.version > VERSION || !Array.isArray(value.imports) || value.imports.some((x: unknown) => typeof x !== "string" || !/^[a-f0-9]{64}$/.test(x))) throw new Error("Unsupported Pi maintenance schema");
  return value;
}
export type PiMigrationSource = { sourceDir?: string; handoffs?: string[]; offline: true };
type FileImage = { path: string; data: Buffer; hash: string };
type Snapshot = { sourceDir?: string; handoffs: string[]; files: FileImage[]; id: string };
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
function snapshot(root: string, input: PiMigrationSource): Snapshot {
  if (input.offline !== true) throw new Error("Legacy import requires offline:true: stop source and destination services first");
  if (input.sourceDir !== undefined && (typeof input.sourceDir !== "string" || !isAbsolute(input.sourceDir))) throw new Error("Explicit absolute sourceDir required");
  if (input.handoffs !== undefined && (!Array.isArray(input.handoffs) || input.handoffs.some(p => typeof p !== "string" || !isAbsolute(p)))) throw new Error("Explicit absolute handoff file paths required");
  if (!input.sourceDir && !input.handoffs?.length) throw new Error("Explicit sourceDir or handoffs required");
  let bytes = 0;
  const files: FileImage[] = [];
  function read(path: string, name: string) {
    const before = safe(path, false);
    bytes += before.size;
    if (bytes > 64 * 1024 * 1024 || files.length >= 10000) throw new Error("Migration snapshot exceeds 64 MiB or 10000 files");
    const data = readFileSync(path), after = safe(path, false);
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || data.length !== after.size) throw new Error("Source changed during snapshot; retry offline");
    files.push({ path: name, data, hash: digest(data) });
  }
  let sourceDir: string | undefined;
  if (input.sourceDir) {
    safe(input.sourceDir, true); sourceDir = realpathSync(input.sourceDir);
    if (overlaps(sourceDir, root)) throw new Error("Legacy source and Pi state must be distinct, non-nested directories");
    let directories = 0;
    function walk(path: string, prefix: string, depth = 0) {
      if (++directories > 10000 || depth > 64) throw new Error("Migration directory limit exceeded");
      safe(path, true);
      for (const name of readdirSync(path).sort()) {
        const child = join(path, name), s = lstatSync(child);
        if (s.isDirectory()) walk(child, `${prefix}/${name}`, depth + 1);
        else read(child, `${prefix}/${name}`); // rejects links, sockets, devices
      }
    }
    walk(sourceDir, "source");
  }
  const handoffs = [...new Set(input.handoffs ?? [])].map(path => {
    safe(path, false); return realpathSync(path);
  }).sort();
  for (const [i, path] of handoffs.entries()) {
    if (overlaps(path, root)) throw new Error("Handoff must be outside Pi state");
    read(path, `handoffs/${i}.evidence`);
  }
  const id = digest(JSON.stringify({ sourceDir, handoffs, files: files.map(f => [f.path, f.hash]) }));
  return { sourceDir, handoffs, files, id };
}
const text = (v: unknown): v is string => typeof v === "string" && Boolean(v.trim());
const date = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
function events(data: Buffer): any[] {
  const body = data.toString("utf8");
  if (body && !body.endsWith("\n")) throw new Error("Incomplete work artifact journal; preserve evidence and repair source offline");
  const ids = new Set<string>();
  return body.split("\n").filter(Boolean).map(line => {
    const row = JSON.parse(line);
    if (!text(row?.eventId) || !date(row.at) || !row.payload || ids.has(row.eventId)) throw new Error("Invalid or duplicate work artifact event");
    ids.add(row.eventId); return row;
  });
}
/** Only non-executable reference/history formats are eligible for active import. */
function artifacts(snap: Snapshot): FileImage[] {
  const result: FileImage[] = [];
  for (const file of snap.files) {
    const path = file.path.replace(/^source\//, "");
    if (/^work\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/.test(path)) {
      const w = JSON.parse(file.data.toString("utf8"));
      if (w.id !== path.slice(5, -5) || !text(w.title) || !Array.isArray(w.tags) || w.tags.some((v: unknown) => typeof v !== "string") || !date(w.startedAt) ||
        Object.keys(w).some(k => !["id", "title", "tags", "thread", "startedAt", "endedAt", "elapsedSec"].includes(k)) || (w.thread !== undefined && !text(w.thread)) ||
        ((w.endedAt !== undefined || w.elapsedSec !== undefined) && (!date(w.endedAt) || !Number.isFinite(w.elapsedSec) || w.elapsedSec < 0 || w.elapsedSec !== (Date.parse(w.endedAt) - Date.parse(w.startedAt)) / 1000))) throw new Error(`Inconsistent work timer: ${path}`);
      result.push({ ...file, path });
    } else if (path === "worklog/events.jsonl") {
      const requests = new Map<string, any>();
      for (const row of events(file.data)) {
        const p = row.payload;
        if (p.kind === "record") {
          const e = p.entry;
          if (!e || requests.has(e.requestId) || !["requestId", "title", "request", "source", "nextAction"].every(k => text(e[k])) || e.status !== "received") throw new Error("Inconsistent worklog record");
          requests.set(e.requestId, e);
        } else if (p.kind === "update") {
          const prior = requests.get(p.requestId), patch = p.patch;
          if (!prior || !patch || !Object.keys(patch).length || Object.keys(patch).some(k => !["nextAction", "status", "notes", "outcome"].includes(k) || !text(patch[k])) ||
            (patch.status && !["received", "active", "waiting", "completed", "cancelled"].includes(patch.status))) throw new Error("Inconsistent worklog update");
          const next = { ...prior, ...patch };
          if (["completed", "cancelled"].includes(next.status) && !text(next.outcome)) throw new Error("Worklog completion lacks outcome");
          requests.set(p.requestId, next);
        } else throw new Error("Unknown worklog event");
      }
      result.push({ ...file, path });
    } else if (/^lessons\/[a-f0-9]{64}\/events.jsonl$/.test(path)) {
      for (const row of events(file.data)) {
        const p = row.payload;
        if (!text(p.repository) || !isAbsolute(p.repository) || digest(p.repository) !== path.split("/")[1] || !text(p.text) || !text(p.evidence)) throw new Error("Inconsistent repository lesson");
      }
      result.push({ ...file, path });
    }
  }
  return result;
}
function compatible(root: string, files: FileImage[]) {
  for (const file of files) {
    const path = join(root, file.path); safeBelow(root, path);
    if (existsSync(path) && digest(readFileSync(path)) !== file.hash) throw new Error(`Migration destination conflict; no overwrite: ${file.path}`);
  }
}
/** Dry run never creates state, locks, backups, sockets, or service clients. */
export async function piMigrate(cfg: PiConfig, apply: boolean, handoff?: PiMigrationSource) {
  operatorOnly();
  const root = stateRoot(cfg);
  if (handoff !== undefined && (!handoff || typeof handoff !== "object" || Array.isArray(handoff))) throw new Error("Explicit migration source object required");
  // A legacy control file cannot certify an existing directory as Pi state.
  if (existsSync(join(root, "control.json")) && !existsSync(join(root, "pi-control.json"))) throw new Error("Destination appears to be legacy state; choose a distinct Pi stateDir");
  const current = schema(root), snap = handoff ? snapshot(root, handoff) : undefined, selected = snap ? artifacts(snap) : [];
  const noOp = current?.version === VERSION && (!snap || current.imports.includes(snap.id));
  const report = { version: VERSION, applied: false, noOp, stateDir: root, ...(snap ? { importId: snap.id, sourceDir: snap.sourceDir, evidenceFiles: snap.files.length } : {}), artifacts: selected.map(f => f.path), authorityImported: false };
  if (noOp && snap) {
    const archive = join(root, "migrations", snap.id);
    safeBelow(root, join(archive, "manifest.json"));
    if (!existsSync(join(archive, "manifest.json")) || json(join(archive, "manifest.json")).id !== snap.id) throw new Error("Committed migration evidence is missing or invalid");
    for (const file of snap.files) {
      const path = join(archive, "evidence", file.path); safeBelow(root, path);
      if (!existsSync(path) || digest(readFileSync(path)) !== file.hash) throw new Error("Committed migration evidence is missing or changed");
    }
  }
  if (!noOp) compatible(root, selected);
  if (!apply || noOp) return report;
  privateDir(root, join(root, "pi"));
  const release = await acquireFileFence(join(root, "pi", "maintenance.lock"));
  let releaseService: (() => Promise<void>) | undefined;
  try {
    // Share the live Pi service's kernel fence: it cannot consume a partially
    // imported worklog, and migration cannot race a running service writer.
    safeBelow(root, join(root, "pi-service.lock"));
    try { releaseService = await acquireFileFence(join(root, "pi-service.lock"), 0); }
    catch { throw new Error("Stop the Pi service before migration apply"); }
    const latest = schema(root);
    if (latest?.version === VERSION && (!snap || latest.imports.includes(snap.id))) return { ...report, noOp: true };
    if (snap && snapshot(root, handoff!).id !== snap.id) throw new Error("Source changed before apply; retry offline");
    compatible(root, selected);
    // Immutable evidence is durably written before any eligible active artifact.
    if (snap) {
      const archive = join(root, "migrations", snap.id); privateDir(root, archive);
      for (const file of snap.files) {
        const path = join(archive, "evidence", file.path); safeBelow(root, path); privateDir(root, dirname(path));
        if (existsSync(path)) { if (digest(readFileSync(path)) !== file.hash) throw new Error("Migration evidence conflict"); }
        else writeEvidence(path, file.data);
      }
      safeBelow(root, join(archive, "manifest.json"));
      atomicJson(join(archive, "manifest.json"), { version: VERSION, id: snap.id, sourceDir: snap.sourceDir, handoffs: snap.handoffs, authorityImported: false, files: snap.files.map(f => ({ path: f.path, sha256: f.hash })), artifacts: selected.map(f => f.path) });
    }
    if (latest && latest.version !== VERSION) {
      const old = readFileSync(join(root, "pi-maintenance.json"));
      const backup = join(root, "migrations", `schema-${digest(old)}.json`); privateDir(root, dirname(backup)); safeBelow(root, backup);
      if (!existsSync(backup)) writeEvidence(backup, old);
      else if (!readFileSync(backup).equals(old)) throw new Error("Schema backup conflict");
    }
    for (const file of selected) {
      const path = join(root, file.path); privateDir(root, dirname(path));
      if (!existsSync(path)) writeEvidence(path, file.data);
    }
    // Commit marker last. Interrupted applies retain evidence and can be retried.
    atomicJson(join(root, "pi-maintenance.json"), { kind: "iyen-pi", version: VERSION, imports: [...new Set([...(latest?.imports ?? []), ...(snap ? [snap.id] : [])])] });
    return { ...report, applied: true };
  } finally { try { await releaseService?.(); } finally { await release(); } }
}
function writeEvidence(path: string, data: Buffer) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    const dir = openSync(dirname(path), "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    try { unlinkSync(tmp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

export type PiWatchState = { version: 1; checkedAt?: number; healthy?: boolean; recovery: "unchecked" | "needed" | "observed"; incidents: PiIncident[]; evidence?: Record<string, unknown> };
export type PiIncident = { id: string; firstSeenAt: number; lastSeenAt: number; resolvedAt?: number; reasons: string[]; firstEvidence: Record<string, unknown>; evidence: Record<string, unknown> };
export type PiWatchOptions = { health?: () => Promise<any>; now?: () => number; timeoutMs?: number; intervalMs?: number; signal?: AbortSignal };
function watchStatus(root: string): PiWatchState {
  const path = join(root, "pi", "watchdog.json"); safeBelow(root, path);
  if (!existsSync(path)) return { version: 1, recovery: "unchecked", incidents: [] };
  const state = json(path);
  if (state?.version !== 1 || !Array.isArray(state.incidents) || !["unchecked", "needed", "observed"].includes(state.recovery) || state.incidents.some((i: any) => !text(i?.id) || !Number.isFinite(i.firstSeenAt) || !Number.isFinite(i.lastSeenAt) || !Array.isArray(i.reasons))) throw new Error("Invalid Pi watchdog state; preserve and inspect it offline");
  return state;
}
function healthEvidence(health: any): { evidence: Record<string, unknown>; reasons: string[] } {
  if (health?.runtime !== "pi" || health.serviceReachable !== true || typeof health.phase !== "string") return { evidence: { serviceReachable: true, valid: false }, reasons: ["invalid-health"] };
  const reasons: string[] = [];
  if (health.phase !== "ready") reasons.push("service-not-ready");
  if (health.error || health.target && health.target.verified !== true || health.delivery?.state === "unavailable") reasons.push("target-unavailable");
  const unknown = health.delivery?.unknown;
  if (typeof unknown === "number" && unknown > 0) reasons.push("delivery-outcome-unknown");
  const failed = Array.isArray(health.ingress) ? health.ingress.filter((i: any) => ["failed", "error"].includes(i?.process)).length : 0;
  if (failed) reasons.push("ingress-failed");
  // Persist a bounded diagnostic summary, never tokens, input text, or commands.
  return { reasons, evidence: { serviceReachable: true, phase: health.phase.slice(0, 80), runtime: "pi", delivery: typeof health.delivery?.state === "string" ? health.delivery.state.slice(0, 80) : null, unknown: typeof unknown === "number" ? unknown : 0, ingressFailed: failed } };
}
async function poll(cfg: PiConfig, root: string, opts: PiWatchOptions): Promise<PiWatchState> {
  const previous = watchStatus(root), now = (opts.now ?? Date.now)();
  let observation: ReturnType<typeof healthEvidence>, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = opts.timeoutMs ?? 2000;
    // piClient's optional fourth timeout argument bounds its underlying IPC too.
    const health = await Promise.race([(opts.health ?? (() => piClient(cfg, "health", {}, timeout)))(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("health timeout")), timeout); })]);
    observation = healthEvidence(health);
  } catch {
    observation = { reasons: ["service-unavailable"], evidence: { serviceReachable: false } };
  } finally { if (timer) clearTimeout(timer); }
  const healthy = !observation.reasons.length, incidents = [...previous.incidents], active = incidents.find(i => i.resolvedAt === undefined);
  if (!healthy) {
    const incident = active ? { ...active, lastSeenAt: now, reasons: observation.reasons, evidence: observation.evidence } : { id: randomUUID(), firstSeenAt: now, lastSeenAt: now, reasons: observation.reasons, firstEvidence: observation.evidence, evidence: observation.evidence };
    if (active) incidents[incidents.indexOf(active)] = incident; else incidents.push(incident);
  } else if (active) incidents[incidents.indexOf(active)] = { ...active, lastSeenAt: now, resolvedAt: now, evidence: observation.evidence };
  const state: PiWatchState = { version: 1, checkedAt: now, healthy, recovery: healthy ? "observed" : "needed", incidents, evidence: observation.evidence };
  atomicJson(join(root, "pi", "watchdog.json"), state);
  return state;
}
/** Independent operator monitor; no runtime inputs, restarts, or messenger calls. */
export async function piWatchdog(cfg: PiConfig, mode: string, opts: PiWatchOptions = {}): Promise<PiWatchState> {
  operatorOnly();
  if (!["once", "loop", "status"].includes(mode)) throw new Error("Pi watchdog mode must be once, loop, or status");
  for (const [key, value] of [["timeoutMs", opts.timeoutMs], ["intervalMs", opts.intervalMs]] as const) if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new Error(`Invalid watchdog ${key}`);
  const root = stateRoot(cfg);
  if (mode === "status") return watchStatus(root);
  privateDir(root, join(root, "pi"));
  const release = await acquireFileFence(join(root, "pi", "watchdog.lock"), 0, opts.signal);
  const controller = new AbortController(), abort = () => controller.abort();
  opts.signal?.addEventListener("abort", abort, { once: true });
  if (opts.signal?.aborted) abort();
  const stop = () => controller.abort();
  if (mode === "loop") { process.on("SIGINT", stop); process.on("SIGTERM", stop); }
  try {
    let state = watchStatus(root);
    while (!controller.signal.aborted) {
      state = await poll(cfg, root, opts);
      if (mode !== "loop") break;
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); controller.signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, opts.intervalMs ?? 30000);
        controller.signal.addEventListener("abort", done, { once: true });
        if (controller.signal.aborted) done();
      });
    }
    return state;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    if (mode === "loop") { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
    await release();
  }
}

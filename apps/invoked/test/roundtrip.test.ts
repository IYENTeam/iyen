import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../../skills/dori-mode/scripts/src/config.ts";
import { watchTick } from "../../../skills/dori-mode/scripts/src/done-flow.ts";
import { statusOf, type Lane } from "../../../skills/dori-mode/scripts/src/registry.ts";
import { recordReport, type WorkerReport } from "../../../skills/dori-mode/scripts/src/reports.ts";
import { cfFlow, pollCfLane } from "../../../skills/dori-mode/scripts/src/pi/cf-lanes.ts";
import { createPiContext } from "../../../skills/dori-mode/scripts/src/pi/context.ts";
import { handleLanes } from "../../../skills/dori-mode/scripts/src/pi/lanes.ts";
import { workThreads } from "../../../skills/dori-mode/scripts/src/pi/threads.ts";
import { run } from "../../../skills/dori-mode/scripts/src/run.ts";
import type { PiConfig, PiContext } from "../../../skills/dori-mode/scripts/src/pi/types.ts";
import { call, Doubles, gate, LocalWorker, tokens, until } from "./harness.ts";

const TOKEN = "lead-token-roundtrip-aaaa", KEY = "cf-demo", operator = { role: "admin" } as const;
let dir: string, worker: LocalWorker | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cf-roundtrip-")); process.env.IYEN_CF_TEST_TOKEN = TOKEN; });
afterEach(async () => { await worker?.stop(); worker = undefined; rmSync(dir, { recursive: true, force: true }); delete process.env.IYEN_CF_TEST_TOKEN; });

const lead = (): PiContext => createPiContext({
  common: { ...defaultConfig(dir), stateDir: join(dir, "state"), cloudflare: { endpoint: worker!.url, tokenEnv: "IYEN_CF_TEST_TOKEN" } },
  local: { binary: "pi", node: process.execPath, root: dir }, machines: {},
} satisfies PiConfig);
const inbox = (ctx: PiContext) => (report: WorkerReport) => recordReport(ctx.registry, mail => ctx.inbox.put(mail), report);
const laneOf = async (ctx: PiContext) => (await ctx.registry.read(KEY)) as Lane;

test("1-3, 5: the lead launches a cf lane, polls reports across its own restart, and closes only after checking evidence", async () => {
  const result = join(dir, "result.json"), doubles = new Doubles(), hold = gate();
  doubles.turns = [call("report_milestone", { summary: "half way", evidence_refs: ["note:1"] }), call("finish", { summary: "result written", evidence_refs: [result] })];
  doubles.modelGates.set(1, hold);
  worker = await new LocalWorker(doubles, { LEAD_TOKENS: tokens({ [TOKEN]: "lead-a" }) }).start();
  let ctx = lead();
  const args = { key: KEY, kind: "cf", title: "CF demo", briefText: "Write the result file.", done: `file ${result} json:.verified=true`, allowedTools: ["notes.write"] };

  // 1: one run and one lane, even when the create response is lost and the launch is retried.
  const launched = await handleLanes(ctx, "launch", args, operator);
  expect(launched.startup).toMatch(/^STARTUP_OK cf-demo cf:[0-9a-f]{64}$/);
  const runId = launched.lane.cf.runId;
  await ctx.registry.update(KEY, lane => ({ ...lane, cf: { ...lane.cf!, runId: undefined } }));
  expect((await handleLanes(ctx, "launch", args, operator)).lane.cf.runId).toBe(runId);
  expect((await ctx.registry.list()).map(lane => [lane.key, lane.kind])).toEqual([[KEY, "cf"]]);

  // 2: the lead crashes after delivering a report but before saving its sequence, then restarts.
  await hold.started;
  expect(doubles.searches).toBe(1);
  let crash = true;
  await expect(pollCfLane(ctx, KEY, async report => {
    await inbox(ctx)(report);
    if (crash && report.eventId.endsWith(":2")) { crash = false; throw new Error("lead crashed after delivery"); }
  })).rejects.toThrow("lead crashed after delivery");
  expect((await laneOf(ctx)).cf?.lastReportSeq).toBe(1);
  ctx = lead();
  expect(await pollCfLane(ctx, KEY, inbox(ctx))).toBe(1);
  hold.release();
  await until(async () => { await pollCfLane(ctx, KEY, inbox(ctx)); return laneOf(ctx); }, lane => statusOf(lane) === "done-claimed");
  expect(ctx.inbox.list().map(mail => mail.text)).toEqual([
    `[REPORT] ${KEY} | milestone | Pinned skill skill://iyen/cf-demo (sha256 ${new Bun.CryptoHasher("sha256").update(doubles.skillText).digest("hex").slice(0, 12)}) (evidence: skill://iyen/cf-demo)`,
    `[REPORT] ${KEY} | milestone | half way (evidence: note:1)`,
    `[REPORT] ${KEY} | done | result written (evidence: ${result})`,
  ]);
  expect(ctx.inbox.list().map(mail => mail.id)).toEqual([1, 2, 3].map(seq => `report:${KEY}:cf:${runId}:${seq}`));

  // 3: done is only a claim. The completion watcher never closes a cf lane, even with valid evidence long after the claim.
  await Bun.write(result, JSON.stringify({ verified: true }));
  const later = { now: () => Date.now() + 24 * 3600_000, sleep: async () => {} };
  await watchTick({ ...cfFlow(ctx, await laneOf(ctx)), clock: later }, lane => ({ ...cfFlow(ctx, lane), clock: later }));
  expect(statusOf(await laneOf(ctx))).toBe("done-claimed");

  // 3: the lead's close re-checks the Done signals: missing evidence is an objection, valid evidence closes the lane.
  rmSync(result);
  const refused = await handleLanes(ctx, "close", { key: KEY }, operator);
  expect(refused.closed).toBe(false);
  expect(statusOf(await laneOf(ctx))).toBe("not-done");
  await Bun.write(result, JSON.stringify({ verified: true }));
  const closed = await handleLanes(ctx, "close", { key: KEY, note: "Verified result.json" }, operator);
  expect(closed).toMatchObject({ closed: true });
  const final = await laneOf(ctx);
  expect([statusOf(final), final.cf?.runStatus]).toEqual(["closed", "done"]);
});

test("cf reports reach #69's transition command with the lane role only: progress and propose, never done", async () => {
  const fakeHc = join(import.meta.dir, "../../../skills/dori-mode/scripts/test/fixtures/hc.ts"), bin = join(dir, "bin");
  chmodSync(fakeHc, 0o755);
  await Bun.$`mkdir -p ${bin}`;
  symlinkSync(fakeHc, join(bin, "hc"));
  const doubles = new Doubles(), done = `file ${join(dir, "r.json")} json:.ok=true`, id = "slack:C0CFTEST1/1796650000.000101";
  doubles.turns = [call("report_milestone", { summary: "half way" }), call("finish", { summary: "done", evidence_refs: [] })];
  worker = await new LocalWorker(doubles, { LEAD_TOKENS: tokens({ [TOKEN]: "lead-a" }) }).start();
  const ctx = lead();
  // Bun does not pass PATH changes made in a test module to children, so the fake hc gets an explicit environment.
  Object.assign(ctx, { run: ((argv, opts) => run(argv, { ...opts, env: { ...process.env as Record<string, string>, PATH: `${bin}:${process.env.PATH}`, HC_FAKE_STATE: join(dir, "hc.json") } })) as typeof run });
  const launched = await handleLanes(ctx, "launch", { key: KEY, kind: "cf", title: "CF demo", briefText: "Brief", done, thread: id }, operator);
  const record = async () => (await workThreads(ctx).rawRecords()).filter(labels => labels["th.id"] === id);
  expect((await record())[0]).toMatchObject({ "th.state": "active", "th.owner": `lane:${KEY}`, "th.kind": "holder" });
  await until(async () => { await pollCfLane(ctx, KEY, inbox(ctx)); return laneOf(ctx); }, lane => statusOf(lane) === "done-claimed");
  const labels = await record();
  expect(labels).toHaveLength(1);
  expect(labels[0]).toMatchObject({ "th.state": "active", "th.owner": `lane:${KEY}`, "th.note": `cf:${launched.lane.cf.runId.slice(0, 12)}:2`, "th.claim": done });
  expect(labels[0]!["th.end"]).toBeUndefined();
});

test("4: a revoked lead token stops polling without advancing the delivered sequence", async () => {
  const doubles = new Doubles();
  doubles.turns = [call("finish", { summary: "done", evidence_refs: [] })];
  worker = await new LocalWorker(doubles, { LEAD_TOKENS: tokens({ [TOKEN]: "lead-a" }) }).start();
  const ctx = lead();
  await handleLanes(ctx, "launch", { key: KEY, kind: "cf", title: "CF demo", briefText: "Brief", done: `file ${join(dir, "r.json")}` }, operator);
  await worker.restart({ LEAD_TOKENS: tokens({ "lead-token-replacement-bbbb": "lead-a" }) });
  await expect(pollCfLane(ctx, KEY, inbox(ctx))).rejects.toThrow("HTTP 401");
  expect((await laneOf(ctx)).cf?.lastReportSeq).toBe(0);
  expect(ctx.inbox.list()).toEqual([]);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { DeliveryDeferred, Mailbox, type Mail } from "../src/mailbox.ts";
import { toSlackCandidate } from "../src/messenger/slack-ingress.ts";
import { Registry } from "../src/registry.ts";
import { run, type Runner } from "../src/run.ts";
import { checkDone } from "../src/signals.ts";
import { auditThreads, auditWindow, ownerRequestThreads, renderAudit, writeAudit } from "../src/threads/audit.ts";
import { type Actor, type Labels, sign, threadOf } from "../src/threads/model.ts";
import { WorkThreads } from "../src/threads/service.ts";
import { HcThreadStore } from "../src/threads/store.ts";
import type { PiContext } from "../src/pi/types.ts";

// THREADS_REAL_HC=1 runs every scenario against the hc on PATH; point HC_SESSION and XDG_* at a scratch core.
const realHc = process.env.THREADS_REAL_HC === "1";
const fixture = mkdtempSync(join(tmpdir(), "threads-hc-"));
chmodSync(join(import.meta.dir, "fixtures/hc.ts"), 0o755);
symlinkSync(join(import.meta.dir, "fixtures/hc.ts"), join(fixture, "hc"));
// Child processes get an explicit environment: Bun does not pass PATH changes made inside a test module.
const hcRun: Runner = (argv, opts) => run(argv, { ...opts, env: { ...process.env as Record<string, string>,
  ...(realHc ? {} : { PATH: `${fixture}:${process.env.PATH ?? ""}` }), HC_FAKE_STATE: join(dir, "hc.json") } });

const lead: Actor = { role: "lead" };
const lane = (key: string): Actor => ({ role: "lane", key });
const key = new Uint8Array(32).fill(7);
const MIN = 60_000;
let dir: string, seq = 0;
const lanes: string[] = [];
const work = (name: string) => `slack:C0${name.toUpperCase().replace(/[^A-Z0-9]/g, "")}${++seq}/1796650000.000${100 + seq}`;

const hc = async (...args: string[]) => {
  const r = await hcRun(["hc", ...args], { timeoutMs: 15_000 });
  if (r.code !== 0) throw new Error(`hc ${args.join(" ")}: ${r.err || r.out}`);
  return r.out.trim() ? JSON.parse(r.out) : {};
};
const laneTerminal = async () => {
  const address = (await hc("run", "--bg", "--json", "--no-parent", "--no-notify", "--", "sleep", "600")).address as string;
  lanes.push(address);
  return address;
};
const records = async (id: string) => ((await hc("ls", "--all", "--json", "--label", "th.managed=1", "--label", `th.id=${id}`)).terminals as unknown[]).length;
const labelsOf = async (id: string): Promise<Labels> => {
  const [row] = (await hc("ls", "--all", "--json", "--label", "th.managed=1", "--label", `th.id=${id}`)).terminals;
  return (await hc("get", "--json", row.address)).labels;
};

type Harness = { threads: WorkThreads; at: number; notices: { id: string; text: string; thread: string }[]; posts: { thread: string; text: string }[]; recovers: string[]; recoverFails: boolean };
const harness = (at = Date.now()): Harness => {
  const h: Harness = { at, notices: [], posts: [], recovers: [], recoverFails: false } as any;
  h.threads = new WorkThreads({
    store: new HcThreadStore(hcRun), key, stateDir: dir, now: () => h.at,
    verify: evidence => checkDone(evidence, run, { cwd: dir }),
    notifyLead: async (id, text, thread) => { if (!h.notices.some(n => n.id === id)) h.notices.push({ id, text, thread }); },
    post: async (_id, thread, text) => { h.posts.push({ thread, text }); return `1796650100.${String(h.posts.length).padStart(6, "0")}`; },
    recover: async laneKey => { h.recovers.push(laneKey); if (h.recoverFails) throw new Error("spawn failed"); },
  });
  return h;
};
const noticesFor = (h: Harness, id: string) => h.notices.filter(n => n.id.startsWith(`thread:${id}:`)).map(n => n.text);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "threads-"));
  if (realHc) for (const row of (await hc("ls", "--all", "--json", "--label", "th.managed=1")).terminals) {
    if (row.state === "live") await hc("kill", "--json", row.address);
    await hc("rm", "--json", row.address).catch(() => {});
  }
});
afterEach(async () => {
  for (const address of lanes.splice(0)) await hcRun(["hc", "kill", "--json", address]);
  rmSync(dir, { recursive: true, force: true });
});

test("the legitimate flow receive → active → review → correction → approval → verified completion succeeds with one record under duplicate and concurrent requests", async () => {
  const h = harness(), id = work("flow");
  await Promise.all([1, 2, 3, 4, 5].map(() => h.threads.apply({ verb: "receive", id, title: "히어로 시안" }, lead)));
  expect(await records(id)).toBe(1);
  expect((await h.threads.apply({ verb: "take", id }, lead)).state).toBe("active");
  const review = await h.threads.ask({ verb: "wait", id, wait: "review:draft-1", nextAsk: h.at + 60 * MIN, text: "시안 검토 부탁드려요" }, lead);
  expect(review).toMatchObject({ state: "waiting_owner", wait: "review:draft-1", askTs: "1796650100.000001" });
  expect(h.posts).toEqual([{ thread: threadOf(id), text: "시안 검토 부탁드려요" }]);
  expect((await h.threads.answer(threadOf(id), "1796650200.000001", lead)).state).toBe("active");
  await h.threads.ask({ verb: "wait", id, wait: "review:draft-2", nextAsk: h.at + 60 * MIN, text: "고친 시안이에요" }, lead);
  expect((await h.threads.answer(threadOf(id), "1796650300.000001", lead)).state).toBe("active");
  writeFileSync(join(dir, "result.json"), JSON.stringify({ merged: true }));
  const done = await h.threads.apply({ verb: "done", id, end: "completed", evidence: `file ${join(dir, "result.json")} json:.merged=true` }, lead);
  expect(done).toMatchObject({ state: "done", end: "completed", owner: "lead" });
  expect(await records(id)).toBe(1);

  const raced = work("race");
  await h.threads.apply({ verb: "take", id: raced, owner: "lane:race-lane" }, lead);
  const outcomes = await Promise.allSettled([
    h.threads.apply({ verb: "block", id: raced, block: "network" }, lead),
    h.threads.apply({ verb: "handoff", id: raced, to: "lane:other-lane" }, lead),
    h.threads.apply({ verb: "receive", id: raced }, lead),
  ]);
  expect(outcomes.map(o => o.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
  expect(await records(raced)).toBe(1);
  expect((await labelsOf(raced))["th.state"]).toBe("handed_off");
});

test("invalid transitions, missing fields and out-of-role requests are refused and leave the record unchanged", async () => {
  const h = harness(), id = work("invalid");
  await h.threads.apply({ verb: "receive", id }, lead);
  const before = await labelsOf(id);
  const refused = [
    h.threads.apply({ verb: "ask", id, askTs: "1.1", nextAsk: h.at + MIN }, lead),
    h.threads.apply({ verb: "wait", id, wait: "decision:d1", nextAsk: h.at + MIN }, lead),
    h.threads.apply({ verb: "wait", id, wait: "decision:d1", askTs: "1796650000.000001", nextAsk: h.at - 1 }, lead),
    h.threads.apply({ verb: "wait", id, wait: "nap:d1", askTs: "1796650000.000001", nextAsk: h.at + MIN }, lead),
    h.threads.apply({ verb: "take", id }, lane("intruder")),
    h.threads.apply({ verb: "done", id, end: "completed", evidence: "closed acme/app#1" }, lane("intruder")),
    h.threads.apply({ verb: "block", id, block: "network" }, { role: "watcher" }),
    h.threads.apply({ verb: "done", id, end: "completed" }, lead),
    h.threads.apply({ verb: "done", id, end: "finished", evidence: "x" }, lead),
    h.threads.apply({ verb: "reopen", id, note: "1796650000.000002" }, lead),
    h.threads.apply({ verb: "handoff", id, to: "somewhere" }, lead),
    h.threads.apply({ verb: "receive", id: "slack:not-a-thread" }, lead),
  ];
  const results = await Promise.allSettled(refused);
  expect(results.map(r => r.status)).toEqual(refused.map(() => "rejected"));
  expect(await labelsOf(id)).toEqual(before);
});

test("4: the service attaches a handed-off role bot reply to the work that was handed off, and refuses bot messages elsewhere", async () => {
  const ticket = work("ticket"), [channel, root] = threadOf(ticket).slice(6).split("/") as [string, string];
  const found = toSlackCandidate({ type: "message", channel, ts: "1796650500.000100", thread_ts: root, text: "설계 올렸어요", bot_id: "BPO", user: "UPOBOT" },
    "UIYEN", () => false, (c, r) => `slack:${c}/${r}` === ticket, "BIYEN");

  const { acceptPiIngress } = await import("../src/pi/ingress.ts");
  const { workThreads } = await import("../src/pi/threads.ts");
  const cfg = { ...defaultConfig(dir), stateDir: dir, ingress: [{ id: "slack", command: ["ingress"], owners: ["UOWNER"] }] };
  const target = { key: "lead", address: "t-lead", instance: "host-lead", sessionId: "session-lead", sessionFile: "/s", cwd: dir, controlDir: "/c", node: "/node" };
  const registry = new Registry(dir);
  await registry.write({ key: "lead", role: "lead", title: "lead", thread: "none", brief: "", done: "", cwd: dir, openedAt: new Date().toISOString(), status: "working", pi: target,
    runtime: { kind: "pi", backend: "hc-pi", hostInstanceId: "attach-lead", generation: 1, threadId: "session-lead", state: "idle", binaryVersion: "pi" } } as any);
  const ctx = { cfg: { common: cfg, local: { binary: "/pi", node: "/node", root: dir }, machines: {} }, registry, inbox: new Mailbox(dir, "inbox"), outbox: new Mailbox(dir, "outbox"),
    operations: new Mailbox(dir, "operations"), run: hcRun, input: async () => { throw new DeliveryDeferred("held"); }, flow: () => { throw new Error("no flow"); } } as unknown as PiContext;
  const parent = work("request");
  await workThreads(ctx).apply({ verb: "take", id: parent }, lead);
  await workThreads(ctx).apply({ verb: "handoff", id: parent, to: `bot:po:${ticket}` }, lead);
  const event = { ...found!, authority: "bot" as const };
  await acceptPiIngress(ctx, "slack", event);
  const [mail] = ctx.inbox.list().filter(row => row.id.includes(event.id));
  expect(mail).toMatchObject({ target: "lead", thread: threadOf(parent) });
  expect((mail!.metadata as any).work).toEqual([parent]);
  expect(mail!.text).toContain(parent);
  expect(mail!.ownerUser).toBeUndefined();
  await expect(acceptPiIngress(ctx, "slack", { ...event, id: "slack:x:2", thread: threadOf(work("elsewhere")) })).rejects.toThrow(/not eligible/);

  ctx.cfg.common.ingress = [{ ...cfg.ingress[0]!, slackWork: { guestWork: [channel] } }];
  const pilotReply = { ...event, id: `slack:${channel}:1796650500.000101` };
  expect(await acceptPiIngress(ctx, "slack", pilotReply)).toMatchObject({ accepted: false, state: "refused" });
  expect(ctx.inbox.list()).toEqual([mail!]);
});

test("7: a failed or long-stopped lane is recorded as blocked, resumed automatically only once, and a failed recovery reaches the lead", async () => {
  const h = harness(), id = work("crash");
  const terminal = await laneTerminal();
  expect(await h.threads.attachLane(id, "crash-lane", terminal)).toMatchObject({ state: "active", kind: "lane", owner: "lane:crash-lane" });
  await hc("kill", "--json", terminal);
  expect(await h.threads.tick()).toEqual([`LANE_EXITED ${id}`]);
  expect((await labelsOf(id))["th.block"]).toBe("exited");
  expect(await h.threads.tick()).toEqual([`RESUMED ${id}`]);
  expect((await labelsOf(id))["th.state"]).toBe("active");
  expect(await h.threads.tick()).toEqual([`LANE_EXITED ${id}`]);
  expect(await h.threads.tick()).toEqual([`STILL_BLOCKED ${id}`]);
  expect(await h.threads.tick()).toEqual([]);
  expect(h.recovers).toEqual(["crash-lane"]);
  expect(noticesFor(h, id).join("\n")).toMatch(/again after its one automatic resume/);

  const failing = work("failing"), other = await laneTerminal();
  await h.threads.attachLane(failing, "failing-lane", other);
  await hc("kill", "--json", other);
  h.recoverFails = true;
  await h.threads.tick();
  expect(await h.threads.tick()).toContain(`RESUME_FAILED ${failing}`);
  await h.threads.tick(); await h.threads.tick();
  expect(h.recovers.filter(k => k === "failing-lane")).toHaveLength(1);
  expect((await labelsOf(failing))["th.state"]).toBe("blocked");
  expect(noticesFor(h, failing).join("\n")).toMatch(/single automatic resume failed \(spawn failed\)/);
});

test.skipIf(realHc)("7: a lane reporting error for ten minutes is blocked as stalled", async () => {
  const h = harness(), id = work("stall"), terminal = await laneTerminal();
  await h.threads.attachLane(id, "stall-lane", terminal);
  const state = JSON.parse(readFileSync(join(dir, "hc.json"), "utf8"));
  Object.assign(state.terminals[terminal], { status: "error", status_ms: h.at - 10 * MIN });
  writeFileSync(join(dir, "hc.json"), JSON.stringify(state));
  expect(await h.threads.tick()).toEqual([`LANE_STALLED ${id}`]);
  expect((await labelsOf(id))["th.block"]).toBe("stalled");
});

test("8: after missed exit events a dead managed lane is not left active, while holder exits, handoffs and deliberate stops are not misread", async () => {
  const before = harness();
  const crashed = work("crashed"), handed = work("handed"), promise = work("promise"), stopped = work("stopped");
  const l1 = await laneTerminal(), l2 = await laneTerminal(), l3 = await laneTerminal();
  await before.threads.attachLane(crashed, "lane-one", l1);
  await before.threads.attachLane(handed, "lane-two", l2);
  await before.threads.apply({ verb: "handoff", id: handed, to: "lane:lane-four" }, lead);
  await before.threads.apply({ verb: "take", id: promise }, lead);
  await before.threads.attachLane(stopped, "lane-three", l3);
  await before.threads.detachLane("lane-three");
  for (const address of [l1, l2, l3]) await hc("kill", "--json", address);
  const after = harness();
  expect(await after.threads.tick()).toEqual([`LANE_EXITED ${crashed}`]);
  expect((await labelsOf(crashed))["th.state"]).toBe("blocked");
  expect((await labelsOf(handed))["th.state"]).toBe("handed_off");
  expect((await labelsOf(promise))["th.state"]).toBe("active");
  expect(await labelsOf(stopped)).toMatchObject({ "th.state": "active", "th.kind": "holder" });
});

test("9: a lane's need for the owner's handwork becomes an owner wait, and the lead relays it in the original thread", async () => {
  const h = harness(), id = work("drive"), terminal = await laneTerminal();
  await h.threads.attachLane(id, "longform", terminal);
  await expect(h.threads.apply({ verb: "need", id, wait: "decision:local-stt" }, lane("longform"))).rejects.toThrow(/handwork or information/);
  await expect(h.threads.apply({ verb: "need", id, wait: "hand:drive-access" }, lane("someone-else"))).rejects.toThrow(/owns/);
  expect(await h.threads.apply({ verb: "need", id, wait: "hand:drive-access" }, lane("longform"))).toMatchObject({ state: "waiting_owner", wait: "hand:drive-access", owner: "owner" });
  expect(await h.threads.tick()).toEqual([`RELAY ${id}`]);
  expect(await h.threads.tick()).toEqual([]);
  expect(noticesFor(h, id)).toHaveLength(1);
  expect(h.posts).toEqual([]);
  const asked = await h.threads.ask({ verb: "ask", id, nextAsk: h.at + 4 * 60 * MIN, text: "2부 원본 Drive 공유를 열어 주세요" }, lead);
  expect(asked.askTs).toBe("1796650100.000001");
  expect(h.posts).toEqual([{ thread: threadOf(id), text: "2부 원본 Drive 공유를 열어 주세요" }]);
});

test("10: a done claim without evidence, or contradicted by its evidence, is refused; verified evidence completes it", async () => {
  const h = harness(), id = work("claim"), terminal = await laneTerminal(), evidence = join(dir, "c0376.json");
  await h.threads.attachLane(id, "classify", terminal);
  writeFileSync(evidence, JSON.stringify({ resolution: "handed to instinct" }));
  const claim = `file ${evidence} json:.resolution="moved to jomarchy"`;
  expect((await h.threads.apply({ verb: "propose", id, evidence: claim }, lane("classify"))).claim).toBe(claim);
  await expect(h.threads.apply({ verb: "done", id, end: "completed", evidence: claim }, lane("classify"))).rejects.toThrow(/lane cannot done/);
  await expect(h.threads.apply({ verb: "done", id, end: "completed", evidence: claim }, lead)).rejects.toThrow(/does not hold.*want "moved to jomarchy"/);
  await expect(h.threads.apply({ verb: "done", id, end: "completed" }, lead)).rejects.toThrow(/evidence required/);
  await expect(h.threads.apply({ verb: "done", id, end: "completed", evidence: "the lane said so" }, lead)).rejects.toThrow(/not checkable/);
  expect((await labelsOf(id))["th.state"]).toBe("active");
  const done = await h.threads.apply({ verb: "done", id, end: "completed", evidence: `file ${evidence} json:.resolution="handed to instinct"` }, lead);
  expect(done).toMatchObject({ state: "done", end: "completed" });
});

test("11: machine signals stay in hc; lanes cannot post, and direct label edits, deletion and hand-made records are undone or ignored", async () => {
  const h = harness(), id = work("signal"), terminal = await laneTerminal();
  await h.threads.attachLane(id, "quiet", terminal);
  await expect(h.threads.ask({ verb: "wait", id, wait: "decision:x", nextAsk: h.at + MIN, text: "Done: healine#2" }, lane("quiet"))).rejects.toThrow(/lane cannot wait/);
  await h.threads.apply({ verb: "block", id, block: "model" }, lane("quiet"));
  await h.threads.tick();
  expect(h.posts).toEqual([]);

  const good = await labelsOf(id);
  await hc("label", "--json", terminal, "th.state=done", "th.evidence=closed by the lead");
  await h.threads.tick();
  expect(await labelsOf(id)).toEqual(good);
  expect(noticesFor(h, id).join("\n")).toMatch(/unsigned label change .* was reverted/);

  const holder = work("holder");
  await h.threads.apply({ verb: "take", id: holder }, lead);
  const [row] = (await hc("ls", "--all", "--json", "--label", `th.id=${holder}`)).terminals;
  await hc("rm", "--json", row.address);
  await h.threads.tick();
  expect(await labelsOf(holder)).toMatchObject({ "th.state": "active", "th.kind": "holder" });
  expect(noticesFor(h, holder).join("\n")).toMatch(/removed outside iyen and restored/);

  const forged = work("forged");
  await hc("run", "--bg", "--json", "--no-parent", "--no-notify", "--label", "th.managed=1", "--label", `th.id=${forged}`, "--label", "th.state=done", "--", "true");
  expect((await h.threads.list()).map(v => v.id)).not.toContain(forged);
  expect(noticesFor(h, forged).join("\n")).toMatch(/not written by iyen thread/);

  const { runPiCli } = await import("../src/pi/cli.ts");
  await expect(runPiCli(["send", "slack", "--to", "C1", "--text", "Done"], { loadConfig: async () => { throw new Error("unreachable"); } }, { IYEN_PI_LANE_KEY: "quiet" }))
    .rejects.toThrow(/Scoped context cannot invoke local command send/);
});

test("15: an unanswered decision is re-asked once at its time, not again after reconnects, and an ambiguous answer approves nothing", async () => {
  const h = harness(), first = work("decide"), second = `${first}~2`;
  await h.threads.ask({ verb: "wait", id: first, wait: "decision:d44", nextAsk: h.at + 60 * MIN, text: "보고 방식 1/2 중 정해 주세요" }, lead);
  await h.threads.ask({ verb: "wait", id: second, wait: "decision:d45", nextAsk: h.at + 60 * MIN, text: "PR #17 병합할까요?" }, lead);
  expect(await h.threads.tick()).toEqual([]);
  h.at += 60 * MIN + 1;
  expect((await h.threads.tick()).sort()).toEqual([`REASK ${first}`, `REASK ${second}`].sort());
  expect(await h.threads.tick()).toEqual([]);
  const reconnected = harness(h.at);
  expect(await reconnected.threads.tick()).toEqual([]);
  expect(reconnected.notices).toEqual([]);

  await expect(h.threads.answer(threadOf(first), "1796650900.000001", lead)).rejects.toThrow(/Ambiguous answer: 2 questions/);
  expect([(await labelsOf(first))["th.state"], (await labelsOf(second))["th.state"]]).toEqual(["waiting_owner", "waiting_owner"]);
  expect((await h.threads.answer(threadOf(first), "1796650900.000001", lead, "decision:d45")).id).toBe(second);
  expect((await labelsOf(first))["th.state"]).toBe("waiting_owner");
  const reasked = await h.threads.ask({ verb: "ask", id: first, nextAsk: h.at + 60 * MIN, text: "보고 방식 1/2 중 정해 주세요" }, lead);
  expect(reasked.nextAsk).toBe(h.at + 60 * MIN);
  expect((await labelsOf(first))["th.nudged"]).toBeUndefined();
});

test("16: work promised without a lane keeps its owner and progress on a holder terminal and is restored by a fresh service", async () => {
  const h = harness(), id = work("promise");
  await h.threads.apply({ verb: "take", id, title: "온톨로지 정리해서 가져올게요" }, lead);
  await h.threads.apply({ verb: "progress", id, note: "사례 12개 대조 끝" }, lead);
  const restarted = harness();
  const [found] = (await restarted.threads.list()).filter(v => v.id === id);
  expect(found).toMatchObject({ state: "active", owner: "lead", kind: "holder", title: "온톨로지 정리해서 가져올게요", live: false });
  expect((await labelsOf(id))["th.note"]).toBe("사례 12개 대조 끝");
});

test("17: work the lead does not remember is still on the board, and owner waits and due re-asks are recomputed from hc alone", async () => {
  const earlier = harness(), forgotten = work("forgotten"), waiting = work("waiting");
  await earlier.threads.apply({ verb: "take", id: forgotten, title: "iyen 구현" }, lead);
  await earlier.threads.ask({ verb: "wait", id: waiting, wait: "decision:d44", nextAsk: earlier.at + MIN, text: "정해 주세요" }, lead);
  const fresh = harness(earlier.at + 2 * MIN);
  const board = await fresh.threads.list();
  expect(board.map(v => v.id).sort()).toEqual([forgotten, waiting].sort());
  const due = board.filter(v => v.state === "waiting_owner" && v.nextAsk! <= fresh.at);
  expect(due.map(v => [v.id, v.wait, v.askTs])).toEqual([[waiting, "decision:d44", "1796650100.000001"]]);
});

test("06:30 audit records one violation of each type and none for normal cases; the 07:00 items carry counts and target threads", async () => {
  const h = harness(), store = new HcThreadStore(hcRun);
  const okRequest = work("okrequest"), lost = work("lost"), waitOk = work("waitok"), waitBad = work("waitbad"), doneOk = work("doneok"), doneBad = work("donebad");
  const ticketOk = work("ticketok"), ticketBad = work("ticketbad"), fromOk = work("fromok"), fromBad = work("frombad");
  await h.threads.apply({ verb: "receive", id: okRequest }, lead);
  await h.threads.ask({ verb: "wait", id: waitOk, wait: "decision:d1", nextAsk: h.at + MIN, text: "?" }, lead);
  const terminal = await laneTerminal();
  await h.threads.attachLane(waitBad, "asker", terminal);
  await h.threads.apply({ verb: "need", id: waitBad, wait: "info:shoot-date" }, lane("asker"));
  await h.threads.apply({ verb: "receive", id: doneOk }, lead);
  await h.threads.apply({ verb: "done", id: doneOk, end: "cancelled", evidence: "slack:C0X/1796650000.000001" }, lead);
  // A record from before the transition command existed: done without evidence.
  await store.createHolder(sign(key, { "th.managed": "1", "th.id": doneBad, "th.kind": "holder", "th.state": "done", "th.end": "completed", "th.owner": "lead" }));
  await h.threads.apply({ verb: "receive", id: ticketOk }, lead);
  for (const [from, ticket] of [[fromOk, ticketOk], [fromBad, ticketBad]] as const) {
    await h.threads.apply({ verb: "take", id: from }, lead);
    await h.threads.apply({ verb: "handoff", id: from, to: `bot:po:${ticket}` }, lead);
  }
  const window = auditWindow(Date.parse("2026-12-08T06:30:00+09:00"));
  expect(window).toEqual({ date: "2026-12-08", since: Date.parse("2026-12-07T06:30:00+09:00"), until: Date.parse("2026-12-08T06:30:00+09:00") });
  const at = new Date(window.since + 60 * MIN).toISOString();
  const mail = (id: string, thread: string, extra: Partial<Mail> = {}): Mail => ({ id, target: "lead", text: "요청", thread, source: "slack", ownerUser: "UOWNER", state: "sent", at, ...extra });
  const inbox = [mail("a", threadOf(okRequest)), mail("b", threadOf(lost)), mail("c", threadOf(work("ambient")), { metadata: { eventMetadata: { kind: "ambient" } } }),
    mail("d", threadOf(work("guest")), { ownerUser: undefined }), mail("e", threadOf(work("old")), { at: new Date(window.since - MIN).toISOString() })];
  const requests = ownerRequestThreads(inbox, [{ id: "slack", command: ["x"], owners: ["UOWNER"] }], window.since, window.until);
  const audit = auditThreads(await h.threads.rawRecords(), requests, window);
  expect(audit.violations).toEqual({ missing_id: [threadOf(lost)], missing_ask_ts: [waitBad], missing_evidence: [doneBad], bot_thread_no_state: [ticketBad] });

  const policy = join(dir, "policy-review", "2026-12-08.json");
  mkdirSync(join(dir, "policy-review"), { recursive: true });
  writeFileSync(policy, JSON.stringify({ date: "2026-12-08", items: [{ kind: "A", title: "규칙: 다른 점검", evidence: [], rec: "유지" }], notes: ["n"] }));
  expect(writeAudit(dir, audit).items).toBe(4);
  writeAudit(dir, audit);
  const written = JSON.parse(readFileSync(policy, "utf8"));
  expect(written.notes).toEqual(["n"]);
  expect(written.items.map((i: any) => i.title)).toEqual(["규칙: 다른 점검", "규칙 위반: 회장님 요청에 th.id 없음 1건", "규칙 위반: 회장님 대기에 th.ask_ts 없음 1건",
    "규칙 위반: 끝남에 th.evidence 없음 1건", "규칙 위반: 역할 봇 티켓 스레드에 th.state 없음 1건"]);
  const [channel, root] = threadOf(lost).slice(6).split("/");
  expect(written.items[1].evidence).toEqual([`https://slack.com/archives/${channel}/p${root!.replace(".", "")}`]);
  expect(existsSync(join(dir, "threads", "audit", "2026-12-08.json"))).toBe(true);
  expect(renderAudit(audit).split("\n").slice(1).map(line => line.replace(/ — .*/, ""))).toEqual([
    "- 회장님 요청에 th.id 없음: 1건", "- 회장님 대기에 th.ask_ts 없음: 1건", "- 끝남에 th.evidence 없음: 1건", "- 역할 봇 티켓 스레드에 th.state 없음: 1건"]);
});

test("through the service a lane capability can report progress on its own work but cannot complete it, ask the owner, audit, post or touch other work", async () => {
  const { PiService } = await import("../src/pi/service.ts");
  const cfg = { ...defaultConfig(dir), stateDir: dir, hooks: { threadReply: ["sh", "-c", "echo SENT 1796650000.000700"] } };
  const registry = new Registry(dir), terminal = await laneTerminal();
  const target = { key: "worker", address: terminal, instance: "host-worker", sessionId: "session-worker", sessionFile: "/s", cwd: dir, controlDir: "/c", node: "/node" };
  await registry.write({ key: "worker", role: "lane", title: "w", thread: "none", brief: "", done: "", cwd: dir, openedAt: new Date().toISOString(), status: "working", pi: target,
    runtime: { kind: "pi", backend: "hc-pi", hostInstanceId: "attach-worker", generation: 1, threadId: "session-worker", state: "idle", binaryVersion: "pi" } } as any);
  const ctx = { cfg: { common: cfg, local: { binary: "/pi", node: "/node", root: dir }, machines: {} }, registry, inbox: new Mailbox(dir, "inbox"), outbox: new Mailbox(dir, "outbox"),
    operations: new Mailbox(dir, "operations"), run: hcRun, input: async () => { throw new Error("no input"); }, flow: () => { throw new Error("no flow"); } } as unknown as PiContext;
  const service = new PiService(ctx), worker = { role: "lane" as const, key: "worker", instance: "attach-worker" };
  const { workThreads } = await import("../src/pi/threads.ts");
  const own = work("own"), other = work("other");
  await workThreads(ctx).attachLane(own, "worker", terminal);
  await workThreads(ctx).apply({ verb: "take", id: other }, lead);
  expect(await service.handle("thread", { verb: "progress", id: own, note: "절반" }, worker)).toMatchObject({ id: own, state: "active" });
  writeFileSync(join(dir, "ok.json"), "{}");
  const refusals = await Promise.all([
    service.handle("thread", { verb: "done", id: own, end: "completed", evidence: `file ${join(dir, "ok.json")}` }, worker),
    service.handle("thread", { verb: "wait", id: own, wait: "decision:d1", nextAsk: Date.now() + MIN, text: "Done: healine#2" }, worker),
    service.handle("thread", { verb: "block", id: other, block: "network" }, worker),
  ]);
  expect(refusals.map(r => r.refused)).toEqual([true, true, true]);
  await expect(service.handle("thread-audit", {}, worker)).rejects.toThrow(/outside this lane/);
  await expect(service.handle("reply", { thread: threadOf(own), text: "closed by the lead", operationId: "x" }, worker)).rejects.toThrow(/outside this lane/);
  expect(ctx.outbox.list()).toEqual([]);
  expect((await labelsOf(own))["th.state"]).toBe("active");
});

test("a video lane without target material is refused before any lane exists, waits for the owner's info and asks in the original thread", async () => {
  const { handleLanes, MATERIAL_QUESTION } = await import("../src/pi/lanes.ts");
  const posted = join(dir, "posted"), thread = threadOf(work("video"));
  const cfg = { ...defaultConfig(dir), stateDir: join(dir, "state"),
    hooks: { threadReply: ["sh", "-c", `printf '%s\\n%s' "$1" "$2" > '${posted}'; echo SENT 1796650000.000900`, "post", "{thread}", "{text}"] } };
  const registry = new Registry(cfg.stateDir);
  const ctx = { cfg: { common: cfg, local: { binary: "/pi", node: "/node", root: dir }, machines: {} }, registry, inbox: new Mailbox(dir, "inbox"), outbox: new Mailbox(dir, "outbox"),
    operations: new Mailbox(dir, "operations"), run: hcRun, input: async () => { throw new Error("no input"); }, flow: () => { throw new Error("no flow"); } } as unknown as PiContext;
  writeFileSync(join(dir, "brief.md"), "이번 주 포모당 기획");
  const args = { key: "video-lane", title: "포모당 이번 주 기획", brief: join(dir, "brief.md"), done: `file ${join(dir, "plan.md")}`, thread, media: "video", material: [],
    model: "m", effort: "e", operationId: "launch-1" };
  const refused = await handleLanes(ctx, "launch", args, { role: "admin" });
  expect(refused).toMatchObject({ refused: true, code: 5, work: { id: thread, state: "waiting_owner", wait: "info:material", askTs: "1796650000.000900" } });
  expect(await registry.read("video-lane")).toBeNull();
  expect(existsSync(join(cfg.stateDir, "briefs", "video-lane.md"))).toBe(false);
  expect(ctx.operations.list()).toEqual([]);
  expect(readFileSync(posted, "utf8")).toBe(`${thread}\n${MATERIAL_QUESTION}`);
  await expect(handleLanes(ctx, "launch", { ...args, media: "audio" }, { role: "admin" })).rejects.toThrow(/--media must be one of/);
  const passed = await handleLanes(ctx, "launch", { ...args, key: "video-lane-2", material: ["drive:/fomodang/2026-12-04"] }, { role: "admin" }).catch((error: Error) => error);
  expect((passed as any)?.refused).toBeUndefined();
});

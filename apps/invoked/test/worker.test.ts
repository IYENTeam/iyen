import { afterEach, expect, test } from "bun:test";
import { call, Doubles, gate, LocalWorker, request, tokens, until } from "./harness.ts";

const LEAD = "lead-token-aaaaaaaaaaaa", OTHER = "other-token-bbbbbbbbbbbb";
let worker: LocalWorker | undefined;
afterEach(async () => { await worker?.stop(); worker = undefined; });

const boot = async (doubles = new Doubles(), extra: Record<string, string> = {}) =>
  worker = await new LocalWorker(doubles, { LEAD_TOKENS: tokens({ [LEAD]: "lead-a", [OTHER]: "lead-b" }), ...extra }).start();
const view = async (res: Response) => ({ status: res.status, body: await res.json() as any });
const read = (token: string, id: string, after = 0) => async () => view(await worker!.client(token).read(id, after));
const created = async (body = request()) => (await view(await worker!.client(LEAD).create(body))).body.run_id as string;

test("1: a retried create with the same launch_id reaches the same run, and a different body is refused", async () => {
  const doubles = new Doubles();
  doubles.turns = [call("finish", { summary: "done", evidence_refs: ["note:1"] })];
  await boot(doubles);
  const lead = worker!.client(LEAD);
  const first = await view(await lead.create(request()));
  const again = await view(await lead.create({ ...request(), allowed_tools: ["notes.write"] }));
  expect(first.status).toBe(202);
  expect(again).toEqual({ status: 200, body: { run_id: first.body.run_id, status: expect.any(String), existing: true } });
  expect((await view(await lead.create(request({ brief: "Something else" })))).status).toBe(409);
  await until(read(LEAD, first.body.run_id), r => r.body.status === "done");
  expect(doubles.searches).toBe(1);
  expect(doubles.modelCalls).toHaveLength(1);
});

test("2: the lead polls milestones and done in sequence and after_seq never repeats an event", async () => {
  const doubles = new Doubles();
  doubles.turns = [
    call("notes.write", { text: "hello" }),
    call("report_milestone", { summary: "note written", evidence_refs: ["note:1"] }),
    call("finish", { summary: "demo complete", evidence_refs: ["file:/tmp/demo.json"] }),
  ];
  await boot(doubles);
  const id = await created();
  const done = await until(read(LEAD, id), r => r.body.status === "done");
  expect(done.body.events.map((e: any) => [e.seq, e.kind])).toEqual([[1, "milestone"], [2, "milestone"], [3, "done"]]);
  expect(done.body.events[2]).toMatchObject({ summary: "demo complete", evidence_refs: ["file:/tmp/demo.json"] });
  expect((await read(LEAD, id, 2)()).body.events.map((e: any) => e.seq)).toEqual([3]);
  expect((await read(LEAD, id, 3)()).body).toMatchObject({ events: [], last_seq: 3, status: "done" });
});

test("4: a restarted Durable Object resumes from its checkpoint without repeating finished work", async () => {
  const doubles = new Doubles(), hang = gate();
  doubles.turns = [call("notes.write", { text: "once" }), call("finish", { summary: "resumed", evidence_refs: ["note:1"] })];
  doubles.modelGates.set(1, hang);
  await boot(doubles);
  const id = await created();
  await hang.started;
  await worker!.restart();
  doubles.modelGates.delete(1);
  hang.release();
  const done = await until(read(LEAD, id), r => r.body.status === "done");
  expect(doubles.toolCalls).toEqual([{ name: "notes.write", args: { text: "once" } }]);
  expect(doubles.searches).toBe(1);
  expect(doubles.reads).toBe(2);
  expect(done.body.events.map((e: any) => e.kind)).toEqual(["milestone", "done"]);
});

test("4: a tool call interrupted by a restart is reported as a blocker and never replayed", async () => {
  const doubles = new Doubles(), hang = gate();
  doubles.turns = [call("notes.write", { text: "side effect" }), call("finish", { summary: "should not run", evidence_refs: [] })];
  doubles.toolGates.set(0, hang);
  await boot(doubles);
  const id = await created();
  await hang.started;
  await worker!.restart();
  const blocked = await until(read(LEAD, id), r => r.body.status === "blocked");
  expect(blocked.body.events.at(-1)).toMatchObject({ kind: "blocker", summary: expect.stringContaining("notes.write started at step 1 has an unknown outcome") });
  expect(doubles.toolCalls).toHaveLength(1);
  expect(doubles.modelCalls).toHaveLength(1);
  hang.release();
});

test("4: a pinned skill that changed while the run was down blocks instead of running another version", async () => {
  const doubles = new Doubles(), hang = gate();
  doubles.turns = [call("finish", { summary: "never", evidence_refs: [] })];
  doubles.modelGates.set(0, hang);
  await boot(doubles);
  const id = await created();
  await hang.started;
  doubles.skillText = "# CF demo skill v2";
  await worker!.restart();
  const blocked = await until(read(LEAD, id), r => r.body.status === "blocked");
  expect(blocked.body.events.at(-1).summary).toContain("Pinned skill skill://iyen/cf-demo is changed on resume");
  hang.release();
});

test("4: revoked tokens and leads that do not own the run are refused; a rotated token keeps access", async () => {
  const doubles = new Doubles(), hang = gate();
  doubles.modelGates.set(0, hang);
  await boot(doubles);
  const id = await created();
  expect((await worker!.fetch("http://invoked.local/runs", { method: "POST", body: "{}" })).status).toBe(401);
  expect((await worker!.client(OTHER).read(id)).status).toBe(404);
  expect((await worker!.client(OTHER).cancel(id)).status).toBe(404);
  const ROTATED = "lead-token-rotated-cccccc";
  await worker!.restart({ LEAD_TOKENS: tokens({ [ROTATED]: "lead-a", [OTHER]: "lead-b" }) });
  expect((await worker!.client(LEAD).read(id)).status).toBe(401);
  expect((await worker!.client(LEAD).cancel(id)).status).toBe(401);
  expect((await worker!.client(ROTATED).read(id)).status).toBe(200);
  hang.release();
});

test("4: cancel stops new steps and records the unknown outcome of a tool already in flight", async () => {
  const doubles = new Doubles(), hang = gate();
  doubles.turns = [call("notes.write", { text: "slow" }), call("finish", { summary: "should not run", evidence_refs: [] })];
  doubles.toolGates.set(0, hang);
  await boot(doubles, { STEP_DELAY_MS: "50" });
  const id = await created();
  await hang.started;
  const cancelled = await view(await worker!.client(LEAD).cancel(id));
  expect(cancelled).toEqual({ status: 200, body: { run_id: id, status: "cancelled" } });
  hang.release();
  // Waiting past several step intervals is the behaviour under test: no alarm may start another step.
  await Bun.sleep(400);
  const after = await read(LEAD, id)();
  expect(after.body.status).toBe("cancelled");
  expect(after.body.events.at(-1)).toMatchObject({ kind: "halted", summary: expect.stringContaining("notes.write (step 1) was in flight; its outcome is unknown") });
  expect(doubles.modelCalls).toHaveLength(1);
  expect((await view(await worker!.client(LEAD).cancel(id))).body.status).toBe("cancelled");
});

test("a question waits for the lead instead of continuing", async () => {
  const doubles = new Doubles();
  doubles.turns = [call("ask_lead", { question: "Which account?" }), call("finish", { summary: "never", evidence_refs: [] })];
  await boot(doubles);
  const id = await created();
  const waiting = await until(read(LEAD, id), r => r.body.status === "waiting");
  expect(waiting.body.events.at(-1)).toMatchObject({ kind: "question", summary: "Which account?" });
  expect(doubles.modelCalls).toHaveLength(1);
});

test("only tools allowed by both the request and the server reach the model or the MCP server", async () => {
  const doubles = new Doubles();
  doubles.mcpTools = ["notes.write", "notes.read", "shell.exec"].map(name => ({ name, description: name, inputSchema: { type: "object" } }));
  doubles.turns = [call("shell.exec", { cmd: "rm -rf /" }), call("finish", { summary: "done", evidence_refs: [] })];
  await boot(doubles, { ALLOWED_TOOLS: "notes.write,notes.read" });
  const id = await created(request({ allowed_tools: ["notes.write", "shell.exec"] }));
  await until(read(LEAD, id), r => r.body.status === "done");
  expect(doubles.modelCalls[0]!.tools).toEqual(["report_milestone", "ask_lead", "finish", "notes.write"]);
  expect(doubles.toolCalls).toEqual([]);
  expect(doubles.modelCalls[1]!.messages.at(-1)).toMatchObject({ role: "tool", content: "error: tool shell.exec is not allowed for this run" });
});

test("create rejects a callback URL as reply_to", async () => {
  await boot();
  const res = await view(await worker!.client(LEAD).create(request({ reply_to: "https://mac.example/hook" })));
  expect(res).toEqual({ status: 400, body: { error: "reply_to is a logical address, not a callback URL" } });
});

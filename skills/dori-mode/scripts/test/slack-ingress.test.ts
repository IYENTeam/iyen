import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSlackThreadRef, runSlackIngress, SlackIngressSpool, slackThreadRef, toSlackIngressEvent } from "../src/messenger/slack-ingress.ts";

const SELF = "UBOT", OWNER = "UOWNER";
const dm = (extra: Record<string, unknown> = {}) => ({ type: "message", channel_type: "im", channel: "D1", user: OWNER, ts: "100.1", text: "hi", ...extra });

test("DMs and mentions from people become events keyed by channel and ts, threaded on the thread root", () => {
  expect(toSlackIngressEvent(dm(), SELF)).toEqual({ id: "slack:D1:100.1", thread: "slack:D1/100.1", user: OWNER, text: "hi", metadata: { channel: "D1", ts: "100.1", threadTs: null, kind: "dm" } });
  expect(toSlackIngressEvent(dm({ ts: "100.2", thread_ts: "100.1" }), SELF)?.thread).toBe("slack:D1/100.1");
  expect(toSlackIngressEvent({ type: "app_mention", channel: "C1", user: OWNER, ts: "5.5", text: "<@UBOT> go" }, SELF)?.metadata.kind).toBe("mention");
});

test("bot, self, edited, channel and malformed messages are not events", () => {
  for (const event of [dm({ bot_id: "B1" }), dm({ user: SELF }), dm({ subtype: "message_changed" }), dm({ channel_type: "channel" }), dm({ text: undefined }), null])
    expect(toSlackIngressEvent(event, SELF)).toBeNull();
});

test("a thread reference round-trips and anything else is refused", () => {
  expect(parseSlackThreadRef(slackThreadRef("C0AB", "171.000200"))).toEqual({ channel: "C0AB", threadTs: "171.000200" });
  for (const ref of ["slack:C0AB:171.0002", "C0AB/171.0002", "slack:c0ab/171.0002", "slack:C0AB/171"]) expect(parseSlackThreadRef(ref)).toBeNull();
});

const ackStream = () => {
  const queue: (string | null)[] = []; let wake: (() => void) | undefined;
  const push = (line: string | null) => { queue.push(line); wake?.(); };
  const iterable = { async *[Symbol.asyncIterator]() {
    for (;;) {
      while (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
      const line = queue.shift()!; if (line === null) return; yield line;
    }
  } };
  return { push, iterable };
};

const harness = (spool: SlackIngressSpool) => {
  const acks = ackStream(), emitted: string[] = [], sent: string[] = [];
  let deliver: (data: string) => void = () => {}, closed = 0;
  let connected!: () => void; const ready = new Promise<void>(resolve => { connected = resolve; });
  const run = runSlackIngress({
    connectionUrl: async () => "wss://slack.test/socket",
    open: (_url, handlers) => {
      deliver = data => handlers.message(data); connected();
      return { send: data => { sent.push(data); }, close: () => { closed++; handlers.close(); } };
    },
    selfUserId: SELF, owners: [OWNER], spool,
    emit: line => { emitted.push(line); },
    acks: acks.iterable,
    sleep: async () => {},
    log: () => {},
  });
  const frame = (envelope: string, event: unknown) => deliver(JSON.stringify({ type: "events_api", envelope_id: envelope, payload: { event } }));
  return { acks, emitted, sent, ready, run, frame, closedCount: () => closed };
};

test("an owner DM is spooled before Slack's envelope ACK, emitted once, and kept until the service ACKs it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ingress-"));
  try {
    const spool = new SlackIngressSpool(join(dir, "pending.json"));
    const h = harness(spool);
    await h.ready;
    h.frame("E1", dm());
    expect(h.sent).toEqual([JSON.stringify({ envelope_id: "E1" })]);
    expect(spool.list().map(e => e.id)).toEqual(["slack:D1:100.1"]);
    expect(h.emitted.map(line => JSON.parse(line).id)).toEqual(["slack:D1:100.1"]);

    h.frame("E2", dm());
    expect(h.sent.length).toBe(2);
    expect(h.emitted.length).toBe(1);

    h.frame("E3", dm({ user: "UGUEST", ts: "100.3" }));
    expect(h.sent.length).toBe(3);
    expect(h.emitted.length).toBe(1);
    expect(spool.list().length).toBe(1);

    h.acks.push(JSON.stringify({ ack: "slack:D1:100.1", thread: "slack:D1/100.1" }));
    h.acks.push(null);
    await h.run;
    expect(spool.list()).toEqual([]);
    expect(h.closedCount()).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("events left unacknowledged by a previous run are emitted again on start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-ingress-"));
  try {
    const spool = new SlackIngressSpool(join(dir, "pending.json"));
    spool.add(toSlackIngressEvent(dm(), SELF)!);
    const h = harness(spool);
    expect(h.emitted.map(line => JSON.parse(line).id)).toEqual(["slack:D1:100.1"]);
    h.acks.push(null);
    await h.run;
    expect(spool.list().length).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

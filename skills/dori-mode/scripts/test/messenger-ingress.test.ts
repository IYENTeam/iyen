import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admit, candidate, ingressPipe, IngressSpool, parseThreadRef, type IngressEvent, type IngressPolicy } from "../src/messenger/ingress-core.ts";
import { runSlackIngress, toSlackCandidate } from "../src/messenger/slack-ingress.ts";
import { runTelegramIngress, toTelegramCandidate } from "../src/messenger/telegram-ingress.ts";
import { DISCORD_INGRESS_INTENTS, runDiscordIngress, toDiscordCandidate } from "../src/messenger/discord-ingress.ts";
import { loadPiSecrets, writePiSecret } from "../src/pi/config.ts";
import { withMessenger } from "../src/pi/setup.ts";

const OWNER = "UOWNER", GUEST = "UGUEST";
const policy = (extra: Partial<IngressPolicy> = {}): IngressPolicy => ({ owners: [OWNER], allowGuests: false, ambientChannels: [], ...extra });

const temp = <T>(run: (dir: string) => Promise<T> | T) => async () => {
  const dir = mkdtempSync(join(tmpdir(), "iyen-ingress-"));
  try { return await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

const ackStream = () => {
  const queue: (string | null)[] = []; let wake: (() => void) | undefined;
  const push = (line: string | null) => { queue.push(line); wake?.(); };
  const iterable = { async *[Symbol.asyncIterator]() {
    for (;;) {
      while (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
      const line = queue.shift()!; if (line === null) return; yield line;
    }
  } };
  return { push, iterable, ack: (id: string) => push(JSON.stringify({ ack: id })), end: () => push(null) };
};

const pipeDeps = (spool: IngressSpool, extra: Partial<IngressPolicy> = {}) => {
  const emitted: IngressEvent[] = [], reacted: string[] = [];
  return { emitted, reacted, deps: { spool, policy: policy(extra), emit: (line: string) => { emitted.push(JSON.parse(line)); }, react: async (e: IngressEvent) => { reacted.push(e.id); }, log: () => {} } };
};

test("thread references round-trip per platform and anything else is refused", () => {
  expect(parseThreadRef("slack:C0AB/171.000200")).toEqual({ platform: "slack", channel: "C0AB", root: "171.000200" });
  expect(parseThreadRef("telegram:-1001234/77")).toEqual({ platform: "telegram", channel: "-1001234", root: "77" });
  expect(parseThreadRef("discord:123/456")).toEqual({ platform: "discord", channel: "123", root: "456" });
  for (const ref of ["slack:C0AB:171.0002", "telegram:abc/1", "discord:12/x", "irc:#a/1"]) expect(parseThreadRef(ref)).toBeNull();
});

test("admission keeps owners, labels allowed guests, and takes ambient conversation only from configured channels", () => {
  const dm = candidate("slack", "D1", "1.1", "1.1", OWNER, "hi", "dm");
  const ambient = candidate("slack", "C1", "2.2", "2.2", OWNER, "chat", "ambient");
  expect(admit(dm, policy())).toEqual(dm);
  expect(admit({ ...dm, user: GUEST }, policy())).toBeNull();
  expect(admit({ ...dm, user: GUEST }, policy({ allowGuests: true }))?.authority).toBe("guest");
  expect(admit(ambient, policy())).toBeNull();
  expect(admit(ambient, policy({ ambientChannels: ["C1"] }))).toEqual(ambient);
});

test("Slack DMs, mentions, replies in Iyen's threads and channel conversation are told apart", () => {
  const known = (channel: string, root: string) => channel === "C1" && root === "5.0";
  const msg = (extra: Record<string, unknown>) => ({ type: "message", channel: "C1", channel_type: "channel", user: OWNER, ts: "6.0", text: "hello", ...extra });
  expect(toSlackCandidate(msg({ channel: "D1", channel_type: "im" }), "UBOT", known)?.metadata.kind).toBe("dm");
  expect(toSlackCandidate({ ...msg({}), type: "app_mention" }, "UBOT", known)?.metadata.kind).toBe("mention");
  expect(toSlackCandidate(msg({ text: "hey <@UBOT>" }), "UBOT", known)?.metadata.kind).toBe("mention");
  expect(toSlackCandidate(msg({ thread_ts: "5.0" }), "UBOT", known)).toMatchObject({ thread: "slack:C1/5.0", metadata: { kind: "reply" } });
  expect(toSlackCandidate(msg({ thread_ts: "4.0" }), "UBOT", known)?.metadata.kind).toBe("ambient");
  expect(toSlackCandidate(msg({}), "UBOT", known)).toMatchObject({ id: "slack:C1:6.0", thread: "slack:C1/6.0", metadata: { kind: "ambient" } });
  for (const skipped of [msg({ bot_id: "B1" }), msg({ user: "UBOT" }), msg({ subtype: "message_changed" })]) expect(toSlackCandidate(skipped, "UBOT", known)).toBeNull();
});

test("Slack spools before the envelope ACK, reacts to accepted owner messages including channel conversation, and keeps events until the service ACKs", temp(async dir => {
  const spool = new IngressSpool(join(dir, "pending.json"));
  const { emitted, reacted, deps } = pipeDeps(spool, { ambientChannels: ["C1"], allowGuests: true });
  const acks = ackStream(), sent: string[] = [];
  let deliver: (data: string) => void = () => {}, connected!: () => void;
  const ready = new Promise<void>(resolve => { connected = resolve; });
  const run = runSlackIngress({ ...deps, acks: acks.iterable, sleep: async () => {}, selfUserId: "UBOT", knownThread: () => false,
    connectionUrl: async () => "wss://slack.test",
    open: (_url, handlers) => { deliver = handlers.message; connected(); return { send: data => { expect(spool.list().length).toBeGreaterThan(0); sent.push(data); }, close: () => handlers.close() }; } });
  await ready;
  const frame = (envelope: string, event: unknown) => deliver(JSON.stringify({ type: "events_api", envelope_id: envelope, payload: { event } }));
  frame("E1", { type: "message", channel_type: "im", channel: "D1", user: OWNER, ts: "1.0", text: "do it" });
  frame("E2", { type: "message", channel_type: "channel", channel: "C1", user: OWNER, ts: "2.0", text: "fyi" });
  frame("E3", { type: "message", channel_type: "channel", channel: "C1", user: GUEST, ts: "3.0", text: "lunch?" });
  frame("E4", { type: "message", channel_type: "channel", channel: "C2", user: OWNER, ts: "4.0", text: "elsewhere" });
  expect(sent).toEqual(["E1", "E2", "E3", "E4"].map(envelope_id => JSON.stringify({ envelope_id })));
  expect(emitted.map(e => [e.id, e.metadata.kind, e.authority])).toEqual([["slack:D1:1.0", "dm", undefined], ["slack:C1:2.0", "ambient", undefined], ["slack:C1:3.0", "ambient", "guest"]]);
  acks.ack("slack:D1:1.0"); acks.ack("slack:C1:2.0"); acks.ack("slack:C1:3.0"); acks.end();
  await run;
  expect(reacted).toEqual(["slack:D1:1.0", "slack:C1:2.0"]);
  expect(spool.list()).toEqual([]);
}));

test("Telegram private chats, mentions, replies to the bot and group conversation are told apart", () => {
  const bot = { id: 42, username: "IyenTestBot" };
  const update = (message: Record<string, unknown>) => ({ update_id: 1, message: { message_id: 9, from: { id: 7, is_bot: false }, chat: { id: -100, type: "supergroup" }, text: "hi", ...message } });
  expect(toTelegramCandidate(update({ chat: { id: 7, type: "private" } }), bot)).toMatchObject({ id: "telegram:7:9", thread: "telegram:7/9", user: "7", metadata: { kind: "dm" } });
  expect(toTelegramCandidate(update({ text: "@iyentestbot look" }), bot)?.metadata.kind).toBe("mention");
  expect(toTelegramCandidate(update({ reply_to_message: { from: { id: 42 } } }), bot)?.metadata.kind).toBe("reply");
  expect(toTelegramCandidate(update({}), bot)?.metadata.kind).toBe("ambient");
  expect(toTelegramCandidate(update({ text: undefined, voice: {} }), bot)).toBeNull();
  expect(toTelegramCandidate(update({ from: { id: 8, is_bot: true } }), bot)).toBeNull();
});

test("Telegram advances its update offset only after spooling and reacts once the service ACKs", temp(async dir => {
  const spool = new IngressSpool(join(dir, "pending.json"));
  const { emitted, reacted, deps } = pipeDeps(spool, { owners: ["7"] });
  const acks = ackStream(), offsets: number[] = [];
  let offset = 0, saved!: () => void, release!: () => void;
  const cursorSaved = new Promise<void>(resolve => { saved = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const run = runTelegramIngress({ ...deps, acks: acks.iterable, sleep: async () => {}, bot: { id: 42, username: "bot" },
    cursor: { get: () => offset, set: n => { expect(spool.list().length).toBe(1); offsets.push(n); offset = n; saved(); } },
    getUpdates: async () => {
      if (calls++ === 0) return [{ update_id: 30, message: { message_id: 5, from: { id: 7 }, chat: { id: 1, type: "private" }, text: "hi" } }];
      await hold; return [];
    } });
  await cursorSaved;
  expect(offsets).toEqual([31]);
  expect(emitted.map(e => e.id)).toEqual(["telegram:1:5"]);
  acks.ack("telegram:1:5"); acks.end();
  await run; release();
  expect(reacted).toEqual(["telegram:1:5"]);
}));

test("Telegram and Discord group conversation still gets no reaction", temp(async dir => {
  const spool = new IngressSpool(join(dir, "pending.json"));
  const { reacted, deps } = pipeDeps(spool, { ambientChannels: ["-100", "22"] });
  const pipe = ingressPipe(deps), acks = ackStream();
  for (const event of [candidate("telegram", "-100", "9", "9", OWNER, "chat", "ambient"), candidate("discord", "22", "11", "11", OWNER, "chat", "ambient")]) {
    expect(pipe.offer(event)).toBe(true);
    acks.ack(event.id);
  }
  acks.end();
  await pipe.drain(acks.iterable);
  expect(reacted).toEqual([]);
  expect(spool.list()).toEqual([]);
}));

test("Discord DMs, mentions, replies to the bot and channel conversation are told apart", () => {
  const msg = (extra: Record<string, unknown>) => ({ id: "11", channel_id: "22", guild_id: "33", author: { id: "44" }, content: "hi", mentions: [], ...extra });
  expect(toDiscordCandidate(msg({ guild_id: undefined }), "BOT")).toMatchObject({ id: "discord:22:11", thread: "discord:22/11", user: "44", metadata: { kind: "dm" } });
  expect(toDiscordCandidate(msg({ mentions: [{ id: "BOT" }] }), "BOT")?.metadata.kind).toBe("mention");
  expect(toDiscordCandidate(msg({ referenced_message: { author: { id: "BOT" } } }), "BOT")?.metadata.kind).toBe("reply");
  expect(toDiscordCandidate(msg({}), "BOT")?.metadata.kind).toBe("ambient");
  expect(toDiscordCandidate(msg({ author: { id: "44", bot: true } }), "BOT")).toBeNull();
  expect(toDiscordCandidate(msg({ content: "" }), "BOT")).toBeNull();
});

test("Discord identifies with message intents, takes messages after READY, and drops a gateway that misses a heartbeat ACK", temp(async dir => {
  const spool = new IngressSpool(join(dir, "pending.json"));
  const { emitted, deps } = pipeDeps(spool, { owners: ["44"] });
  const acks = ackStream(), sent: any[] = [];
  let deliver: (data: string) => void = () => {}, beat: () => void = () => {}, closes = 0, connected!: () => void;
  const ready = new Promise<void>(resolve => { connected = resolve; });
  const run = runDiscordIngress({ ...deps, acks: acks.iterable, sleep: async () => {}, token: "T",
    gatewayUrl: async () => "wss://gateway.test", every: (_ms, tick) => { beat = tick; return () => {}; },
    open: (_url, handlers) => { deliver = handlers.message; connected(); return { send: d => { sent.push(JSON.parse(d)); }, close: () => { closes++; handlers.close(); } }; } });
  await ready;
  deliver(JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }));
  expect(sent[0]).toMatchObject({ op: 2, d: { token: "T", intents: DISCORD_INGRESS_INTENTS } });
  deliver(JSON.stringify({ op: 0, s: 1, t: "MESSAGE_CREATE", d: { id: "1", channel_id: "2", author: { id: "44" }, content: "early" } }));
  deliver(JSON.stringify({ op: 0, s: 2, t: "READY", d: { user: { id: "BOT" } } }));
  deliver(JSON.stringify({ op: 0, s: 3, t: "MESSAGE_CREATE", d: { id: "5", channel_id: "6", author: { id: "44" }, content: "hello" } }));
  expect(emitted.map(e => e.id)).toEqual(["discord:6:5"]);
  beat();
  expect(sent.at(-1)).toEqual({ op: 1, d: 3 });
  beat();
  expect(closes).toBe(1);
  acks.end();
  await run;
}));

test("setup adds one ingress per messenger, replaces it on rerun, and keeps a custom reply hook", () => {
  const first = withMessenger({ local: { binary: "/p" } }, "telegram", "/bin/iyen", { owners: ["7"], ambientChannels: ["-100"], guests: false });
  expect(first.config.ingress).toEqual([{ id: "telegram", command: ["/bin/iyen", "ingress", "telegram"], owners: ["7"], ambientChannels: ["-100"] }]);
  expect(first.config.hooks.threadReply).toEqual(["/bin/iyen", "send", "--ref", "{thread}", "--text", "{text}"]);
  const again = withMessenger(first.config, "telegram", "/bin/iyen", { owners: ["8"], ambientChannels: [], guests: true });
  expect(again.config.ingress).toEqual([{ id: "telegram", command: ["/bin/iyen", "ingress", "telegram"], owners: ["8"], allowGuestConversations: true }]);
  const custom = withMessenger({ hooks: { threadReply: ["/x/post", "{thread}"] } }, "slack", "/bin/iyen", { owners: ["U1"], ambientChannels: [], guests: false });
  expect(custom.replyHookKept).toBe(true);
  expect(custom.config.hooks.threadReply).toEqual(["/x/post", "{thread}"]);
  expect(() => withMessenger({}, "slack", "/bin/iyen", { owners: [], ambientChannels: [], guests: false })).toThrow("--owner");
});

test("secrets are stored privately, loaded without overriding the environment, and refused when readable by others", temp(dir => {
  const path = join(dir, "secrets.env");
  writePiSecret("DORI_TELEGRAM_TOKEN", "123:abc", path);
  writePiSecret("DORI_TELEGRAM_TOKEN", "456:def", path);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(path, "utf8")).toBe("DORI_TELEGRAM_TOKEN=456:def\n");
  const env: Record<string, string | undefined> = { DORI_SLACK_TOKEN: "kept" };
  writeFileSync(path, "DORI_SLACK_TOKEN=file\nDORI_TELEGRAM_TOKEN=456:def\n", { mode: 0o600 });
  loadPiSecrets(path, env);
  expect(env).toEqual({ DORI_SLACK_TOKEN: "kept", DORI_TELEGRAM_TOKEN: "456:def" });
  chmodSync(path, 0o644);
  expect(() => loadPiSecrets(path, {})).toThrow("chmod 600");
  expect(() => writePiSecret("PATH", "x", path)).toThrow("Unknown secret");
}));

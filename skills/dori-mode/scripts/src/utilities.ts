import { acquireSlot, pidAlive, releaseSlot } from "./heavy-slot.ts";
import { loadavg } from "node:os";
import { realClock, run } from "./run.ts";
import { fetchHttp, MessengerError, UnsafeMessageError } from "./messenger/http.ts";
import { Slack } from "./messenger/slack.ts";
import { pollSlackInbound } from "./messenger/slack-inbound.ts";
import { parseSlackThreadRef, runSlackIngress, SlackIngressSpool } from "./messenger/slack-ingress.ts";
import { ThreadLedger } from "./messenger/thread-ledger.ts";
import { slackPresence } from "./messenger/slack-presence.ts";
import { Telegram } from "./messenger/telegram.ts";
import { Discord, discordPresence } from "./messenger/discord.ts";
import { realTimers } from "./messenger/typing.ts";
import { transcribe, TranscriptionError } from "./messenger/voice.ts";
import type { DoriConfig } from "./config.ts";
export const utilities = async (command: string, key: string | undefined, rest: string[], config: DoriConfig, opt: (name: string) => string | undefined): Promise<boolean> => {
const die = (text: string): never => { throw new Error(text); };
const need = (name: string): string => opt(name) ?? die(`--${name} is required`);
const every = async (minutes: number, tick: () => Promise<void>) => { do { await tick(); if (minutes <= 0) return; await Bun.sleep(minutes * 60000); } while (true); };
const loopMin = Number(opt("loop") ?? 0);
switch (command) {
    case "heavy": {
      const sep = rest.indexOf("--");
      const label = rest[0];
      const cmd = sep >= 0 ? rest.slice(sep + 1) : [];
      if (!label || label === "--" || !cmd.length) die("usage: iyen heavy <label> -- <command ...>");
      const load = async () => loadavg()[0]!;
      const slot = await acquireSlot({ dir: `${config.stateDir}/heavy`, slots: config.heavySlots, maxLoad: config.heavyMaxLoad, clock: realClock, load, alive: pidAlive, pid: process.pid }, label ?? "");
      try {
        const child = Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit", stdin: "inherit" });
        process.exitCode = await child.exited;
      } finally {
        releaseSlot(slot);
      }
      break;
    }
    case "send": {
      const platform = key ?? die("send needs slack, telegram or discord");
      const ref = opt("ref");
      if (ref && platform !== "slack") die("--ref is a Slack thread reference");
      const target = ref ? parseSlackThreadRef(ref) ?? die(`invalid Slack thread reference ${ref}`) : undefined;
      const to = target?.channel ?? need("to");
      const text = need("text");
      const thread = target?.threadTs ?? opt("thread");
      const edit = opt("edit");
      const token = (name: string) => process.env[name] ?? die(`${name} is not set`);
      if (platform === "slack") {
        const slack = new Slack(fetchHttp, realClock, { token: token("DORI_SLACK_TOKEN"), cookie: process.env.DORI_SLACK_COOKIE }, undefined, new ThreadLedger(`${config.stateDir}/slack-threads.json`));
        if (edit) await slack.edit(to, edit, text);
        else console.log(`SENT ${(await slack.post(to, text, thread)).ts}`);
      } else if (platform === "telegram") {
        const tg = new Telegram(fetchHttp, realClock, token("DORI_TELEGRAM_TOKEN"));
        const target = { chatId: to, ...(thread ? { threadId: Number(thread) } : {}) };
        if (edit) await tg.edit(target, Number(edit), text);
        else console.log(`SENT ${await tg.send(target, text)}`);
      } else if (platform === "discord") {
        const dc = new Discord(fetchHttp, realClock, token("DORI_DISCORD_TOKEN"));
        if (edit) await dc.edit(to, edit, text);
        else console.log(`SENT ${await dc.send(thread ?? to, text)}`);
      } else die(`unknown platform ${platform}`);
      break;
    }
    case "presence": {
      if (key === "slack") {
        const auth = { token: process.env.DORI_SLACK_TOKEN ?? die("DORI_SLACK_TOKEN is not set"), cookie: process.env.DORI_SLACK_COOKIE ?? die("DORI_SLACK_COOKIE is not set (user-token presence needs the d cookie)") };
        const p = slackPresence(new Slack(fetchHttp, realClock, auth), (url, headers) => {
          const options: Bun.WebSocketOptions = { headers: { ...headers } };
          const ws = new WebSocket(url, options);
          return { isOpen: () => ws.readyState === WebSocket.OPEN, send: (f) => ws.send(f), close: () => ws.close() };
        }, auth);
        console.log("PRESENCE_READY slack");
        await every(1, async () => console.log(`PRESENCE slack ${await p.hold()}`));
      } else if (key === "discord") {
        const token = process.env.DORI_DISCORD_TOKEN ?? die("DORI_DISCORD_TOKEN is not set");
        discordPresence(() => {
          const ws = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");
          let handler: (d: string) => void = () => {};
          ws.addEventListener("message", (e) => handler(String(e.data)));
          return { send: (d) => ws.send(d), close: () => ws.close(), onMessage: (cb) => { handler = cb; } };
        }, token, realTimers);
        console.log("PRESENCE_READY discord");
        await new Promise(() => {});
      } else die("presence needs slack or discord");
      break;
    }
    case "inbound": {
      if (key !== "slack") die("inbound supports slack");
      const auth = { token: process.env.DORI_SLACK_TOKEN ?? die("DORI_SLACK_TOKEN is not set"), cookie: process.env.DORI_SLACK_COOKIE };
      const ledger = new ThreadLedger(`${config.stateDir}/slack-threads.json`);
      const slack = new Slack(fetchHttp, realClock, auth, undefined, ledger);
      const me = String((await slack.call("auth.test", {})).user_id ?? die("auth.test returned no user_id"));
      console.log("INBOUND_READY slack");
      await every(loopMin, async () => {
        for (const i of await pollSlackInbound(slack, ledger, { selfUserId: me })) console.log(`INBOUND ${i.source} ${i.channel} ${i.threadTs ?? "-"} ${i.ts || "-"} ${i.user ?? "-"} ${JSON.stringify((i.text ?? "").slice(0, 200))}`);
      });
      break;
    }
    case "ingress": {
      if (key !== "slack") die("ingress supports slack");
      const env = (name: string) => process.env[name] ?? die(`${name} is not set`);
      const owners = env("DORI_SLACK_OWNERS").split(",").map(id => id.trim()).filter(Boolean);
      if (!owners.length) die("DORI_SLACK_OWNERS lists no user IDs");
      const bot = new Slack(fetchHttp, realClock, { token: env("DORI_SLACK_TOKEN") });
      const app = new Slack(fetchHttp, realClock, { token: env("DORI_SLACK_APP_TOKEN") });
      const selfUserId = String((await bot.call("auth.test", {})).user_id ?? die("auth.test returned no user_id"));
      await runSlackIngress({
        connectionUrl: async () => String((await app.call("apps.connections.open", {})).url),
        open: (url, handlers) => {
          const ws = new WebSocket(url);
          ws.addEventListener("message", event => handlers.message(String(event.data)));
          ws.addEventListener("close", () => handlers.close());
          ws.addEventListener("error", () => ws.close());
          return { send: data => ws.send(data), close: () => ws.close() };
        },
        selfUserId, owners,
        spool: new SlackIngressSpool(`${config.stateDir}/slack-ingress/pending.json`),
        emit: line => { process.stdout.write(line + "\n"); },
        acks: console,
        sleep: ms => Bun.sleep(ms),
        log: line => console.error(line),
      });
      break;
    }
    case "transcribe":
      console.log(await transcribe(run, config.hooks.transcribe, key ?? die("transcribe needs an audio file path")));
      break;

 default: return false;
}
return true;
};

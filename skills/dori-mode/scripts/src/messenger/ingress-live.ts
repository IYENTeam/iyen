import { readFileSync } from "node:fs";
import type { DoriConfig } from "../config.ts";
import { realClock } from "../run.ts";
import { Discord } from "./discord.ts";
import { runDiscordIngress } from "./discord-ingress.ts";
import { fetchHttp, MessengerError } from "./http.ts";
import { IngressSpool, type IngressPipeDeps } from "./ingress-core.ts";
import { Slack } from "./slack.ts";
import { runSlackIngress } from "./slack-ingress.ts";
import { Telegram } from "./telegram.ts";
import { runTelegramIngress, UpdateCursor } from "./telegram-ingress.ts";

const required = (name: string): string => process.env[name] || (() => { throw new Error(`${name} is not set`); })();

const socket = <H extends { message(data: string): void; close(): void }>(url: string, handlers: H) => {
  const ws = new WebSocket(url);
  ws.addEventListener("message", event => handlers.message(String(event.data)));
  ws.addEventListener("close", () => handlers.close());
  ws.addEventListener("error", () => ws.close());
  return { send: (data: string) => ws.send(data), close: () => ws.close() };
};

export const runLiveIngress = async (platform: string, source: string, config: DoriConfig): Promise<void> => {
  const entry = config.ingress.find(row => row.id === source);
  if (!entry) throw new Error(`No ingress "${source}" in the Iyen config`);
  const log = (line: string) => console.error(line);
  const base = {
    spool: new IngressSpool(`${config.stateDir}/${source}-ingress/pending.json`),
    policy: { owners: entry.owners, allowGuests: entry.allowGuestConversations === true, ambientChannels: entry.ambientChannels ?? [], slackWork: entry.slackWork },
    emit: (line: string) => { process.stdout.write(line + "\n"); },
    log, acks: console, sleep: (ms: number) => Bun.sleep(ms),
  };
  const withReaction = (react: IngressPipeDeps["react"]) => ({ ...base, react });

  if (platform === "slack") {
    const bot = new Slack(fetchHttp, realClock, { token: required("DORI_SLACK_TOKEN") });
    const app = new Slack(fetchHttp, realClock, { token: required("DORI_SLACK_APP_TOKEN") });
    const auth = await bot.call("auth.test", {});
    const selfUserId = String(auth.user_id ?? "");
    if (!selfUserId) throw new Error("Slack auth.test returned no user_id");
    const ledger = `${config.stateDir}/slack-threads.json`, handoffs = `${config.stateDir}/threads/handoffs.json`;
    return runSlackIngress({
      ...withReaction(async event => {
        try { await bot.call("reactions.add", { channel: event.metadata.channel, timestamp: event.metadata.messageId, name: "eyes" }); }
        catch (error) { if (!(error instanceof MessengerError && error.code === "already_reacted")) throw error; }
      }),
      connectionUrl: async () => String((await app.call("apps.connections.open", {})).url),
      open: socket, selfUserId, ...(typeof auth.bot_id === "string" ? { selfBotId: auth.bot_id } : {}),
      handoffThread: (channel, rootTs) => {
        try { return (JSON.parse(readFileSync(handoffs, "utf8")) as { thread: string }[]).some(row => row.thread === `slack:${channel}/${rootTs}`); }
        catch { return false; }
      },
      knownThread: (channel, rootTs) => {
        try { return (JSON.parse(readFileSync(ledger, "utf8")) as { channel: string; rootTs: string }[]).some(t => t.channel === channel && t.rootTs === rootTs); }
        catch { return false; }
      },
    });
  }
  if (platform === "telegram") {
    const tg = new Telegram(fetchHttp, realClock, required("DORI_TELEGRAM_TOKEN"));
    const me = await tg.call<{ id: number; username: string }>("getMe", {});
    return runTelegramIngress({
      ...withReaction(event => tg.react(event.metadata.channel, Number(event.metadata.messageId), "👀")),
      bot: { id: me.id, username: me.username },
      getUpdates: (offset, timeout) => tg.call<any[]>("getUpdates", { offset, timeout, allowed_updates: ["message"] }),
      cursor: new UpdateCursor(`${config.stateDir}/${source}-ingress/cursor.json`),
    });
  }
  if (platform === "discord") {
    const token = required("DORI_DISCORD_TOKEN");
    const dc = new Discord(fetchHttp, realClock, token);
    return runDiscordIngress({
      ...withReaction(event => dc.react(event.metadata.channel, event.metadata.messageId, "👀")),
      token,
      gatewayUrl: async () => (await dc.call<{ url: string }>("GET", "/gateway/bot")).url,
      open: socket,
      every: (ms, tick) => { const timer = setInterval(tick, ms); return () => clearInterval(timer); },
    });
  }
  throw new Error("ingress supports slack, telegram or discord");
};

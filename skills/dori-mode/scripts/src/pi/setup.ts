import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { realClock } from "../run.ts";
import { Discord } from "../messenger/discord.ts";
import { fetchHttp } from "../messenger/http.ts";
import type { Platform } from "../messenger/ingress-core.ts";
import { Slack } from "../messenger/slack.ts";
import { Telegram } from "../messenger/telegram.ts";
import { loadPiSecrets, piConfigPath, writePiSecret } from "./config.ts";

export type MessengerSetup = { owners: string[]; ambientChannels: string[]; guests: boolean };

const replyHook = (iyen: string) => [iyen, "send", "--ref", "{thread}", "--text", "{text}"];

export const withMessenger = (raw: Record<string, any>, platform: Platform, iyen: string, setup: MessengerSetup): { config: Record<string, any>; replyHookKept: boolean } => {
  if (!isAbsolute(iyen)) throw new Error("The iyen executable path must be absolute");
  if (!setup.owners.length) throw new Error("At least one --owner is required");
  const savedWork = platform === "slack" && Array.isArray(raw.ingress) ? raw.ingress.find((row: any) => row?.id === platform)?.slackWork : undefined;
  const entry = { id: platform, command: [iyen, "ingress", platform], owners: setup.owners, ...(savedWork === undefined ? {} : { slackWork: savedWork }),
    ...(setup.ambientChannels.length ? { ambientChannels: setup.ambientChannels } : {}), ...(setup.guests ? { allowGuestConversations: true } : {}) };
  const ingress = [...(Array.isArray(raw.ingress) ? raw.ingress.filter((row: any) => row?.id !== platform) : []), entry];
  const current = raw.hooks?.threadReply;
  const ours = !Array.isArray(current) || (current.includes("send") && current.includes("--ref"));
  return { config: { ...raw, ingress, hooks: { ...raw.hooks, ...(ours ? { threadReply: replyHook(iyen) } : {}) } }, replyHookKept: !ours };
};

const env = (name: string) => process.env[name] || (() => { throw new Error(`${name} is not set; store it with: iyen setup secret --name ${name} (value on stdin)`); })();

const identify: Record<Platform, () => Promise<string>> = {
  slack: async () => {
    const auth = await new Slack(fetchHttp, realClock, { token: env("DORI_SLACK_TOKEN") }).call("auth.test", {});
    await new Slack(fetchHttp, realClock, { token: env("DORI_SLACK_APP_TOKEN") }).call("apps.connections.open", {});
    return `${auth.user} in ${auth.team}`;
  },
  telegram: async () => `@${(await new Telegram(fetchHttp, realClock, env("DORI_TELEGRAM_TOKEN")).call<{ username: string }>("getMe", {})).username}`,
  discord: async () => (await new Discord(fetchHttp, realClock, env("DORI_DISCORD_TOKEN")).call<{ username: string }>("GET", "/users/@me")).username,
};

const greet: Record<Platform, (owner: string, text: string) => Promise<void>> = {
  slack: async (owner, text) => {
    const slack = new Slack(fetchHttp, realClock, { token: env("DORI_SLACK_TOKEN") });
    const dm = await slack.call("conversations.open", { users: owner }) as { channel?: { id?: string } };
    await slack.post(String(dm.channel?.id), text);
  },
  telegram: async (owner, text) => { await new Telegram(fetchHttp, realClock, env("DORI_TELEGRAM_TOKEN")).send({ chatId: owner }, text); },
  discord: async (owner, text) => {
    const dc = new Discord(fetchHttp, realClock, env("DORI_DISCORD_TOKEN"));
    await dc.send((await dc.call<{ id: string }>("POST", "/users/@me/channels", { recipient_id: owner })).id, text);
  },
};

const list = (value: unknown): string[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]).flatMap(v => String(v).split(",")).map(v => v.trim()).filter(Boolean);

export async function runSetup(key: string | undefined, values: Record<string, unknown>, readStdin: () => Promise<string> = () => Bun.stdin.text()) {
  if (key === "secret") {
    const name = typeof values.name === "string" ? values.name : "";
    writePiSecret(name, (await readStdin()).trim());
    return { stored: name };
  }
  if (key !== "slack" && key !== "telegram" && key !== "discord") throw new Error("Usage: iyen setup secret --name NAME | iyen setup slack|telegram|discord --owner ID [--ambient ID] [--guests] [--greeting TEXT]");
  loadPiSecrets();
  const identity = await identify[key]();
  const path = piConfigPath();
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const iyen = Bun.which("iyen") ?? process.argv[1]!;
  const setup = { owners: list(values.owner), ambientChannels: list(values.ambient), guests: values.guests === true };
  const { config, replyHookKept } = withMessenger(raw, key, iyen, setup);
  writeFileSync(`${path}.tmp`, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  let greeted: string | false = false;
  if (typeof values.greeting === "string" && values.greeting) {
    await greet[key](setup.owners[0]!, values.greeting);
    greeted = setup.owners[0]!;
  }
  return { platform: key, identity, config: path, owners: setup.owners, ambientChannels: setup.ambientChannels, guests: setup.guests, greeted,
    ...(replyHookKept ? { note: "Existing custom hooks.threadReply kept; it must route replies by thread reference" } : {}),
    next: "Restart iyen serve so the new ingress starts" };
}
